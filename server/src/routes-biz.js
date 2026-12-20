const {
  prisma, runIdempotent, deductStock, addStock, validatePayment, assertPaymentEnabled, audit,
  createOrder, applyPayment, getOrder, normalizeItems, orderStatusOf,
  parseDiscountRates, discountRatesOf, applyMemberDiscount, dueOf,
} = require('./core');
const { bad, notFound, unprocessable, intCents, beijingDayRange, parsePage } = require('./util');
const { wrap } = require('./routes-basic');

async function getPet(orgId, petId) {
  const pet = await prisma.pet.findFirst({ where: { id: petId, organizationId: orgId } });
  if (!pet) throw notFound('宠物不存在');
  return pet;
}

async function visitWithItems(db, orgId, visitId) {
  const visit = await db.visit.findFirst({ where: { id: visitId, organizationId: orgId } });
  if (!visit) throw notFound('就诊单不存在');
  const [rawItems, pet, customer] = await Promise.all([
    db.visitItem.findMany({ where: { organizationId: orgId, visitId }, orderBy: { sortOrder: 'asc' } }),
    db.pet.findFirst({ where: { id: visit.petId, organizationId: orgId } }),
    db.customer.findFirst({ where: { id: visit.customerId, organizationId: orgId } }),
  ]);
  // 明细表不存 kind，带上目录 kind，前端重进接诊页仍能显示药品用法框与扣库存标记
  const catIds = [...new Set(rawItems.map((i) => i.catalogItemId).filter(Boolean))];
  const cats = catIds.length
    ? await db.catalogItem.findMany({ where: { organizationId: orgId, id: { in: catIds } }, select: { id: true, kind: true } })
    : [];
  const kindOf = new Map(cats.map((c) => [c.id, c.kind]));
  const items = rawItems.map((i) => ({ ...i, kind: kindOf.get(i.catalogItemId) || null }));
  const storedValue = await db.storedValueAccount.findFirst({ where: { organizationId: orgId, customerId: visit.customerId } });
  return { ...visit, items, pet, customer, storedValue, memberDiscounts: discountRatesOf(storedValue) };
}

async function groomingWithItems(db, orgId, id) {
  const g = await db.groomingOrder.findFirst({ where: { id, organizationId: orgId } });
  if (!g) throw notFound('洗护单不存在');
  const [items, pet, customer, order] = await Promise.all([
    db.groomingItem.findMany({ where: { organizationId: orgId, groomingId: id }, orderBy: { sortOrder: 'asc' } }),
    db.pet.findFirst({ where: { id: g.petId, organizationId: orgId } }),
    db.customer.findFirst({ where: { id: g.customerId, organizationId: orgId } }),
    g.orderId ? db.order.findFirst({ where: { id: g.orderId, organizationId: orgId } }) : null,
  ]);
  const storedValue = await db.storedValueAccount.findFirst({ where: { organizationId: orgId, customerId: g.customerId } });
  return { ...g, items, pet, customer, order, payStatus: order ? order.status : 'unpaid', storedValue, memberDiscounts: discountRatesOf(storedValue) };
}

// 结清即完成：同事务扣库存（药品/商品，处置不扣）并置 done，没有单独的发药步骤。
// dispensed 标记防重复扣：已扣过的明细不再扣（存量单迁移、幂等重放都靠它）。
async function completeVisit(tx, orgId, visitId, orderId, operatorName = '') {
  const items = await tx.visitItem.findMany({ where: { organizationId: orgId, visitId } });
  for (const it of items) {
    if (it.dispensed) continue;
    await deductStock(tx, orgId, it.catalogItemId, it.qty, 'dispense', visitId, operatorName);
    await tx.visitItem.update({ where: { id: it.id }, data: { dispensed: true } });
  }
  await tx.visit.update({
    where: { id: visitId },
    data: { status: 'done', ...(orderId ? { orderId } : {}) },
  });
}

// 支付后同步就诊单状态：结清→扣库存并 done，未结清→unpaid（不扣库存）
async function syncVisitAfterPay(tx, orgId, visitId, order, operatorName = '') {
  if (!visitId) return;
  const visit = await tx.visit.findFirst({ where: { id: visitId, organizationId: orgId } });
  if (!visit || visit.status === 'cancelled' || visit.status === 'done') return;
  if (order.status === 'paid') {
    await completeVisit(tx, orgId, visitId, order.id, operatorName);
  } else {
    await tx.visit.update({ where: { id: visitId }, data: { status: 'unpaid', orderId: order.id } });
  }
}

// ---------- 按明细退款 ----------
// 优惠分摊：次卡抵扣行不参与（其金额由次数承担），优惠按其余明细金额比例分摊，
// 最大余数法保证各行净额之和恰等于应收（合计-优惠-次卡抵扣）。
function allocateDiscount(bases, discountCents) {
  const totalBase = bases.reduce((s, v) => s + v, 0);
  if (!discountCents || totalBase <= 0) return bases.map(() => 0);
  const raw = bases.map((v) => (discountCents * v) / totalBase);
  const out = raw.map((v) => Math.floor(v));
  let remain = discountCents - out.reduce((s, v) => s + v, 0);
  const order = raw.map((v, i) => [v - out[i], i]).sort((a, b) => b[0] - a[0]);
  for (const [, i] of order) { if (remain <= 0) break; out[i] += 1; remain -= 1; }
  return out;
}

