const { prisma, requireSettings, audit, runIdempotent, addStock, publicUser, publicOrg, dueOf } = require('./core');
const { hashPassword, verifyPassword, signJwt } = require('./auth');
const { ApiError, bad, notFound, unprocessable, beijingDayRange, LIMITS, checkLen, parsePage } = require('./util');
const { wrap } = require('./routes-basic');

// 操作日志中文可读：字段名映射（存量英文串由前端同表翻译）
const SETTING_FIELD_LABEL = {
  name: '门店名称', phone: '门店电话', address: '门店地址',
  receiptHeader: '小票抬头', prescriptionHeader: '处方抬头', printFooter: '打印页脚',
  paymentMethods: '支付方式开关', printReceipt: '小票打印开关', printPrescription: '处方打印开关',
};
const USER_FIELD_LABEL = { enabled: '启用状态', displayName: '员工姓名', passwordHash: '重置密码' };
const labelFields = (data, map) => Object.keys(data).map((k) => map[k] || k).join('、');

function registerAdmin(app, requireAuth) {
  // ---------- 日结 ----------
  app.get('/api/cashier/daily', requireAuth, wrap(async (req, res) => {
    const { start, end, date } = beijingDayRange(req.query.date ? String(req.query.date) : undefined);
    const orgId = req.orgId;
    const dayWhere = { organizationId: orgId, createdAt: { gte: start, lt: end } };
    const [agg, memberOrders, unpaidTotal, unpaid, memberDiscountAgg] = await Promise.all([
      prisma.payment.groupBy({
        by: ['method', 'kind'], where: dayWhere,
        _sum: { amountCents: true }, _count: { _all: true },
      }),
      prisma.order.findMany({
        where: { organizationId: orgId, source: 'member', createdAt: { gte: start, lt: end }, status: { in: ['paid', 'partial'] } },
        select: { id: true, paidCents: true },
      }),
      prisma.order.count({ where: { organizationId: orgId, status: { in: ['unpaid', 'partial', 'held'] } } }),
      prisma.order.findMany({
        where: { organizationId: orgId, status: { in: ['unpaid', 'partial', 'held'] } },
        orderBy: { createdAt: 'asc' }, take: 20,
      }),
      // 当日订单会员折扣合计（就诊/洗护/零售，作废单不计）
      prisma.order.aggregate({
        where: { organizationId: orgId, createdAt: { gte: start, lt: end }, status: { not: 'cancelled' }, memberDiscountCents: { gt: 0 } },
        _sum: { memberDiscountCents: true }, _count: { _all: true },
      }),
    ]);
    const byMethod = {};
    const counts = {};
    let incomeCents = 0;
    let refundCents = 0;
    let refundCount = 0;
    for (const p of agg) {
      const amt = p._sum.amountCents || 0;
      if (p.kind === 'refund') { refundCents += amt; refundCount += p._count._all; }
      else {
        byMethod[p.method] = (byMethod[p.method] || 0) + amt;
        counts[p.method] = (counts[p.method] || 0) + p._count._all;
        incomeCents += amt;
      }
    }
    const memberOrderIds = memberOrders.map((o) => o.id);
    const memberItems = memberOrderIds.length
      ? await prisma.orderItem.findMany({
        where: { organizationId: orgId, orderId: { in: memberOrderIds } },
        select: { orderId: true, catalogItemId: true },
      }) : [];
    const cardOrderIds = new Set(memberItems.filter((i) => i.catalogItemId).map((i) => i.orderId));
    const rechargeOrders = memberOrders.filter((o) => !cardOrderIds.has(o.id));
    const cardOrders = memberOrders.filter((o) => cardOrderIds.has(o.id));
    res.json({
      date,
      byMethod,
      counts,
      incomeCents,
      refundCents,
      refundCount,
      netCents: incomeCents - refundCents,
      memberDiscountCents: memberDiscountAgg._sum.memberDiscountCents || 0,
      memberDiscountCount: memberDiscountAgg._count._all || 0,
      member: {
        rechargeCount: rechargeOrders.length,
        rechargeCents: rechargeOrders.reduce((sum, o) => sum + o.paidCents, 0),
        cardCount: cardOrders.length,
        cardCents: cardOrders.reduce((sum, o) => sum + o.paidCents, 0),
      },
      // 待收只回前 20 条预览 + 总数，完整列表走 /orders 分页
      unpaid: unpaid.map((o) => ({ ...o, dueCents: Math.max(0, dueOf(o) - o.paidCents) })),
      unpaidTotal,
    });
  }));

  // ---------- 历史收款 ----------
  app.get('/api/cashier/history', requireAuth, wrap(async (req, res) => {
    const orgId = req.orgId;
    const from = req.query.from ? beijingDayRange(String(req.query.from)).start : new Date(beijingDayRange().start.getTime() - 6 * 86400000);
    const to = req.query.to ? beijingDayRange(String(req.query.to)).end : beijingDayRange().end;
    const where = { organizationId: orgId, createdAt: { gte: from, lt: to } };
    if (req.query.method) where.method = String(req.query.method);
    // 类型/关键词先解析成订单 id 集合（只取 id 列），再对支付流水分页
    let orderIdSet = null;
    const restrict = (ids) => {
      const set = new Set(ids);
      orderIdSet = orderIdSet === null ? set : new Set([...orderIdSet].filter((x) => set.has(x)));
    };
    const type = req.query.type ? String(req.query.type) : '';
    if (type) {
      if (['visit', 'grooming', 'retail'].includes(type)) {
        const rows = await prisma.order.findMany({ where: { organizationId: orgId, source: type }, select: { id: true } });
        restrict(rows.map((r) => r.id));
      } else if (type === 'card' || type === 'recharge') {
        const member = await prisma.order.findMany({ where: { organizationId: orgId, source: 'member' }, select: { id: true } });
        const memberIds = member.map((r) => r.id);
        const cardItems = memberIds.length ? await prisma.orderItem.findMany({
          where: { organizationId: orgId, orderId: { in: memberIds }, catalogItemId: { not: null } },
          select: { orderId: true },
        }) : [];
        const cardIds = new Set(cardItems.map((i) => i.orderId));
        restrict(type === 'card' ? [...cardIds] : memberIds.filter((id) => !cardIds.has(id)));
      } else {
        throw bad('type 不合法');
      }
    }
    const q = String(req.query.q || '').trim();
    if (q) {
      const [custs, pets, byId] = await Promise.all([
        prisma.customer.findMany({
          where: { organizationId: orgId, OR: [{ name: { contains: q } }, { phone: { contains: q } }] },
          select: { id: true }, take: 500,
        }),
        prisma.pet.findMany({ where: { organizationId: orgId, name: { contains: q } }, select: { id: true }, take: 500 }),
        prisma.order.findMany({ where: { organizationId: orgId, id: { contains: q } }, select: { id: true }, take: 500 }),
      ]);
      const matched = byId.map((r) => r.id);
      if (custs.length || pets.length) {
        const rows = await prisma.order.findMany({
          where: {
            organizationId: orgId,
            OR: [
              ...(custs.length ? [{ customerId: { in: custs.map((c) => c.id) } }] : []),
              ...(pets.length ? [{ petId: { in: pets.map((x) => x.id) } }] : []),
            ],
          },
          select: { id: true },
        });
        matched.push(...rows.map((r) => r.id));
      }
      // 操作人也能搜：支付流水本身带 operatorName，与订单集合取并集
      if (orderIdSet === null) {
        where.OR = [{ orderId: { in: [...new Set(matched)] } }, { operatorName: { contains: q } }];
      } else {
        restrict(matched);
      }
    }
    if (orderIdSet !== null) where.orderId = { in: [...orderIdSet] };
    const { page, pageSize, skip, take } = parsePage(req.query, 20);
    const [total, payments] = await Promise.all([
      prisma.payment.count({ where }),
      prisma.payment.findMany({ where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip, take }),
    ]);
    const orderIds = [...new Set(payments.map((x) => x.orderId))];
    const orders = orderIds.length ? await prisma.order.findMany({ where: { organizationId: orgId, id: { in: orderIds } } }) : [];
    const orderMap = Object.fromEntries(orders.map((o) => [o.id, o]));
    const custIds = [...new Set(orders.map((o) => o.customerId).filter(Boolean))];
    const petIds = [...new Set(orders.map((o) => o.petId).filter(Boolean))];
    const [customers, pets, items] = await Promise.all([
      custIds.length ? prisma.customer.findMany({ where: { organizationId: orgId, id: { in: custIds } } }) : [],
      petIds.length ? prisma.pet.findMany({ where: { organizationId: orgId, id: { in: petIds } } }) : [],
      orderIds.length ? prisma.orderItem.findMany({ where: { organizationId: orgId, orderId: { in: orderIds } }, orderBy: { sortOrder: 'asc' } }) : [],
    ]);
    const custMap = Object.fromEntries(customers.map((c) => [c.id, c]));
    const petMap = Object.fromEntries(pets.map((x) => [x.id, x]));
    const typeOf = (o) => {
      if (!o) return 'retail';
      if (o.source !== 'member') return o.source;
      return items.some((i) => i.orderId === o.id && i.catalogItemId) ? 'card' : 'recharge';
    };
    const rows = payments.map((pay) => {
      const o = orderMap[pay.orderId] || {};
      return {
        id: pay.id, orderId: pay.orderId, time: pay.createdAt, method: pay.method, kind: pay.kind,
        amountCents: pay.amountCents, operatorName: pay.operatorName || '',
        source: o.source || '', type: typeOf(o), status: o.status || '',
        customer: o.customerId ? custMap[o.customerId] || null : null,
        pet: o.petId ? petMap[o.petId] || null : null,
        totalCents: o.totalCents ?? pay.amountCents, discountCents: o.discountCents ?? 0,
        memberDiscountCents: o.memberDiscountCents ?? 0,
        cardCoveredCents: o.cardCoveredCents ?? 0, paidCents: o.paidCents ?? pay.amountCents,
        refundedCents: o.refundedCents ?? 0,
        items: items.filter((i) => i.orderId === pay.orderId),
      };
    });
    res.json({ rows, total, page, pageSize });
  }));

  // ---------- 进货 / 库存 ----------
  app.post('/api/purchases', requireAuth, wrap(async (req, res) => {
    const b = req.body || {};
    if (!Array.isArray(b.items) || !b.items.length) throw bad('进货明细不能为空');
    checkLen(b.supplier || '', '供应商', LIMITS.supplier);
    const result = await runIdempotent(req.orgId, 'purchases', b.idempotencyKey, async (tx) => {
      const purchase = await tx.purchaseOrder.create({
        data: { organizationId: req.orgId, supplier: b.supplier || '', note: b.note || '' },
      });
      let totalCostCents = 0;
      const lines = [];
      for (const raw of b.items) {
        const qty = Number(raw.qty);
        if (!Number.isFinite(qty) || qty <= 0) throw bad('进货数量必须大于 0');
        const costCents = raw.costCents == null ? 0 : Number(raw.costCents);
        if (!Number.isInteger(costCents) || costCents < 0) throw bad('进价必须是非负整数（分）');
        let item;
        if (raw.catalogItemId) {
          item = await tx.catalogItem.findFirst({ where: { id: raw.catalogItemId, organizationId: req.orgId } });
          if (!item) throw notFound('进货条目不存在');
        } else if (raw.newItem && raw.newItem.name) {
          const n = raw.newItem;
          checkLen(n.name, '商品名称', LIMITS.itemName);
          checkLen(n.unit || '', '单位', LIMITS.unit);
          if (n.barcode) checkLen(n.barcode, '条码', LIMITS.barcode);
          const uses = Array.isArray(n.uses) ? n.uses : [];
          try {
            item = await tx.catalogItem.create({
              data: {
                organizationId: req.orgId, name: String(n.name),
                kind: ['drug', 'product'].includes(n.kind) ? n.kind : 'product',
                unit: n.unit || '件',
                priceCents: n.priceCents == null ? 0 : Number(n.priceCents),
                costCents,
                barcode: n.barcode ? String(n.barcode) : null,
                useMedical: uses.includes('medical') || Boolean(n.useMedical),
                useGrooming: uses.includes('grooming') || Boolean(n.useGrooming),
                useRetail: uses.includes('retail') || Boolean(n.useRetail),
              },
            });
          } catch (e) {
            if (e.code === 'P2002') throw unprocessable('BARCODE_EXISTS', `条码 ${n.barcode} 已有商品，请直接选已有商品进货`);
            throw e;
          }
        } else {
          throw bad('每行进货需选已有商品或填写新商品');
        }
        if (costCents > 0) await tx.catalogItem.update({ where: { id: item.id }, data: { costCents } });
        const updated = await addStock(tx, req.orgId, item.id, qty, 'purchase', purchase.id, '', req.user.displayName || req.user.username);
        const line = await tx.purchaseItem.create({
          data: {
            organizationId: req.orgId, purchaseId: purchase.id, catalogItemId: item.id,
            name: item.name, qty, costCents, expiryDate: raw.expiryDate ? new Date(raw.expiryDate) : null,
          },
        });
        totalCostCents += Math.round(costCents * qty);
        lines.push({ ...line, stockQty: updated.stockQty });
      }
      const done = await tx.purchaseOrder.update({ where: { id: purchase.id }, data: { totalCostCents } });
      return { purchase: { ...done, items: lines } };
    });
    res.status(201).json(result);
  }));

  app.get('/api/purchases', requireAuth, wrap(async (req, res) => {
    const where = { organizationId: req.orgId };
    if (req.query.from || req.query.to) {
      where.createdAt = {};
      if (req.query.from) where.createdAt.gte = beijingDayRange(String(req.query.from)).start;
      if (req.query.to) where.createdAt.lt = beijingDayRange(String(req.query.to)).end;
    }
    const { page, pageSize, skip, take } = parsePage(req.query);
    const [total, purchases] = await Promise.all([
      prisma.purchaseOrder.count({ where }),
      prisma.purchaseOrder.findMany({
        where, orderBy: { createdAt: 'desc' }, skip, take,
      }),
    ]);
    const ids = purchases.map((x) => x.id);
    const items = ids.length
      ? await prisma.purchaseItem.findMany({ where: { organizationId: req.orgId, purchaseId: { in: ids } } }) : [];
    res.json({
      purchases: purchases.map((x) => ({ ...x, items: items.filter((i) => i.purchaseId === x.id) })),
      total, page, pageSize,
    });
  }));

  // ---------- 库存流水（只读） ----------
  app.get('/api/stock/movements', requireAuth, wrap(async (req, res) => {
    const where = { organizationId: req.orgId };
    if (req.query.reason) {
      const reasons = String(req.query.reason).split(',').filter(Boolean);
      where.reason = reasons.length === 1 ? reasons[0] : { in: reasons };
    }
    if (req.query.from || req.query.to) {
      where.createdAt = {};
      if (req.query.from) where.createdAt.gte = beijingDayRange(String(req.query.from)).start;
      if (req.query.to) where.createdAt.lt = beijingDayRange(String(req.query.to)).end;
    }
    if (req.query.catalogItemId) where.catalogItemId = String(req.query.catalogItemId);
    const q = String(req.query.q || '').trim();
    if (q) {
      const matched = await prisma.catalogItem.findMany({
        where: { organizationId: req.orgId, OR: [{ name: { contains: q } }, { barcode: { contains: q } }] },
        select: { id: true },
      });
      where.catalogItemId = { in: matched.map((m) => m.id) };
    }
    const { page, pageSize, skip, take } = parsePage(req.query, 50);
    const [total, movements] = await Promise.all([
      prisma.stockMovement.count({ where }),
      prisma.stockMovement.findMany({
        where, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip, take,
      }),
    ]);
    const itemIds = [...new Set(movements.map((m) => m.catalogItemId))];
    const items = itemIds.length
      ? await prisma.catalogItem.findMany({ where: { organizationId: req.orgId, id: { in: itemIds } } }) : [];
    const itemMap = Object.fromEntries(items.map((i) => [i.id, i]));
    // 旧流水无 balanceAfter：按现库存减去其后所有变动倒算
    const legacy = movements.filter((m) => m.balanceAfter == null);
    const laterSum = {};
    for (const m of legacy) {
      const agg = await prisma.stockMovement.aggregate({
        where: {
          organizationId: req.orgId, catalogItemId: m.catalogItemId,
          OR: [{ createdAt: { gt: m.createdAt } }, { createdAt: m.createdAt, id: { gt: m.id } }],
        },
        _sum: { deltaQty: true },
      });
      laterSum[m.id] = agg._sum.deltaQty || 0;
    }
    res.json({
      rows: movements.map((m) => {
        const item = itemMap[m.catalogItemId];
        return {
          id: m.id, time: m.createdAt, catalogItemId: m.catalogItemId,
          itemName: item ? item.name : '（已删除条目）', unit: item ? item.unit : '',
          deltaQty: m.deltaQty, reason: m.reason, refId: m.refId, note: m.note,
          operatorName: m.operatorName || '',
          balanceAfter: m.balanceAfter != null ? m.balanceAfter
            : Math.round(((item ? item.stockQty : 0) - (laterSum[m.id] || 0)) * 1000) / 1000,
        };
      }),
      total, page, pageSize,
    });
  }));

  app.post('/api/stock/adjust', requireAuth, wrap(async (req, res) => {
    const b = req.body || {};
    if (!b.catalogItemId || b.newQty == null) throw bad('缺少条目或新库存数量');
    const result = await prisma.$transaction(async (tx) => {
      const item = await tx.catalogItem.findFirst({ where: { id: b.catalogItemId, organizationId: req.orgId } });
      if (!item) throw notFound('条目不存在');
      const delta = Number(b.newQty) - item.stockQty;
      const updated = await addStock(tx, req.orgId, item.id, delta, 'adjust', null, b.reason || '盘点调整', req.user.displayName || req.user.username);
      return { item: updated };
    });
    res.json(result);
  }));

  // ---------- 导入（行级错误，不整表拒绝） ----------
  app.post('/api/import/customers', requireAuth, wrap(async (req, res) => {
    const rows = (req.body && req.body.rows) || [];
    if (!Array.isArray(rows)) throw bad('rows 必须是数组');
    let created = 0;
    let skipped = 0;
    const errors = [];
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i] || {};
      try {
        if (!row.name) throw new Error('姓名为空');
        if (String(row.name).length > LIMITS.customerName) throw new Error(`客户姓名太长：最多 ${LIMITS.customerName} 个字，当前 ${String(row.name).length} 个字`);
        if (row.petName && String(row.petName).length > LIMITS.petName) throw new Error(`宠物名字太长：最多 ${LIMITS.petName} 个字`);
        if (row.breed && String(row.breed).length > LIMITS.breed) throw new Error(`宠物品种太长：最多 ${LIMITS.breed} 个字`);
        const phone = row.phone ? String(row.phone).trim() : '';
        if (phone.length > LIMITS.phone) throw new Error(`手机号太长：最多 ${LIMITS.phone} 个字符`);
        if (phone) {
          const dup = await prisma.customer.findFirst({ where: { organizationId: req.orgId, phone } });
          if (dup) { skipped++; continue; }
        }
        const customer = await prisma.customer.create({
          data: { organizationId: req.orgId, name: String(row.name), phone, note: row.note || '' },
        });
        if (row.petName) {
          await prisma.pet.create({
            data: {
              organizationId: req.orgId, customerId: customer.id, name: String(row.petName),
              species: (() => {
                const s = String(row.species || '').trim().toLowerCase();
                if (s === 'cat' || s === '猫') return 'cat';
                if (s === 'other' || s === '其他' || s === '其它') return 'other';
                return 'dog';
              })(),
              breed: row.breed || '',
            },
          });
        }
        created++;
      } catch (e) {
        errors.push({ row: i + 1, message: e.message });
      }
    }
    res.json({ created, skipped, errors });
  }));

  app.post('/api/import/catalog', requireAuth, wrap(async (req, res) => {
    const rows = (req.body && req.body.rows) || [];
    if (!Array.isArray(rows)) throw bad('rows 必须是数组');
    let created = 0;
    let skipped = 0;
    const errors = [];
    const parseUses = (v) => {
      // 用途可多填，中文逗号/顿号/英文逗号等分隔均可；三类全保留。
      // 商品与零售同义（库存三类口径：商品、洗护套餐、医疗）。
      const s = (Array.isArray(v) ? v.join(',') : String(v || '')).toLowerCase();
      return {
        useMedical: /medical|医疗/.test(s),
        useGrooming: /grooming|洗护/.test(s),
        useRetail: /retail|零售|商品/.test(s),
      };
    };
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i] || {};
      try {
        if (!row.name) throw new Error('名称为空');
        if (String(row.name).length > LIMITS.itemName) throw new Error(`商品/项目名称太长：最多 ${LIMITS.itemName} 个字，当前 ${String(row.name).length} 个字`);
        if (row.unit && String(row.unit).length > LIMITS.unit) throw new Error(`单位太长：最多 ${LIMITS.unit} 个字`);
        const barcode = row.barcode ? String(row.barcode).trim() : null;
        if (barcode && barcode.length > LIMITS.barcode) throw new Error(`条码太长：最多 ${LIMITS.barcode} 个字符`);
        if (barcode) {
          const dup = await prisma.catalogItem.findFirst({ where: { organizationId: req.orgId, barcode } });
          if (dup) { skipped++; continue; }
        }
        const priceCents = row.priceCents != null ? Number(row.priceCents)
          : row.priceYuan != null ? Math.round(Number(row.priceYuan) * 100) : 0;
        if (!Number.isFinite(priceCents) || priceCents < 0) throw new Error('价格不合法');
        const uses = parseUses(row.use || row.uses);
        if (!uses.useMedical && !uses.useGrooming && !uses.useRetail) uses.useRetail = true;
        await prisma.catalogItem.create({
          data: {
            organizationId: req.orgId, name: String(row.name),
            kind: ['drug', 'service', 'package', 'product'].includes(row.kind) ? row.kind : 'product',
            unit: row.unit || '件', priceCents,
            stockQty: row.stockQty == null ? 0 : Number(row.stockQty),
            barcode, ...uses,
          },
        });
        created++;
      } catch (e) {
        errors.push({ row: i + 1, message: e.code === 'P2002' ? '条码重复' : e.message });
      }
    }
    res.json({ created, skipped, errors });
  }));

  // ---------- 系统设置 ----------
  app.post('/api/settings/unlock', requireAuth, wrap(async (req, res) => {
    const { password } = req.body || {};
    if (!password) throw bad('请输入管理员密码');
    if (req.user.role === 'admin') {
      if (!verifyPassword(password, req.user.passwordHash)) throw new ApiError(401, 'UNLOCK_FAILED', '管理员密码不正确');
      const settingsToken = signJwt({ typ: 'settings', userId: req.user.id, orgId: req.orgId }, 10 * 60);
      return res.json({ settingsToken, expiresInSeconds: 600 });
    }
    const me = await prisma.user.findFirst({ where: { id: req.user.id, organizationId: req.orgId } });
    if (me.settingsLockedUntil && me.settingsLockedUntil > new Date()) {
      const mins = Math.ceil((me.settingsLockedUntil - new Date()) / 60000);
      throw new ApiError(423, 'SETTINGS_LOCKED_OUT', `密码错误次数过多，已锁定，请 ${mins} 分钟后再试`);
    }
    const admin = await prisma.user.findFirst({ where: { organizationId: req.orgId, role: 'admin', enabled: true } });
    if (!admin) throw new ApiError(500, 'NO_ADMIN', '组织没有可用的管理员账号');
    if (!verifyPassword(password, admin.passwordHash)) {
      const failCount = (me.settingsFailCount || 0) + 1;
      const locked = failCount >= 5;
      await prisma.user.update({
        where: { id: me.id },
        data: { settingsFailCount: locked ? 0 : failCount, settingsLockedUntil: locked ? new Date(Date.now() + 15 * 60 * 1000) : null },
      });
      await audit(prisma, req, 'settings.unlock_failed', locked ? '连错5次，锁定15分钟' : `第${failCount}次密码错误`);
      if (locked) throw new ApiError(423, 'SETTINGS_LOCKED_OUT', '密码连错 5 次，已锁定 15 分钟');
      throw new ApiError(401, 'UNLOCK_FAILED', `管理员密码不正确，还可尝试 ${5 - failCount} 次`);
    }
    await prisma.user.update({ where: { id: me.id }, data: { settingsFailCount: 0, settingsLockedUntil: null } });
    await audit(prisma, req, 'settings.unlock', '员工输入管理员密码进入系统设置');
    const settingsToken = signJwt({ typ: 'settings', userId: req.user.id, orgId: req.orgId }, 10 * 60);
    res.json({ settingsToken, expiresInSeconds: 600 });
  }));

  app.get('/api/settings', requireAuth, requireSettings, wrap(async (req, res) => {
    const org = await prisma.organization.findUnique({ where: { id: req.orgId } });
    res.json({ settings: publicOrg(org) });
  }));

  app.patch('/api/settings', requireAuth, requireSettings, wrap(async (req, res) => {
    const b = req.body || {};
    const data = {};
    if (b.storeName != null) data.name = String(b.storeName);
    if (b.name != null) data.name = String(b.name);
    for (const f of ['phone', 'address', 'receiptHeader', 'prescriptionHeader', 'printFooter']) {
      if (b[f] != null) data[f] = String(b[f]);
    }
    if (data.name != null) checkLen(data.name, '店名', LIMITS.storeName);
    if (data.phone != null) checkLen(data.phone, '联系电话', LIMITS.phone);
    if (data.address != null) checkLen(data.address, '地址', LIMITS.address);
    if (b.paymentMethods != null) {
      const list = (Array.isArray(b.paymentMethods) ? b.paymentMethods : String(b.paymentMethods).split(','))
        .map((x) => String(x).trim()).filter(Boolean);
      const switchable = ['wechat', 'alipay', 'cash', 'stored', 'other'];
      const unknown = list.filter((x) => x !== 'card' && !switchable.includes(x));
      if (unknown.length) throw bad(`支付方式不合法：${unknown.join('、')}`);
      // 至少留一种能收现金的方式，防止全关后无法收款（储值/次卡不算）
      if (!list.some((x) => ['wechat', 'alipay', 'cash', 'other'].includes(x))) {
        throw unprocessable('NO_PAYMENT_METHOD', '至少保留一种收款方式（微信/支付宝/现金/其他），全关了就没法收款了');
      }
      data.paymentMethods = [...new Set([...list, 'card'])].join(',');
    }
    if (b.printReceipt != null) data.printReceipt = Boolean(b.printReceipt);
    if (b.printPrescription != null) data.printPrescription = Boolean(b.printPrescription);
    const org = await prisma.$transaction(async (tx) => {
      const updated = await tx.organization.update({ where: { id: req.orgId }, data });
      await audit(tx, req, 'settings.update', `修改门店与打印设置：${labelFields(data, SETTING_FIELD_LABEL)}`);
      return updated;
    });
    res.json({ settings: publicOrg(org) });
  }));

  app.get('/api/settings/users', requireAuth, requireSettings, wrap(async (req, res) => {
    const users = await prisma.user.findMany({ where: { organizationId: req.orgId }, orderBy: { createdAt: 'asc' } });
    res.json({ users: users.map(publicUser), limit: 3 });
  }));

  app.post('/api/settings/users', requireAuth, requireSettings, wrap(async (req, res) => {
    const b = req.body || {};
    if (!b.username || !b.password) throw bad('账号和初始密码不能为空');
    checkLen(b.username, '账号', LIMITS.username);
    checkLen(b.displayName || '', '员工姓名', LIMITS.displayName);
    if (String(b.password).length < 6) throw bad('密码至少 6 位');
    const result = await prisma.$transaction(async (tx) => {
      const count = await tx.user.count({ where: { organizationId: req.orgId } });
      if (count >= 3) throw unprocessable('USER_LIMIT', 'Lite 版最多 3 个账号（1 个管理员 + 2 个员工）');
      const dup = await tx.user.findFirst({ where: { organizationId: req.orgId, username: String(b.username) } });
      if (dup) throw unprocessable('USERNAME_EXISTS', '该账号已存在');
      const user = await tx.user.create({
        data: {
          organizationId: req.orgId, username: String(b.username),
          displayName: b.displayName || '', role: 'staff',
          passwordHash: hashPassword(b.password),
        },
      });
      await audit(tx, req, 'settings.user_create', `新建员工账号 ${user.username}`);
      return user;
    });
    res.status(201).json({ user: publicUser(result) });
  }));

  app.patch('/api/settings/users/:id', requireAuth, requireSettings, wrap(async (req, res) => {
    const target = await prisma.user.findFirst({ where: { id: req.params.id, organizationId: req.orgId } });
    if (!target) throw notFound('账号不存在');
    const b = req.body || {};
    const data = {};
    if (b.enabled != null) {
      if (target.role === 'admin' && !b.enabled) throw unprocessable('ADMIN_PROTECTED', '管理员账号不能停用');
      data.enabled = Boolean(b.enabled);
    }
    if (b.displayName != null) { checkLen(b.displayName, '员工姓名', LIMITS.displayName); data.displayName = String(b.displayName); }
    if (b.resetPassword) {
      if (String(b.resetPassword).length < 6) throw bad('密码至少 6 位');
      data.passwordHash = hashPassword(b.resetPassword);
    }
    const user = await prisma.$transaction(async (tx) => {
      const updated = await tx.user.update({ where: { id: target.id }, data });
      await audit(tx, req, 'settings.user_update', `修改账号 ${target.username}：${labelFields(data, USER_FIELD_LABEL)}`);
      return updated;
    });
    res.json({ user: publicUser(user) });
  }));

  app.get('/api/settings/audit', requireAuth, requireSettings, wrap(async (req, res) => {
    const { page, pageSize, skip, take } = parsePage(req.query);
    const [total, logs] = await Promise.all([
      prisma.auditLog.count({ where: { organizationId: req.orgId } }),
      prisma.auditLog.findMany({
        where: { organizationId: req.orgId }, orderBy: { createdAt: 'desc' }, skip, take,
      }),
    ]);
    res.json({ logs, total, page, pageSize });
  }));

  app.get('/api/settings/export', requireAuth, requireSettings, wrap(async (req, res) => {
    const orgId = req.orgId;
    const where = { organizationId: orgId };
    const [organization, users, customers, pets, catalog, visits, visitItems, grooming, groomingItems,
      orders, orderItems, payments, storedAccounts, storedTxns, cards, cardRedemptions,
      purchases, purchaseItems, stockMovements] = await Promise.all([
      prisma.organization.findUnique({ where: { id: orgId } }),
      prisma.user.findMany({ where, select: { id: true, username: true, displayName: true, role: true, enabled: true, createdAt: true } }),
      prisma.customer.findMany({ where }), prisma.pet.findMany({ where }),
      prisma.catalogItem.findMany({ where }), prisma.visit.findMany({ where }),
      prisma.visitItem.findMany({ where }), prisma.groomingOrder.findMany({ where }),
      prisma.groomingItem.findMany({ where }), prisma.order.findMany({ where }),
      prisma.orderItem.findMany({ where }), prisma.payment.findMany({ where }),
      prisma.storedValueAccount.findMany({ where }), prisma.storedValueTxn.findMany({ where }),
      prisma.cardAccount.findMany({ where }), prisma.cardRedemption.findMany({ where }),
      prisma.purchaseOrder.findMany({ where }), prisma.purchaseItem.findMany({ where }),
      prisma.stockMovement.findMany({ where }),
    ]);
    await audit(prisma, req, 'settings.export', '导出 JSON 备份');
    res.setHeader('Content-Disposition', 'attachment; filename="canode-lite-backup.json"');
    res.json({
      exportedAt: new Date().toISOString(), organization: publicOrg(organization), users,
      customers, pets, catalog, visits, visitItems, grooming, groomingItems,
      orders, orderItems, payments, storedAccounts, storedTxns, cards, cardRedemptions,
      purchases, purchaseItems, stockMovements,
    });
  }));
}

module.exports = { registerAdmin };
