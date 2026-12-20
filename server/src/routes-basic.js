const crypto = require('crypto');
const { prisma, publicUser, publicOrg, publicCatalog, discountRatesOf, assertOrgUsable } = require('./core');
const { verifyPassword, signJwt } = require('./auth');
const { ApiError, bad, notFound, unprocessable, beijingDayRange, usesLabel, USE_LABEL, LIMITS, checkLen, parsePage } = require('./util');
const { applyPresets } = require('./presets');

const wrap = (fn) => (req, res, next) => fn(req, res, next).catch(next);

function registerBasic(app, requireAuth) {
  // ---------- 登录 ----------
  app.post('/api/auth/login', wrap(async (req, res) => {
    const { username, password } = req.body || {};
    if (!username || !password) throw bad('请输入账号和密码');
    // 账号在组织内唯一；登录时按用户名找（admin/手机号），同名多组织时逐个验密码
    const candidates = await prisma.user.findMany({ where: { username: String(username), enabled: true } });
    const user = candidates.find((u) => verifyPassword(password, u.passwordHash));
    if (!user) throw new ApiError(401, 'LOGIN_FAILED', '账号或密码不正确');
    const org = await prisma.organization.findUnique({ where: { id: user.organizationId } });
    assertOrgUsable(org); // 停用/到期给明确提示，不发 token
    // 单账号单设备：每次登录换新会话号，旧设备 token 立即失效（后登踢先登）
    const sessionId = crypto.randomUUID();
    await prisma.user.update({ where: { id: user.id }, data: { sessionId } });
    const token = signJwt({ typ: 'login', userId: user.id, orgId: user.organizationId, role: user.role, sid: sessionId }, 7 * 24 * 3600);
    res.json({ token, user: publicUser(user), organization: publicOrg(org) });
  }));

  app.get('/api/me', requireAuth, wrap(async (req, res) => {
    const org = await prisma.organization.findUnique({ where: { id: req.orgId } });
    res.json({ user: publicUser(req.user), organization: publicOrg(org) });
  }));

  // ---------- 工作台 ----------
  app.get('/api/dashboard', requireAuth, wrap(async (req, res) => {
    const orgId = req.orgId;
    const { start, end } = beijingDayRange();
    const [waitingVisits, unpaidOrders, todayAgg, catalogCount, customerCount, visitCount] = await Promise.all([
      prisma.visit.count({ where: { organizationId: orgId, status: { in: ['waiting', 'in_progress'] } } }),
      prisma.order.count({ where: { organizationId: orgId, status: { in: ['unpaid', 'partial', 'held'] } } }),
      prisma.payment.groupBy({
        by: ['method', 'kind'],
        where: { organizationId: orgId, createdAt: { gte: start, lt: end } },
        _sum: { amountCents: true },
      }),
      prisma.catalogItem.count({ where: { organizationId: orgId, enabled: true } }),
      prisma.customer.count({ where: { organizationId: orgId } }),
      prisma.visit.count({ where: { organizationId: orgId } }),
    ]);
    const byMethod = {};
    let refundCents = 0;
    for (const p of todayAgg) {
      if (p.kind === 'refund') refundCents += p._sum.amountCents || 0;
      else byMethod[p.method] = (byMethod[p.method] || 0) + (p._sum.amountCents || 0);
    }
    const incomeCents = Object.values(byMethod).reduce((s, v) => s + v, 0);
    res.json({
      counts: { waitingVisits, unpaidOrders },
      today: { incomeCents, refundCents, netCents: incomeCents - refundCents, byMethod },
      onboarding: {
        hasCatalog: catalogCount > 0,
        hasCustomer: customerCount > 0,
        hasVisit: visitCount > 0,
        done: catalogCount > 0 && customerCount > 0 && visitCount > 0,
      },
    });
  }));

  // ---------- 搜索 ----------
  app.get('/api/search', requireAuth, wrap(async (req, res) => {
    const q = String(req.query.q || '').trim();
    if (!q) return res.json({ results: [], total: 0, truncated: false });
    // 搜索类限量返回：客户/宠物各最多 20 条，超出提示缩小范围
    const custWhere = { organizationId: req.orgId, OR: [{ name: { contains: q } }, { phone: { contains: q } }] };
    const petWhere = { organizationId: req.orgId, name: { contains: q } };
    const [customers, pets, custTotal, petTotal] = await Promise.all([
      prisma.customer.findMany({ where: custWhere, take: 20, orderBy: { createdAt: 'desc' } }),
      prisma.pet.findMany({ where: petWhere, take: 20, orderBy: { createdAt: 'desc' } }),
      prisma.customer.count({ where: custWhere }),
      prisma.pet.count({ where: petWhere }),
    ]);
    const custIds = [...new Set([...customers.map((c) => c.id), ...pets.map((x) => x.customerId)])];
    const [owners, custPets] = await Promise.all([
      custIds.length ? prisma.customer.findMany({ where: { organizationId: req.orgId, id: { in: custIds } } }) : [],
      customers.length
        ? prisma.pet.findMany({
          where: { organizationId: req.orgId, customerId: { in: customers.map((c) => c.id) } },
          orderBy: { createdAt: 'asc' },
        }) : [],
    ]);
    const ownerMap = Object.fromEntries(owners.map((c) => [c.id, c]));
    const results = [
      // 客户行带名下宠物，前端直接展开成可点行，不再逐个补拉详情
      ...customers.map((c) => ({
        type: 'customer', customerId: c.id, name: c.name, phone: c.phone,
        label: `${c.name} ${c.phone}`.trim(),
        pets: custPets.filter((x) => x.customerId === c.id),
      })),
      ...pets.map((x) => ({
        type: 'pet', petId: x.id, customerId: x.customerId, name: x.name, species: x.species, breed: x.breed,
        weightKg: x.weightKg, allergyNote: x.allergyNote,
        ownerName: ownerMap[x.customerId] ? ownerMap[x.customerId].name : '',
        ownerPhone: ownerMap[x.customerId] ? ownerMap[x.customerId].phone : '',
        label: `${x.name}（${ownerMap[x.customerId] ? ownerMap[x.customerId].name : ''}）`,
      })),
    ];
    res.json({
      results, total: custTotal + petTotal,
      truncated: custTotal > customers.length || petTotal > pets.length,
    });
  }));

  // ---------- 客户/宠物 ----------
  app.post('/api/customers', requireAuth, wrap(async (req, res) => {
    const { name, phone, note, pet } = req.body || {};
    if (!name) throw bad('客户姓名不能为空');
    checkLen(name, '客户姓名', LIMITS.customerName);
    checkLen(phone || '', '客户手机号', LIMITS.phone);
    if (pet && pet.name) {
      checkLen(pet.name, '宠物名字', LIMITS.petName);
      checkLen(pet.breed || '', '宠物品种', LIMITS.breed);
    }
    const result = await prisma.$transaction(async (tx) => {
      const customer = await tx.customer.create({
        data: { organizationId: req.orgId, name: String(name), phone: String(phone || ''), note: String(note || '') },
      });
      let createdPet = null;
      if (pet && pet.name) {
        createdPet = await tx.pet.create({
          data: {
            organizationId: req.orgId, customerId: customer.id, name: String(pet.name),
            species: pet.species || 'dog', breed: pet.breed || '', sex: pet.sex || '',
            weightKg: pet.weightKg == null ? null : Number(pet.weightKg),
            birthDate: pet.birthDate ? new Date(pet.birthDate) : null,
            allergyNote: pet.allergyNote || '',
          },
        });
      }
      return { customer, pet: createdPet };
    });
    res.status(201).json(result);
  }));

  app.get('/api/customers', requireAuth, wrap(async (req, res) => {
    const q = String(req.query.q || '').trim();
    const where = { organizationId: req.orgId };
    if (q) {
      // 姓名/手机号/宠物名都能搜（宠物名先查主人 id）
      const petOwners = await prisma.pet.findMany({
        where: { organizationId: req.orgId, name: { contains: q } },
        select: { customerId: true }, take: 500,
      });
      where.OR = [
        { name: { contains: q } }, { phone: { contains: q } },
        ...(petOwners.length ? [{ id: { in: [...new Set(petOwners.map((x) => x.customerId))] } }] : []),
      ];
    }
    const { page, pageSize, skip, take } = parsePage(req.query);
    const [total, customers] = await Promise.all([
      prisma.customer.count({ where }),
      prisma.customer.findMany({ where, skip, take, orderBy: { createdAt: 'desc' } }),
    ]);
    const ids = customers.map((c) => c.id);
    const [pets, stored, cards] = await Promise.all([
      ids.length ? prisma.pet.findMany({ where: { organizationId: req.orgId, customerId: { in: ids } }, orderBy: { createdAt: 'asc' } }) : [],
      ids.length ? prisma.storedValueAccount.findMany({ where: { organizationId: req.orgId, customerId: { in: ids } } }) : [],
      ids.length ? prisma.cardAccount.groupBy({
        by: ['customerId'], where: { organizationId: req.orgId, customerId: { in: ids } },
        _sum: { remainingTimes: true },
      }) : [],
    ]);
    const storedMap = Object.fromEntries(stored.map((x) => [x.customerId, x.principalCents + x.giftCents]));
    const discountMap = Object.fromEntries(stored.map((x) => [x.customerId, discountRatesOf(x)]));
    const cardMap = Object.fromEntries(cards.map((x) => [x.customerId, x._sum.remainingTimes || 0]));
    res.json({
      customers: customers.map((c) => ({
        ...c,
        pets: pets.filter((x) => x.customerId === c.id),
        storedBalanceCents: storedMap[c.id] || 0,
        memberDiscounts: discountMap[c.id] || null,
        cardRemainingTimes: cardMap[c.id] || 0,
      })),
      total, page, pageSize,
    });
  }));

  app.get('/api/customers/:id', requireAuth, wrap(async (req, res) => {
    const customer = await prisma.customer.findFirst({ where: { id: req.params.id, organizationId: req.orgId } });
    if (!customer) throw notFound('客户不存在');
    // 历史混排服务端分页：先只取三类单据的 id+时间合并排序，截一页再取整行
    const histPage = Math.max(1, Math.floor(Number(req.query.historyPage)) || 1);
    const histSize = Math.min(100, Math.max(1, Math.floor(Number(req.query.historyPageSize)) || 20));
    const petFilter = req.query.petId ? { petId: String(req.query.petId) } : {};
    const base = { organizationId: req.orgId, customerId: customer.id, ...petFilter };
    const [pets, stored, cards, orderKeys, visitKeys, groomingKeys, spentAgg] = await Promise.all([
      prisma.pet.findMany({ where: { organizationId: req.orgId, customerId: customer.id }, orderBy: { createdAt: 'asc' } }),
      prisma.storedValueAccount.findFirst({ where: { organizationId: req.orgId, customerId: customer.id } }),
      prisma.cardAccount.findMany({ where: { organizationId: req.orgId, customerId: customer.id }, orderBy: { createdAt: 'desc' }, take: 100 }),
      prisma.order.findMany({ where: base, select: { id: true, createdAt: true } }),
      prisma.visit.findMany({ where: base, select: { id: true, createdAt: true } }),
      prisma.groomingOrder.findMany({ where: base, select: { id: true, createdAt: true } }),
      prisma.order.aggregate({
        where: { organizationId: req.orgId, customerId: customer.id, status: 'paid' },
        _sum: { totalCents: true },
      }),
    ]);
    const keys = [
      ...orderKeys.map((x) => ({ type: 'order', id: x.id, at: x.createdAt })),
      ...visitKeys.map((x) => ({ type: 'visit', id: x.id, at: x.createdAt })),
      ...groomingKeys.map((x) => ({ type: 'grooming', id: x.id, at: x.createdAt })),
    ].sort((a, b) => new Date(b.at) - new Date(a.at));
    const pageKeys = keys.slice((histPage - 1) * histSize, histPage * histSize);
    const idsOf = (t) => pageKeys.filter((k) => k.type === t).map((k) => k.id);
    const [orders, visits, grooming] = await Promise.all([
      idsOf('order').length ? prisma.order.findMany({ where: { organizationId: req.orgId, id: { in: idsOf('order') } } }) : [],
      idsOf('visit').length ? prisma.visit.findMany({ where: { organizationId: req.orgId, id: { in: idsOf('visit') } } }) : [],
      idsOf('grooming').length ? prisma.groomingOrder.findMany({ where: { organizationId: req.orgId, id: { in: idsOf('grooming') } } }) : [],
    ]);
    const byId = {
      order: Object.fromEntries(orders.map((x) => [x.id, x])),
      visit: Object.fromEntries(visits.map((x) => [x.id, x])),
      grooming: Object.fromEntries(grooming.map((x) => [x.id, x])),
    };
    const history = pageKeys
      .filter((k) => byId[k.type][k.id])
      .map((k) => ({ type: k.type, at: k.at, data: byId[k.type][k.id] }));
    res.json({
      customer, pets,
      storedValue: stored || { principalCents: 0, giftCents: 0 },
      memberDiscounts: discountRatesOf(stored),
      cards, history,
      historyTotal: keys.length, historyPage: histPage, historyPageSize: histSize,
      totalSpentCents: spentAgg._sum.totalCents || 0,
    });
  }));

  app.patch('/api/customers/:id', requireAuth, wrap(async (req, res) => {
    const customer = await prisma.customer.findFirst({ where: { id: req.params.id, organizationId: req.orgId } });
    if (!customer) throw notFound('客户不存在');
    const data = {};
    for (const f of ['name', 'phone', 'note']) if (req.body[f] != null) data[f] = String(req.body[f]);
    if (data.name != null) checkLen(data.name, '客户姓名', LIMITS.customerName);
    if (data.phone != null) checkLen(data.phone, '客户手机号', LIMITS.phone);
    res.json({ customer: await prisma.customer.update({ where: { id: customer.id }, data }) });
  }));

  app.post('/api/customers/:id/pets', requireAuth, wrap(async (req, res) => {
    const customer = await prisma.customer.findFirst({ where: { id: req.params.id, organizationId: req.orgId } });
    if (!customer) throw notFound('客户不存在');
    const b = req.body || {};
    if (!b.name) throw bad('宠物名字不能为空');
    checkLen(b.name, '宠物名字', LIMITS.petName);
    checkLen(b.breed || '', '宠物品种', LIMITS.breed);
    const pet = await prisma.pet.create({
      data: {
        organizationId: req.orgId, customerId: customer.id, name: String(b.name),
        species: b.species || 'dog', breed: b.breed || '', sex: b.sex || '',
        weightKg: b.weightKg == null ? null : Number(b.weightKg),
        birthDate: b.birthDate ? new Date(b.birthDate) : null,
        allergyNote: b.allergyNote || '',
      },
    });
    res.status(201).json({ pet });
  }));

  app.patch('/api/pets/:id', requireAuth, wrap(async (req, res) => {
    const pet = await prisma.pet.findFirst({ where: { id: req.params.id, organizationId: req.orgId } });
    if (!pet) throw notFound('宠物不存在');
    const b = req.body || {};
    const data = {};
    for (const f of ['name', 'species', 'breed', 'sex', 'allergyNote']) if (b[f] != null) data[f] = String(b[f]);
    if (data.name != null) checkLen(data.name, '宠物名字', LIMITS.petName);
    if (data.breed != null) checkLen(data.breed, '宠物品种', LIMITS.breed);
    if (b.weightKg !== undefined) data.weightKg = b.weightKg == null ? null : Number(b.weightKg);
    if (b.birthDate !== undefined) data.birthDate = b.birthDate ? new Date(b.birthDate) : null;
    res.json({ pet: await prisma.pet.update({ where: { id: pet.id }, data }) });
  }));

  // ---------- 目录 ----------
  app.get('/api/catalog', requireAuth, wrap(async (req, res) => {
    const where = { organizationId: req.orgId, enabled: true };
    const use = req.query.use;
    if (use === 'medical') where.useMedical = true;
    else if (use === 'grooming') where.useGrooming = true;
    else if (use === 'retail') where.useRetail = true;
    else if (use) throw bad('use 只能是 medical/grooming/retail');
    if (req.query.kind) {
      if (!['drug', 'service', 'package', 'product'].includes(String(req.query.kind))) throw bad('kind 不合法');
      where.kind = String(req.query.kind);
    }
    const q = String(req.query.q || '').trim();
    if (q) where.OR = [{ name: { contains: q } }, { barcode: { contains: q } }];
    const { page, pageSize, skip, take } = parsePage(req.query);
    const [total, items] = await Promise.all([
      prisma.catalogItem.count({ where }),
      prisma.catalogItem.findMany({ where, orderBy: [{ kind: 'asc' }, { name: 'asc' }], skip, take }),
    ]);
    res.json({ items: items.map(publicCatalog), total, page, pageSize });
  }));

  // 低库存提醒：服务端算总数 + 前 6 项，不再把全目录拉到前端
  app.get('/api/catalog/alerts', requireAuth, wrap(async (req, res) => {
    const where = { organizationId: req.orgId, enabled: true, kind: { in: ['drug', 'product'] } };
    const items = await prisma.catalogItem.findMany({
      where, select: { id: true, name: true, stockQty: true, unit: true, useMedical: true, useGrooming: true, useRetail: true },
    });
    // 低库存线是条目字段（默认 5），逐项比较只能在内存里筛；只取必要列
    const lowAll = items.filter((i) => (i.stockQty ?? 0) <= 5);
    res.json({ lowTotal: lowAll.length, low: lowAll.slice(0, 6).map(publicCatalog) });
  }));

  app.get('/api/catalog/barcode/:code', requireAuth, wrap(async (req, res) => {
    const item = await prisma.catalogItem.findFirst({
      where: { organizationId: req.orgId, barcode: req.params.code, enabled: true },
    });
    if (!item) throw notFound('没有找到这个条码的商品');
    const use = req.query.use;
    if (use) {
      const ok = use === 'medical' ? item.useMedical : use === 'grooming' ? item.useGrooming : use === 'retail' ? item.useRetail : null;
      if (ok === null) throw bad('use 只能是 medical/grooming/retail');
      if (!ok) {
        throw unprocessable('WRONG_USE',
          `扫到的「${item.name}」用途为${usesLabel(item)}，不能在${USE_LABEL[use]}使用。如需${USE_LABEL[use]}销售，请到库存里给它勾选${USE_LABEL[use]}用途。`,
          { item: publicCatalog(item) });
      }
    }
    res.json({ item: publicCatalog(item) });
  }));

  function catalogData(b, partial) {
    const data = {};
    const set = (k, v) => { if (v !== undefined) data[k] = v; };
    if (!partial && !b.name) throw bad('条目名称不能为空');
    if (b.name != null) checkLen(b.name, '商品/项目名称', LIMITS.itemName);
    if (b.unit != null) checkLen(b.unit, '单位', LIMITS.unit);
    if (b.barcode) checkLen(b.barcode, '条码', LIMITS.barcode);
    if (b.doseUnitText != null) checkLen(b.doseUnitText, '剂量单位', LIMITS.doseUnitText);
    set('name', b.name != null ? String(b.name) : undefined);
    if (b.kind != null) {
      if (!['drug', 'service', 'package', 'product'].includes(b.kind)) throw bad('kind 不合法');
      data.kind = b.kind;
    }
    set('unit', b.unit != null ? String(b.unit) : undefined);
    if (b.priceCents != null) {
      if (!Number.isInteger(Number(b.priceCents)) || Number(b.priceCents) < 0) throw bad('priceCents 必须是非负整数（分）');
      data.priceCents = Number(b.priceCents);
    }
    if (b.costCents != null) data.costCents = Number(b.costCents);
    if (b.stockQty != null) data.stockQty = Number(b.stockQty);
    if (b.barcode !== undefined) data.barcode = b.barcode ? String(b.barcode) : null;
    if (Array.isArray(b.uses)) {
      data.useMedical = b.uses.includes('medical');
      data.useGrooming = b.uses.includes('grooming');
      data.useRetail = b.uses.includes('retail');
    }
    for (const f of ['useMedical', 'useGrooming', 'useRetail', 'enabled']) if (b[f] != null) data[f] = Boolean(b[f]);
    if (b.cardTimes !== undefined) data.cardTimes = b.cardTimes == null ? null : Number(b.cardTimes);
    if (b.dosePerKg !== undefined) data.dosePerKg = b.dosePerKg == null ? null : Number(b.dosePerKg);
    set('doseUnitText', b.doseUnitText != null ? String(b.doseUnitText) : undefined);
    return data;
  }

  app.post('/api/catalog', requireAuth, wrap(async (req, res) => {
    const data = catalogData(req.body || {}, false);
    try {
      const item = await prisma.catalogItem.create({ data: { organizationId: req.orgId, ...data } });
      res.status(201).json({ item: publicCatalog(item) });
    } catch (e) {
      if (e.code === 'P2002') throw unprocessable('BARCODE_EXISTS', '这个条码已经有商品了');
      throw e;
    }
  }));

  app.patch('/api/catalog/:id', requireAuth, wrap(async (req, res) => {
    const item = await prisma.catalogItem.findFirst({ where: { id: req.params.id, organizationId: req.orgId } });
    if (!item) throw notFound('条目不存在');
    try {
      const updated = await prisma.catalogItem.update({ where: { id: item.id }, data: catalogData(req.body || {}, true) });
      res.json({ item: publicCatalog(updated) });
    } catch (e) {
      if (e.code === 'P2002') throw unprocessable('BARCODE_EXISTS', '这个条码已经有商品了');
      throw e;
    }
  }));

  app.post('/api/catalog/presets', requireAuth, wrap(async (req, res) => {
    const result = await applyPresets(prisma, req.orgId);
    res.json(result);
  }));
}

module.exports = { registerBasic, wrap };