// 计算订单每行可退情况：可退数量、净额（扣优惠分摊/次卡抵扣）、能否回库存、是否次卡抵扣行
async function refundableOf(tx, orgId, order) {
  const items = await tx.orderItem.findMany({
    where: { organizationId: orgId, orderId: order.id }, orderBy: { sortOrder: 'asc' },
  });
  // 洗护次卡抵扣行：按 sortOrder 与洗护明细对应
  let groomingItems = [];
  let redemptions = [];
  if (order.groomingId) {
    groomingItems = await tx.groomingItem.findMany({
      where: { organizationId: orgId, groomingId: order.groomingId }, orderBy: { sortOrder: 'asc' },
    });
    redemptions = await tx.cardRedemption.findMany({ where: { organizationId: orgId, orderId: order.id } });
  }
  // 库存是否已扣：就诊结清才扣；零售结账即扣（挂单未扣）；洗护结账即扣
  let stockDeducted = false;
  if (order.source === 'visit' && order.visitId) {
    const visit = await tx.visit.findFirst({ where: { id: order.visitId, organizationId: orgId } });
    stockDeducted = !!visit && visit.status === 'done';
  } else if (order.source === 'retail') {
    stockDeducted = order.status !== 'held';
  } else if (order.source === 'grooming') {
    stockDeducted = true;
  }
  const cardShares = items.map((it, idx) => {
    const g = groomingItems[idx];
    if (!g || !g.redeemed) return 0;
    return Math.min(it.amountCents, order.cardCoveredCents || 0);
  });
  const bases = items.map((it, idx) => Math.max(0, it.amountCents - cardShares[idx] - (it.memberDiscountCents || 0)));
  const discountShares = allocateDiscount(bases, Math.min(order.discountCents || 0, bases.reduce((s, v) => s + v, 0)));
  const rows = [];
  for (let idx = 0; idx < items.length; idx++) {
    const it = items[idx];
    const cat = it.catalogItemId
      ? await tx.catalogItem.findFirst({ where: { id: it.catalogItemId, organizationId: orgId } }) : null;
    const kind = cat ? cat.kind : null;
    const netCents = bases[idx] - discountShares[idx];
    const refundableQty = Math.max(0, Math.round((it.qty - (it.refundedQty || 0)) * 1000) / 1000);
    rows.push({
      orderItemId: it.id, catalogItemId: it.catalogItemId, name: it.name, unit: it.unit,
      qty: it.qty, refundedQty: it.refundedQty || 0, refundableQty,
      priceCents: it.priceCents, amountCents: it.amountCents,
      cardCoveredCents: cardShares[idx], discountShareCents: discountShares[idx],
      memberDiscountCents: it.memberDiscountCents || 0, discountRate: it.discountRate ?? null, category: it.category || '',
      netCents, refundedCents: it.refundedCents || 0,
      kind, canRestock: stockDeducted && (kind === 'drug' || kind === 'product'),
      redeemed: !!(groomingItems[idx] && groomingItems[idx].redeemed),
      groomingItemId: groomingItems[idx] ? groomingItems[idx].id : null,
    });
  }
  const payments = await tx.payment.findMany({
    where: { organizationId: orgId, orderId: order.id }, orderBy: { createdAt: 'asc' },
  });
  return { rows, redemptions, payments, stockDeducted };
}

// 某行退 qty 件的建议金额（累计口径，防多次退款舍入漂移）
function suggestedFor(row, qty) {
  if (row.qty <= 0) return 0;
  const cumQty = (row.refundedQty || 0) + qty;
  const target = Math.round((row.netCents * cumQty) / row.qty);
  return Math.max(0, target - (row.refundedCents || 0));
}

function discountDetail(acct) {
  const fmt = (r) => (r == null ? '无折扣' : `${r}折`);
  return `医疗${fmt(acct.medicalDiscountRate)}、洗护${fmt(acct.groomingDiscountRate)}、零售${fmt(acct.retailDiscountRate)}`;
}

function registerBiz(app, requireAuth) {
  // ---------- 就诊 ----------
  app.post('/api/visits', requireAuth, wrap(async (req, res) => {
    const { petId, chiefComplaint } = req.body || {};
    if (!petId) throw bad('请选择宠物');
    const pet = await getPet(req.orgId, petId);
    const visit = await prisma.visit.create({
      data: {
        organizationId: req.orgId, petId: pet.id, customerId: pet.customerId,
        status: 'waiting', chiefComplaint: chiefComplaint || '', weightKg: pet.weightKg,
      },
    });
    res.status(201).json({ visit: await visitWithItems(prisma, req.orgId, visit.id) });
  }));

  app.get('/api/visits', requireAuth, wrap(async (req, res) => {
    const where = { organizationId: req.orgId };
    if (req.query.status) {
      const list = String(req.query.status).split(',').filter(Boolean);
      where.status = list.length === 1 ? list[0] : { in: list };
    }
    if (req.query.date) {
      const { start, end } = beijingDayRange(String(req.query.date));
      where.createdAt = { gte: start, lt: end };
    }
    const { page, pageSize, skip, take } = parsePage(req.query);
    const [total, visits] = await Promise.all([
      prisma.visit.count({ where }),
      prisma.visit.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take }),
    ]);
    const petIds = [...new Set(visits.map((v) => v.petId))];
    const customerIds = [...new Set(visits.map((v) => v.customerId))];
    const [pets, customers] = await Promise.all([
      petIds.length ? prisma.pet.findMany({ where: { organizationId: req.orgId, id: { in: petIds } } }) : [],
      customerIds.length ? prisma.customer.findMany({ where: { organizationId: req.orgId, id: { in: customerIds } } }) : [],
    ]);
    const petMap = Object.fromEntries(pets.map((x) => [x.id, x]));
    const custMap = Object.fromEntries(customers.map((c) => [c.id, c]));
    res.json({
      visits: visits.map((v) => ({ ...v, pet: petMap[v.petId] || null, customer: custMap[v.customerId] || null })),
      total, page, pageSize,
    });
  }));

  app.get('/api/visits/:id', requireAuth, wrap(async (req, res) => {
    res.json({ visit: await visitWithItems(prisma, req.orgId, req.params.id) });
  }));

  app.patch('/api/visits/:id', requireAuth, wrap(async (req, res) => {
    const visit = await prisma.visit.findFirst({ where: { id: req.params.id, organizationId: req.orgId } });
    if (!visit) throw notFound('就诊单不存在');
    if (['done', 'cancelled'].includes(visit.status)) throw unprocessable('VISIT_CLOSED', '就诊单已结束，不能再修改');
    const b = req.body || {};
    await prisma.$transaction(async (tx) => {
      const data = {};
      for (const f of ['chiefComplaint', 'diagnosis', 'advice']) if (b[f] != null) data[f] = String(b[f]);
      if (b.weightKg !== undefined) data.weightKg = b.weightKg == null ? null : Number(b.weightKg);
      const vitalRanges = { tempC: [25, 45], heartRate: [10, 400], respRate: [2, 200], spo2: [50, 100], bpSystolic: [30, 300], bpDiastolic: [10, 200] };
      for (const [f, [lo, hi]] of Object.entries(vitalRanges)) {
        if (b[f] === undefined) continue;
        if (b[f] == null || b[f] === '') { data[f] = null; continue; }
        const n = Number(b[f]);
        if (!Number.isFinite(n) || n < lo || n > hi) throw bad(`基础体征数值不合理，请检查后重试（${f} 应在 ${lo}–${hi} 之间）`);
        data[f] = f === 'tempC' ? n : Math.round(n);
      }
      if (b.status && ['waiting', 'in_progress', 'cancelled'].includes(b.status)) data.status = b.status;
      else if (visit.status === 'waiting' && (b.diagnosis || b.items)) data.status = 'in_progress';
      if (Object.keys(data).length) await tx.visit.update({ where: { id: visit.id }, data });
      if (Array.isArray(b.items)) {
        if (visit.orderId) throw unprocessable('VISIT_BILLED', '已生成收费单，明细不能再改；如需调整请作废订单后重新开单');
        const items = b.items.length ? await normalizeItems(tx, req.orgId, b.items, { requireUse: 'medical' }) : [];
        await tx.visitItem.deleteMany({ where: { organizationId: req.orgId, visitId: visit.id } });
        for (let i = 0; i < items.length; i++) {
          const it = items[i];
          await tx.visitItem.create({
            data: {
              organizationId: req.orgId, visitId: visit.id, catalogItemId: it.catalogItemId,
              name: it.name, unit: it.unit, priceCents: it.priceCents, qty: it.qty,
              amountCents: it.amountCents, doseText: it.doseText, sortOrder: i,
            },
          });
        }
      }
    });
    res.json({ visit: await visitWithItems(prisma, req.orgId, visit.id) });
  }));

  app.post('/api/visits/:id/checkout', requireAuth, wrap(async (req, res) => {
    const b = req.body || {};
    const payment = validatePayment(b.payment, { allowZero: true });
    await assertPaymentEnabled(req.orgId, payment);
    const discountCents = b.discountCents == null ? 0 : intCents(b.discountCents, 'discountCents');
    const result = await runIdempotent(req.orgId, `visit-checkout:${req.params.id}`, b.idempotencyKey, async (tx) => {
      const visit = await tx.visit.findFirst({ where: { id: req.params.id, organizationId: req.orgId } });
      if (!visit) throw notFound('就诊单不存在');
      if (visit.orderId) throw unprocessable('VISIT_BILLED', '该就诊单已生成收费单，请到待收款里继续收款');
      if (visit.status === 'cancelled') throw unprocessable('VISIT_CLOSED', '就诊单已取消');
      const items = await tx.visitItem.findMany({ where: { organizationId: req.orgId, visitId: visit.id }, orderBy: { sortOrder: 'asc' } });
      if (!items.length) throw unprocessable('NO_ITEMS', '就诊单还没有开任何项目');
      const md = await applyMemberDiscount(tx, req.orgId, visit.customerId, items, 'medical');
      const order = await createOrder(tx, req.orgId, {
        source: 'visit', operatorName: req.user.displayName || req.user.username, customerId: visit.customerId, petId: visit.petId, visitId: visit.id,
        items: md.items, discountCents, memberDiscountCents: md.memberDiscountCents, payment,
      });
      await syncVisitAfterPay(tx, req.orgId, visit.id, order, req.user.displayName || req.user.username);
      return { order, visit: await visitWithItems(tx, req.orgId, visit.id) };
    });
    res.json(result);
  }));

  app.post('/api/visits/:id/hold', requireAuth, wrap(async (req, res) => {
    const result = await prisma.$transaction(async (tx) => {
      const visit = await tx.visit.findFirst({ where: { id: req.params.id, organizationId: req.orgId } });
      if (!visit) throw notFound('就诊单不存在');
      if (visit.orderId) throw unprocessable('VISIT_BILLED', '该就诊单已生成收费单');
      const items = await tx.visitItem.findMany({ where: { organizationId: req.orgId, visitId: visit.id }, orderBy: { sortOrder: 'asc' } });
      if (!items.length) throw unprocessable('NO_ITEMS', '就诊单还没有开任何项目');
      const md = await applyMemberDiscount(tx, req.orgId, visit.customerId, items, 'medical');
      const order = await createOrder(tx, req.orgId, {
        source: 'visit', operatorName: req.user.displayName || req.user.username, customerId: visit.customerId, petId: visit.petId, visitId: visit.id,
        items: md.items, memberDiscountCents: md.memberDiscountCents, held: true,
      });
      await tx.visit.update({ where: { id: visit.id }, data: { status: 'unpaid', orderId: order.id } });
      return { order, visit: await visitWithItems(tx, req.orgId, visit.id) };
    });
    res.json(result);
  }));

  // 兼容旧客户端的存量完成入口：界面已无发药步骤，收款结清即完成。
  // 已完成的直接返回；存量 paid/dispensed 单补扣未扣库存并置 done，只扣一次。
  app.post('/api/visits/:id/dispense', requireAuth, wrap(async (req, res) => {
    const b = req.body || {};
    const result = await runIdempotent(req.orgId, `visit-dispense:${req.params.id}`, b.idempotencyKey, async (tx) => {
      const visit = await tx.visit.findFirst({ where: { id: req.params.id, organizationId: req.orgId } });
      if (!visit) throw notFound('就诊单不存在');
      if (visit.status === 'done') return { visit: await visitWithItems(tx, req.orgId, visit.id) };
      if (!['paid', 'dispensed'].includes(visit.status)) throw unprocessable('NOT_PAID', '未结清的就诊单不能完成，请先收款');
      await completeVisit(tx, req.orgId, visit.id, visit.orderId, req.user.displayName || req.user.username);
      return { visit: await visitWithItems(tx, req.orgId, visit.id) };
    });
    res.json(result);
  }));

  // ---------- 洗护 ----------
  app.post('/api/grooming', requireAuth, wrap(async (req, res) => {
    const b = req.body || {};
    if (!b.petId) throw bad('请选择宠物');
    const pet = await getPet(req.orgId, b.petId);
    const result = await prisma.$transaction(async (tx) => {
      const g = await tx.groomingOrder.create({
        data: { organizationId: req.orgId, petId: pet.id, customerId: pet.customerId, status: 'waiting', note: b.note || '' },
      });
      if (Array.isArray(b.items) && b.items.length) {
        const items = await normalizeItems(tx, req.orgId, b.items, { requireUse: 'grooming' });
        for (let i = 0; i < items.length; i++) {
          const it = items[i];
          await tx.groomingItem.create({
            data: {
              organizationId: req.orgId, groomingId: g.id, catalogItemId: it.catalogItemId,
              name: it.name, unit: it.unit, priceCents: it.priceCents, qty: it.qty, amountCents: it.amountCents, sortOrder: i,
            },
          });
        }
      }
      return groomingWithItems(tx, req.orgId, g.id);
    });
    res.status(201).json({ grooming: result });
  }));

  app.get('/api/grooming', requireAuth, wrap(async (req, res) => {
    const where = { organizationId: req.orgId };
    if (req.query.date) {
      const { start, end } = beijingDayRange(String(req.query.date));
      where.createdAt = { gte: start, lt: end };
    }
    if (req.query.status) {
      const list = String(req.query.status).split(',').filter(Boolean);
      where.status = list.length === 1 ? list[0] : { in: list };
    }
    const { page, pageSize, skip, take } = parsePage(req.query);
    const [total, list] = await Promise.all([
      prisma.groomingOrder.count({ where }),
      prisma.groomingOrder.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take }),
    ]);
    // 批量补明细/宠物/客户/订单，避免逐单 N+1
    const gIds = list.map((g) => g.id);
    const petIds = [...new Set(list.map((g) => g.petId))];
    const custIds = [...new Set(list.map((g) => g.customerId))];
    const orderIds = [...new Set(list.map((g) => g.orderId).filter(Boolean))];
    const [items, pets, customers, orders] = await Promise.all([
      gIds.length ? prisma.groomingItem.findMany({ where: { organizationId: req.orgId, groomingId: { in: gIds } }, orderBy: { sortOrder: 'asc' } }) : [],
      petIds.length ? prisma.pet.findMany({ where: { organizationId: req.orgId, id: { in: petIds } } }) : [],
      custIds.length ? prisma.customer.findMany({ where: { organizationId: req.orgId, id: { in: custIds } } }) : [],
      orderIds.length ? prisma.order.findMany({ where: { organizationId: req.orgId, id: { in: orderIds } } }) : [],
    ]);
    const petMap = Object.fromEntries(pets.map((x) => [x.id, x]));
    const custMap = Object.fromEntries(customers.map((c) => [c.id, c]));
    const orderMap = Object.fromEntries(orders.map((o) => [o.id, o]));
    res.json({
      grooming: list.map((g) => {
        const order = g.orderId ? orderMap[g.orderId] || null : null;
        return {
          ...g,
          items: items.filter((i) => i.groomingId === g.id),
          pet: petMap[g.petId] || null,
          customer: custMap[g.customerId] || null,
          order, payStatus: order ? order.status : 'unpaid',
        };
      }),
      total, page, pageSize,
    });
  }));

  app.patch('/api/grooming/:id', requireAuth, wrap(async (req, res) => {
    const g = await prisma.groomingOrder.findFirst({ where: { id: req.params.id, organizationId: req.orgId } });
    if (!g) throw notFound('洗护单不存在');
    const b = req.body || {};
    await prisma.$transaction(async (tx) => {
      const data = {};
      if (b.status && ['waiting', 'doing', 'done', 'cancelled'].includes(b.status)) data.status = b.status;
      if (b.note != null) data.note = String(b.note);
      if (Object.keys(data).length) await tx.groomingOrder.update({ where: { id: g.id }, data });
      if (Array.isArray(b.items)) {
        if (g.orderId) throw unprocessable('GROOMING_BILLED', '已结账的洗护单不能改项目');
        const items = b.items.length ? await normalizeItems(tx, req.orgId, b.items, { requireUse: 'grooming' }) : [];
        await tx.groomingItem.deleteMany({ where: { organizationId: req.orgId, groomingId: g.id } });
        for (let i = 0; i < items.length; i++) {
          const it = items[i];
          await tx.groomingItem.create({
            data: {
              organizationId: req.orgId, groomingId: g.id, catalogItemId: it.catalogItemId,
              name: it.name, unit: it.unit, priceCents: it.priceCents, qty: it.qty, amountCents: it.amountCents, sortOrder: i,
            },
          });
        }
      }
    });
    res.json({ grooming: await groomingWithItems(prisma, req.orgId, g.id) });
  }));

  app.post('/api/grooming/:id/checkout', requireAuth, wrap(async (req, res) => {
    const b = req.body || {};
    const payment = b.payment ? validatePayment(b.payment, { allowZero: true }) : null;
    await assertPaymentEnabled(req.orgId, payment);
    const discountCents = b.discountCents == null ? 0 : intCents(b.discountCents, 'discountCents');
    const redemptions = Array.isArray(b.cardRedemptions) ? b.cardRedemptions : [];
    const result = await runIdempotent(req.orgId, `grooming-checkout:${req.params.id}`, b.idempotencyKey, async (tx) => {
      const g = await tx.groomingOrder.findFirst({ where: { id: req.params.id, organizationId: req.orgId } });
      if (!g) throw notFound('洗护单不存在');
      if (g.orderId) throw unprocessable('GROOMING_BILLED', '该洗护单已结账，请到待收款里继续收款');
      const items = await tx.groomingItem.findMany({ where: { organizationId: req.orgId, groomingId: g.id }, orderBy: { sortOrder: 'asc' } });
      if (!items.length) throw unprocessable('NO_ITEMS', '洗护单还没有项目');
      // 次卡核销：每张卡抵扣一个项目金额，扣 1 次
      let cardCoveredCents = 0;
      const redeemPlan = [];
      for (const r of redemptions) {
        const card = await tx.cardAccount.findFirst({ where: { id: r.cardAccountId, organizationId: req.orgId } });
        if (!card) throw notFound('次卡不存在');
        if (card.customerId !== g.customerId) throw unprocessable('CARD_NOT_OWNED', '这张次卡不是该客户的');
        if (card.remainingTimes <= 0) throw unprocessable('CARD_EMPTY', `「${card.name}」次数已用完`);
        const target = r.itemId ? items.find((i) => i.id === r.itemId)
          : (r.itemIndex != null ? items[r.itemIndex] : items.find((i) => !i.redeemed && !redeemPlan.some((p) => p.item.id === i.id)));
        if (!target) throw bad('核销对应的洗护项目不存在');
        if (target.redeemed || redeemPlan.some((p) => p.item.id === target.id)) throw unprocessable('ITEM_REDEEMED', '该项目已核销，不能重复抵扣');
        if (redeemPlan.some((p) => p.card.id === card.id)) throw unprocessable('CARD_REUSED', '同一张次卡一次结账只能核销一次');
        redeemPlan.push({ card, item: target });
        cardCoveredCents += target.amountCents;
      }
      const redeemedIdx = new Set(redeemPlan.map((p) => items.indexOf(p.item)));
      const md = await applyMemberDiscount(tx, req.orgId, g.customerId, items, 'grooming', redeemedIdx);
      const order = await createOrder(tx, req.orgId, {
        source: 'grooming', operatorName: req.user.displayName || req.user.username, customerId: g.customerId, petId: g.petId, groomingId: g.id,
        items: md.items, discountCents, memberDiscountCents: md.memberDiscountCents, cardCoveredCents, payment,
      });
      for (const { card, item } of redeemPlan) {
        await tx.cardAccount.update({ where: { id: card.id }, data: { remainingTimes: card.remainingTimes - 1 } });
        await tx.groomingItem.update({ where: { id: item.id }, data: { redeemed: true } });
        await tx.cardRedemption.create({
          data: {
            organizationId: req.orgId, cardAccountId: card.id, customerId: g.customerId,
            groomingId: g.id, groomingItemId: item.id, orderId: order.id, times: 1, amountCents: item.amountCents,
          },
        });
      }
      // 洗护里用了商品类条目（如香波）结账扣库存
      for (const it of items) await deductStock(tx, req.orgId, it.catalogItemId, it.qty, 'grooming', g.id, req.user.displayName || req.user.username);
      await tx.groomingOrder.update({ where: { id: g.id }, data: { orderId: order.id, status: g.status === 'waiting' ? 'doing' : g.status } });
      return { order: await getOrder(tx, req.orgId, order.id), grooming: await groomingWithItems(tx, req.orgId, g.id) };
    });
    res.json(result);
  }));

  // ---------- 零售 ----------
  async function retailItems(tx, orgId, rawItems) {
    if (!Array.isArray(rawItems) || !rawItems.length) throw bad('购物车不能为空');
    const resolved = [];
    for (const raw of rawItems) {
      if (!raw.catalogItemId && raw.barcode) {
        const item = await tx.catalogItem.findFirst({ where: { organizationId: orgId, barcode: String(raw.barcode), enabled: true } });
        if (!item) throw notFound('没有找到这个条码的商品');
        resolved.push({ ...raw, catalogItemId: item.id });
      } else resolved.push(raw);
    }
    return normalizeItems(tx, orgId, resolved, { requireUse: 'retail' });
  }

  app.post('/api/retail/checkout', requireAuth, wrap(async (req, res) => {
    const b = req.body || {};
    const payment = validatePayment(b.payment, { allowZero: true });
    await assertPaymentEnabled(req.orgId, payment);
    const discountCents = b.discountCents == null ? 0 : intCents(b.discountCents, 'discountCents');
    const result = await runIdempotent(req.orgId, 'retail-checkout', b.idempotencyKey, async (tx) => {
      if (b.customerId) {
        const c = await tx.customer.findFirst({ where: { id: b.customerId, organizationId: req.orgId } });
        if (!c) throw notFound('客户不存在');
      }
      const items = await retailItems(tx, req.orgId, b.items);
      const md = await applyMemberDiscount(tx, req.orgId, b.customerId || null, items, 'retail');
      const order = await createOrder(tx, req.orgId, {
        source: 'retail', operatorName: req.user.displayName || req.user.username, customerId: b.customerId || null,
        items: md.items, discountCents, memberDiscountCents: md.memberDiscountCents, payment,
      });
      for (const it of items) await deductStock(tx, req.orgId, it.catalogItemId, it.qty, 'retail', order.id, req.user.displayName || req.user.username);
      return { order: await getOrder(tx, req.orgId, order.id) };
    });
    res.json(result);
  }));

  app.post('/api/retail/hold', requireAuth, wrap(async (req, res) => {
    const b = req.body || {};
    const result = await prisma.$transaction(async (tx) => {
      const items = await retailItems(tx, req.orgId, b.items);
      const md = await applyMemberDiscount(tx, req.orgId, b.customerId || null, items, 'retail');
      const order = await createOrder(tx, req.orgId, {
        source: 'retail', operatorName: req.user.displayName || req.user.username, customerId: b.customerId || null,
        items: md.items, memberDiscountCents: md.memberDiscountCents, held: true,
      });
      return { order };
    });
    res.json(result);
  }));

  // ---------- 订单 ----------
  app.get('/api/orders', requireAuth, wrap(async (req, res) => {
    const where = { organizationId: req.orgId };
    if (req.query.status) where.status = { in: String(req.query.status).split(',') };
    if (req.query.source) where.source = String(req.query.source);
    if (req.query.date) {
      const { start, end } = beijingDayRange(String(req.query.date));
      where.createdAt = { gte: start, lt: end };
    }
    const { page, pageSize, skip, take } = parsePage(req.query);
    const [total, orders] = await Promise.all([
      prisma.order.count({ where }),
      prisma.order.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take }),
    ]);
    const customerIds = [...new Set(orders.map((o) => o.customerId).filter(Boolean))];
    const petIds = [...new Set(orders.map((o) => o.petId).filter(Boolean))];
    const orderIds = orders.map((o) => o.id);
    const [customers, pets, items] = await Promise.all([
      customerIds.length ? prisma.customer.findMany({ where: { organizationId: req.orgId, id: { in: customerIds } } }) : [],
      petIds.length ? prisma.pet.findMany({ where: { organizationId: req.orgId, id: { in: petIds } } }) : [],
      orderIds.length ? prisma.orderItem.findMany({ where: { organizationId: req.orgId, orderId: { in: orderIds } }, orderBy: { sortOrder: 'asc' } }) : [],
    ]);
    const custMap = Object.fromEntries(customers.map((c) => [c.id, c]));
    const petMap = Object.fromEntries(pets.map((x) => [x.id, x]));
    res.json({
      orders: orders.map((o) => ({
        ...o,
        customer: o.customerId ? custMap[o.customerId] || null : null,
        pet: o.petId ? petMap[o.petId] || null : null,
        items: items.filter((i) => i.orderId === o.id),
        dueCents: Math.max(0, dueOf(o) - o.paidCents),
      })),
      total, page, pageSize,
    });
  }));

  app.get('/api/orders/:id', requireAuth, wrap(async (req, res) => {
    res.json({ order: await getOrder(prisma, req.orgId, req.params.id) });
  }));

  app.post('/api/orders/:id/pay', requireAuth, wrap(async (req, res) => {
    const b = req.body || {};
    const payment = validatePayment(b.payment, { allowZero: true });
    await assertPaymentEnabled(req.orgId, payment);
    if (!payment) throw unprocessable('ZERO_PAYMENT', '这笔待收金额为 0，无须收款；如金额不对请检查订单优惠和明细');
    const result = await runIdempotent(req.orgId, `order-pay:${req.params.id}`, b.idempotencyKey, async (tx) => {
      const order = await tx.order.findFirst({ where: { id: req.params.id, organizationId: req.orgId } });
      if (!order) throw notFound('订单不存在');
      if (order.status === 'cancelled') throw unprocessable('ORDER_CANCELLED', '订单已作废');
      let current = order;
      if (b.discountCents != null) {
        const discount = intCents(b.discountCents, 'discountCents');
        current = await tx.order.update({ where: { id: order.id }, data: { discountCents: Math.min(discount, Math.max(0, order.totalCents - (order.memberDiscountCents || 0) - (order.cardCoveredCents || 0))) } });
      }
      const updated = await applyPayment(tx, req.orgId, current, payment, req.user.displayName || req.user.username);
      // 挂单零售补收后扣库存（挂单时未扣）
      if (order.status === 'held' && order.source === 'retail') {
        const items = await tx.orderItem.findMany({ where: { organizationId: req.orgId, orderId: order.id } });
        for (const it of items) await deductStock(tx, req.orgId, it.catalogItemId, it.qty, 'retail', order.id, req.user.displayName || req.user.username);
      }
      if (updated.visitId) await syncVisitAfterPay(tx, req.orgId, updated.visitId, updated, req.user.displayName || req.user.username);
      return { order: await getOrder(tx, req.orgId, order.id) };
    });
    res.json(result);
  }));

  app.get('/api/orders/:id/refundable', requireAuth, wrap(async (req, res) => {
    const order = await prisma.order.findFirst({ where: { id: req.params.id, organizationId: req.orgId } });
    if (!order) throw notFound('订单不存在');
    const { rows, redemptions, payments } = await refundableOf(prisma, req.orgId, order);
    const payMethods = {};
    for (const p of payments) if (p.kind === 'pay') payMethods[p.method] = (payMethods[p.method] || 0) + p.amountCents;
    res.json({
      order: {
        id: order.id, source: order.source, status: order.status, customerId: order.customerId,
        totalCents: order.totalCents, discountCents: order.discountCents, memberDiscountCents: order.memberDiscountCents || 0,
        cardCoveredCents: order.cardCoveredCents, paidCents: order.paidCents, refundedCents: order.refundedCents,
        maxRefundCents: Math.max(0, order.paidCents - order.refundedCents),
      },
      items: rows.map((r) => ({ ...r, suggestedFullCents: suggestedFor(r, r.refundableQty) })),
      payMethods,
      cardRedemptions: redemptions.map((r) => ({
        id: r.id, cardAccountId: r.cardAccountId, groomingItemId: r.groomingItemId,
        times: r.times, amountCents: r.amountCents, refunded: r.refunded,
      })),
    });
  }));

  // 按明细退款：items=[{orderItemId, qty, restock}]，只退所选行、只回所选行库存；
  // amountCents 可手动调整但不得超过所选明细可退金额与已收未退上限；不传 amountCents 按明细自动算。
  // 次卡抵扣行退满整行时退回次数（不退现金）；退回储值按现行口径回本金。
  app.post('/api/orders/:id/refund', requireAuth, wrap(async (req, res) => {
    const b = req.body || {};
    const method = b.method || 'cash';
    if (!['wechat', 'alipay', 'cash', 'stored', 'other'].includes(method)) throw bad('退回方式不合法，请重新选择');
    const result = await runIdempotent(req.orgId, `order-refund:${req.params.id}`, b.idempotencyKey, async (tx) => {
      const order = await tx.order.findFirst({ where: { id: req.params.id, organizationId: req.orgId } });
      if (!order) throw notFound('订单不存在');
      if (order.status === 'cancelled') throw unprocessable('ORDER_CANCELLED', '订单已作废，不能退款');
      const { rows, redemptions } = await refundableOf(tx, req.orgId, order);
      const rowMap = Object.fromEntries(rows.map((r) => [r.orderItemId, r]));
      const picked = [];
      if (Array.isArray(b.items)) {
        for (const raw of b.items) {
          const qty = Number(raw.qty);
          if (!qty || qty <= 0) continue;
          const row = rowMap[raw.orderItemId];
          if (!row) throw notFound('退款明细不存在');
          if (qty > row.refundableQty + 1e-9) {
            throw unprocessable('REFUND_QTY_OVER', `「${row.name}」可退数量只有 ${row.refundableQty}${row.unit || ''}，请改小退货数量`);
          }
          if (picked.some((p) => p.row.orderItemId === row.orderItemId)) throw bad('同一明细不能重复填写退货数量');
          picked.push({ row, qty, restock: !!raw.restock && row.canRestock, suggested: suggestedFor(row, qty) });
        }
      }
      const suggestedTotal = picked.reduce((s, p) => s + p.suggested, 0);
      const maxByPaid = Math.max(0, order.paidCents - order.refundedCents);
      let amountCents;
      if (b.amountCents == null) {
        amountCents = Math.min(suggestedTotal, maxByPaid);
      } else {
        amountCents = intCents(b.amountCents, 'amountCents');
        if (amountCents < 0) throw bad('退款金额不能为负数');
        if (picked.length && amountCents > suggestedTotal) {
          throw unprocessable('REFUND_OVER', `退款金额超过所选明细可退金额 ${(suggestedTotal / 100).toFixed(2)} 元`);
        }
        if (amountCents > maxByPaid) throw unprocessable('REFUND_OVER', '退款金额超过已收未退金额');
      }
      // 次卡退回：抵扣行退满整行且核销未退过 → 退回次数
      const cardReturns = [];
      for (const p of picked) {
        if (!p.row.redeemed) continue;
        const cumQty = (p.row.refundedQty || 0) + p.qty;
        if (cumQty < p.row.qty - 1e-9) continue;
        const red = redemptions.find((r) => !r.refunded
          && (r.groomingItemId ? r.groomingItemId === p.row.groomingItemId : r.amountCents === p.row.amountCents));
        if (red) cardReturns.push(red);
      }
      if (!picked.length && amountCents <= 0) throw bad('请选择要退的明细和数量');
      if (amountCents <= 0 && !cardReturns.length) {
        throw unprocessable('ZERO_REFUND', '所选明细可退金额为 0（如已被优惠全额抵扣），无须退款');
      }
      // 实际金额按建议额比例分摊回各行记账（最大余数法）
      const alloc = allocateDiscount(picked.map((p) => p.suggested), amountCents);
      const restocked = [];
      for (let i = 0; i < picked.length; i++) {
        const p = picked[i];
        await tx.orderItem.update({
          where: { id: p.row.orderItemId },
          data: {
            refundedQty: Math.round(((p.row.refundedQty || 0) + p.qty) * 1000) / 1000,
            refundedCents: (p.row.refundedCents || 0) + alloc[i],
          },
        });
        if (p.restock && p.row.catalogItemId) {
          await addStock(tx, req.orgId, p.row.catalogItemId, p.qty, 'refund_restock', order.id, '', req.user.displayName || req.user.username);
          restocked.push({ name: p.row.name, qty: p.qty, unit: p.row.unit });
        }
      }
      for (const red of cardReturns) {
        const card = await tx.cardAccount.findFirst({ where: { id: red.cardAccountId, organizationId: req.orgId } });
        if (card) {
          await tx.cardAccount.update({ where: { id: card.id }, data: { remainingTimes: card.remainingTimes + red.times } });
        }
        await tx.cardRedemption.update({ where: { id: red.id }, data: { refunded: true } });
      }
      const summary = picked.map((p) => `${p.row.name}×${p.qty}${p.row.unit || ''}`).join('、');
      await tx.payment.create({
        data: {
          organizationId: req.orgId, orderId: order.id,
          method: amountCents > 0 ? method : 'card', amountCents, kind: 'refund',
          reason: [b.reason || '', summary ? `退明细：${summary}` : '', cardReturns.length ? `退回次卡 ${cardReturns.reduce((s, r) => s + r.times, 0)} 次` : '']
            .filter(Boolean).join('；'),
          operatorName: req.user.displayName || req.user.username,
        },
      });
      if (method === 'stored' && amountCents > 0) {
        if (!order.customerId) throw unprocessable('STORED_NEEDS_CUSTOMER', '退回储值需要订单有客户');
        const acct = await tx.storedValueAccount.findFirst({ where: { organizationId: req.orgId, customerId: order.customerId } });
        if (acct) await tx.storedValueAccount.update({ where: { id: acct.id }, data: { principalCents: acct.principalCents + amountCents } });
        else await tx.storedValueAccount.create({ data: { organizationId: req.orgId, customerId: order.customerId, principalCents: amountCents } });
        await tx.storedValueTxn.create({
          data: { organizationId: req.orgId, customerId: order.customerId, type: 'refund_to_stored', principalDelta: amountCents, orderId: order.id },
        });
      }
      const refundedCents = order.refundedCents + amountCents;
      const allCardReturned = redemptions.every((r) => r.refunded || cardReturns.some((c) => c.id === r.id));
      const status = refundedCents >= order.paidCents && allCardReturned && (order.paidCents > 0 || cardReturns.length)
        ? 'refunded' : order.status;
      await tx.order.update({ where: { id: order.id }, data: { refundedCents, status } });
      return {
        order: await getOrder(tx, req.orgId, order.id),
        refund: {
          amountCents, suggestedCents: suggestedTotal, restocked,
          cardTimesReturned: cardReturns.reduce((s, r) => s + r.times, 0),
        },
      };
    });
    res.json(result);
  }));

  app.post('/api/orders/:id/cancel', requireAuth, wrap(async (req, res) => {
    const result = await prisma.$transaction(async (tx) => {
      const order = await tx.order.findFirst({ where: { id: req.params.id, organizationId: req.orgId } });
      if (!order) throw notFound('订单不存在');
      if (order.paidCents > 0) throw unprocessable('ORDER_PAID', '已收款的订单不能作废，请走退款');
      await tx.order.update({ where: { id: order.id }, data: { status: 'cancelled' } });
      if (order.visitId) {
        // 零费用/全额抵扣结清时已扣库存，作废须回库并清标记
        const vItems = await tx.visitItem.findMany({ where: { organizationId: req.orgId, visitId: order.visitId } });
        for (const it of vItems) {
          if (!it.dispensed || !it.catalogItemId) continue;
          const cat = await tx.catalogItem.findFirst({ where: { id: it.catalogItemId, organizationId: req.orgId } });
          if (cat && (cat.kind === 'drug' || cat.kind === 'product')) {
            await addStock(tx, req.orgId, it.catalogItemId, it.qty, 'refund_restock', order.id, '', req.user.displayName || req.user.username);
          }
          await tx.visitItem.update({ where: { id: it.id }, data: { dispensed: false } });
        }
        await tx.visit.update({ where: { id: order.visitId }, data: { status: 'cancelled' } });
      }
      if (order.groomingId) await tx.groomingOrder.update({ where: { id: order.groomingId }, data: { orderId: null } });
      return { order: await getOrder(tx, req.orgId, order.id) };
    });
    res.json(result);
  }));

  // ---------- 会员：储值/次卡 ----------
  app.post('/api/member/recharge', requireAuth, wrap(async (req, res) => {
    const b = req.body || {};
    const discountRates = parseDiscountRates(b);
    const amountCents = intCents(b.amountCents, 'amountCents');
    const giftCents = b.giftCents == null ? 0 : intCents(b.giftCents, 'giftCents');
    if (amountCents <= 0) throw bad('充值金额必须大于 0');
    const payment = validatePayment(b.payment || { method: 'wechat', amountCents }, { allowStored: false });
    await assertPaymentEnabled(req.orgId, payment);
    if (payment.amountCents !== amountCents) throw bad('收款金额应与充值本金一致');
    const result = await runIdempotent(req.orgId, 'member-recharge', b.idempotencyKey, async (tx) => {
      const customer = await tx.customer.findFirst({ where: { id: b.customerId, organizationId: req.orgId } });
      if (!customer) throw notFound('客户不存在');
      const order = await createOrder(tx, req.orgId, {
        source: 'member', operatorName: req.user.displayName || req.user.username, customerId: customer.id,
        items: [{ catalogItemId: null, category: 'member', name: giftCents ? `储值充值（赠 ${(giftCents / 100).toFixed(2)} 元）` : '储值充值', unit: '次', priceCents: amountCents, qty: 1, amountCents }],
        payment,
      });
      let acct = await tx.storedValueAccount.findFirst({ where: { organizationId: req.orgId, customerId: customer.id } });
      if (acct) {
        acct = await tx.storedValueAccount.update({
          where: { id: acct.id },
          data: { principalCents: acct.principalCents + amountCents, giftCents: acct.giftCents + giftCents, ...discountRates },
        });
      } else {
        acct = await tx.storedValueAccount.create({
          data: { organizationId: req.orgId, customerId: customer.id, principalCents: amountCents, giftCents, ...discountRates },
        });
      }
      if (Object.keys(discountRates).length) {
        await audit(tx, req, 'member_discount', `客户「${customer.name}」充值时设置会员折扣：${discountDetail(acct)}`);
      }
      await tx.storedValueTxn.create({
        data: { organizationId: req.orgId, customerId: customer.id, type: 'recharge', principalDelta: amountCents, giftDelta: giftCents, orderId: order.id },
      });
      return { order, storedValue: acct };
    });
    res.json(result);
  }));

  app.post('/api/member/cards', requireAuth, wrap(async (req, res) => {
    const b = req.body || {};
    const result = await runIdempotent(req.orgId, 'member-cards', b.idempotencyKey, async (tx) => {
      const customer = await tx.customer.findFirst({ where: { id: b.customerId, organizationId: req.orgId } });
      if (!customer) throw notFound('客户不存在');
      const pkg = await tx.catalogItem.findFirst({ where: { id: b.packageItemId, organizationId: req.orgId } });
      if (!pkg) throw notFound('次卡套餐不存在');
      if (pkg.kind !== 'package' || !pkg.cardTimes) throw unprocessable('NOT_PACKAGE', '该条目不是次卡套餐');
      const payment = validatePayment(b.payment || { method: 'wechat', amountCents: pkg.priceCents });
    await assertPaymentEnabled(req.orgId, payment);
      const order = await createOrder(tx, req.orgId, {
        source: 'member', operatorName: req.user.displayName || req.user.username, customerId: customer.id,
        items: [{ catalogItemId: pkg.id, category: 'member', name: pkg.name, unit: pkg.unit, priceCents: pkg.priceCents, qty: 1, amountCents: pkg.priceCents }],
        payment,
      });
      const card = await tx.cardAccount.create({
        data: {
          organizationId: req.orgId, customerId: customer.id, packageItemId: pkg.id, name: pkg.name,
          totalTimes: pkg.cardTimes, remainingTimes: pkg.cardTimes, orderId: order.id,
        },
      });
      return { order, card };
    });
    res.json(result);
  }));

  // 设置/修改会员分类折扣（客户管理详情储值区）：无储值账户时建零余额账户开通，留操作记录
  app.post('/api/member/discounts', requireAuth, wrap(async (req, res) => {
    const b = req.body || {};
    const discountRates = parseDiscountRates(b);
    if (!Object.keys(discountRates).length) throw bad('请填写要设置的折扣（医疗/洗护/零售折数，10 或留空为无折扣）');
    const result = await prisma.$transaction(async (tx) => {
      const customer = await tx.customer.findFirst({ where: { id: b.customerId, organizationId: req.orgId } });
      if (!customer) throw notFound('客户不存在');
      let acct = await tx.storedValueAccount.findFirst({ where: { organizationId: req.orgId, customerId: customer.id } });
      if (acct) acct = await tx.storedValueAccount.update({ where: { id: acct.id }, data: discountRates });
      else acct = await tx.storedValueAccount.create({ data: { organizationId: req.orgId, customerId: customer.id, ...discountRates } });
      await audit(tx, req, 'member_discount', `客户「${customer.name}」会员折扣改为：${discountDetail(acct)}`);
      return { storedValue: acct, memberDiscounts: discountRatesOf(acct) };
    });
    res.json(result);
  }));

  // 退卡：只退剩余本金，赠金清零不退
  app.post('/api/member/refund-card', requireAuth, wrap(async (req, res) => {
    const b = req.body || {};
    const method = b.method || 'cash';
    if (method === 'stored') throw bad('退卡不能退回储值');
    const result = await runIdempotent(req.orgId, 'member-refund-card', b.idempotencyKey, async (tx) => {
      const customer = await tx.customer.findFirst({ where: { id: b.customerId, organizationId: req.orgId } });
      if (!customer) throw notFound('客户不存在');
      const acct = await tx.storedValueAccount.findFirst({ where: { organizationId: req.orgId, customerId: customer.id } });
      if (!acct || (acct.principalCents === 0 && acct.giftCents === 0)) throw unprocessable('NO_BALANCE', '该客户没有可退的储值余额');
      const refundCents = acct.principalCents;
      const giftClearedCents = acct.giftCents;
      const order = await tx.order.create({
        data: {
          organizationId: req.orgId, source: 'member', status: 'refunded', customerId: customer.id,
          totalCents: refundCents, refundedCents: refundCents, note: '储值退卡（只退本金）',
        },
      });
      await tx.orderItem.create({
        data: { organizationId: req.orgId, orderId: order.id, name: '储值退卡', unit: '次', priceCents: refundCents, qty: 1, amountCents: refundCents },
      });
      if (refundCents > 0) {
        await tx.payment.create({
          data: { organizationId: req.orgId, orderId: order.id, method, amountCents: refundCents, kind: 'refund', reason: '储值退卡', operatorName: req.user.displayName || req.user.username },
        });
      }
      await tx.storedValueAccount.update({ where: { id: acct.id }, data: { principalCents: 0, giftCents: 0 } });
      await tx.storedValueTxn.create({
        data: { organizationId: req.orgId, customerId: customer.id, type: 'refund_card', principalDelta: -refundCents, giftDelta: -giftClearedCents, orderId: order.id },
      });
      return { refundCents, giftClearedCents, order: await getOrder(tx, req.orgId, order.id) };
    });
    res.json(result);
  }));
}

module.exports = { registerBiz };
