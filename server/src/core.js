const { prisma } = require('./db');
const { verifyJwt } = require('./auth');
const { ApiError, bad, notFound, unprocessable, PAYMENT_METHODS, LIMITS, checkLen } = require('./util');

// ---------- 鉴权 ----------
// 门店可用状态：签发台停用 > 订阅到期 > 使用中（临期30天内单独标）
function orgAccessStatus(org, now = new Date()) {
  if (!org) return 'disabled';
  if (org.status === 'disabled') return 'disabled';
  if (org.subscriptionExpiresAt && new Date(org.subscriptionExpiresAt) <= now) return 'expired';
  if (org.subscriptionExpiresAt && new Date(org.subscriptionExpiresAt) - now <= 30 * 24 * 3600 * 1000) return 'expiring';
  return 'active';
}

function assertOrgUsable(org) {
  const st = orgAccessStatus(org);
  if (st === 'disabled') {
    throw new ApiError(403, 'ORG_DISABLED', '该门店已被停用，数据保留，请联系服务商恢复开通');
  }
  if (st === 'expired') {
    const d = new Date(org.subscriptionExpiresAt);
    const bj = new Date(d.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
    throw new ApiError(403, 'ORG_EXPIRED', `订阅已于 ${bj} 到期，数据保留，请联系服务商续费后继续使用`);
  }
}

async function requireAuth(req, res, next) {
  try {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    const payload = verifyJwt(token);
    if (!payload || payload.typ !== 'login') throw new ApiError(401, 'UNAUTHORIZED', '登录已失效，请重新登录');
    const user = await prisma.user.findFirst({ where: { id: payload.userId, organizationId: payload.orgId } });
    if (!user || !user.enabled) throw new ApiError(401, 'UNAUTHORIZED', '账号不存在或已停用');
    // 单账号单设备：会话号与当前唯一会话不一致即已被新登录踢下线。
    // sessionId 为空=该账号在本功能上线后还没登录过，放行存量 token，下次登录起生效。
    if (user.sessionId && payload.sid !== user.sessionId) {
      throw new ApiError(401, 'SESSION_KICKED', '账号已在其他设备登录，本设备已下线，请重新登录');
    }
    const org = await prisma.organization.findUnique({ where: { id: user.organizationId } });
    assertOrgUsable(org); // 停用/到期后已发 token 也立即失效
    req.user = user;
    req.orgId = user.organizationId;
    req.org = org;
    next();
  } catch (e) { next(e); }
}

// 系统设置门：admin 直进；staff 须带 X-Settings-Token（unlock 后 10 分钟）
function requireSettings(req, res, next) {
  if (req.user.role === 'admin') return next();
  const payload = verifyJwt(req.headers['x-settings-token'] || '');
  if (payload && payload.typ === 'settings' && payload.userId === req.user.id && payload.orgId === req.orgId) return next();
  return next(new ApiError(403, 'SETTINGS_LOCKED', '系统设置需要先输入管理员密码解锁'));
}

async function audit(tx, req, action, detail) {
  await tx.auditLog.create({
    data: {
      organizationId: req.orgId,
      actorUserId: req.user.id,
      actorName: req.user.displayName || req.user.username,
      action,
      detail: detail || '',
    },
  });
}

// ---------- 幂等 ----------
// 同组织同 scope 同 key 重复提交返回首次结果，不重复执行。key 为空则直接执行。
async function runIdempotent(orgId, scope, key, fn) {
  if (key && String(key).length > 191) throw bad('请求标识太长，请刷新页面后重试');
  if (!key) return prisma.$transaction(fn);
  const existing = await prisma.idempotencyKey.findFirst({ where: { organizationId: orgId, scope, key: String(key) } });
  if (existing) return { ...JSON.parse(existing.resultJson), idempotentReplay: true };
  try {
    return await prisma.$transaction(async (tx) => {
      const result = await fn(tx);
      await tx.idempotencyKey.create({
        data: { organizationId: orgId, scope, key: String(key), resultJson: JSON.stringify(result) },
      });
      return result;
    });
  } catch (e) {
    // 并发重复提交撞唯一键：回读首次结果
    if (e && e.code === 'P2002') {
      const row = await prisma.idempotencyKey.findFirst({ where: { organizationId: orgId, scope, key: String(key) } });
      if (row) return { ...JSON.parse(row.resultJson), idempotentReplay: true };
    }
    throw e;
  }
}

// ---------- 库存 ----------
// 药品/商品扣库存，service/package 不扣。允许负库存（小店先卖后补录不被拦），流水必记。
async function deductStock(tx, orgId, catalogItemId, qty, reason, refId, operatorName = '') {
  if (!catalogItemId) return;
  const item = await tx.catalogItem.findFirst({ where: { id: catalogItemId, organizationId: orgId } });
  if (!item) throw notFound('条目不存在');
  if (item.kind !== 'drug' && item.kind !== 'product') return;
  const balanceAfter = Math.round((item.stockQty - qty) * 1000) / 1000;
  await tx.catalogItem.update({ where: { id: item.id }, data: { stockQty: balanceAfter } });
  await tx.stockMovement.create({
    data: {
      organizationId: orgId, catalogItemId: item.id, deltaQty: -qty, reason,
      refId: refId || null, operatorName: String(operatorName || '').slice(0, 100), balanceAfter,
    },
  });
}

async function addStock(tx, orgId, catalogItemId, qty, reason, refId, note, operatorName = '') {
  const item = await tx.catalogItem.findFirst({ where: { id: catalogItemId, organizationId: orgId } });
  if (!item) throw notFound('条目不存在');
  const balanceAfter = Math.round((item.stockQty + qty) * 1000) / 1000;
  const updated = await tx.catalogItem.update({ where: { id: item.id }, data: { stockQty: balanceAfter } });
  await tx.stockMovement.create({
    data: {
      organizationId: orgId, catalogItemId: item.id, deltaQty: qty, reason,
      refId: refId || null, note: note || '',
      operatorName: String(operatorName || '').slice(0, 100), balanceAfter,
    },
  });
  return updated;
}

// ---------- 储值两桶 ----------
// 消费先扣本金、赠金沉底；余额不足整单拒绝（事务回滚）。
async function consumeStored(tx, orgId, customerId, amountCents, orderId) {
  if (!customerId) throw unprocessable('STORED_NEEDS_CUSTOMER', '储值支付需要先选择客户');
  const acct = await tx.storedValueAccount.findFirst({ where: { organizationId: orgId, customerId } });
  const principal = acct ? acct.principalCents : 0;
  const gift = acct ? acct.giftCents : 0;
  if (principal + gift < amountCents) {
    throw unprocessable('STORED_INSUFFICIENT', `储值余额不足：本金 ${(principal / 100).toFixed(2)} 元 + 赠金 ${(gift / 100).toFixed(2)} 元，需 ${(amountCents / 100).toFixed(2)} 元`);
  }
  const fromPrincipal = Math.min(principal, amountCents);
  const fromGift = amountCents - fromPrincipal;
  await tx.storedValueAccount.update({
    where: { id: acct.id },
    data: { principalCents: principal - fromPrincipal, giftCents: gift - fromGift },
  });
  await tx.storedValueTxn.create({
    data: { organizationId: orgId, customerId, type: 'consume', principalDelta: -fromPrincipal, giftDelta: -fromGift, orderId: orderId || null },
  });
  return { fromPrincipal, fromGift };
}


// ---------- 会员分类折扣 ----------
// 储值账户设三类折数（医疗/洗护/零售，如 8.5=8.5折，空或10=无折扣）。
// 收款时按明细类别自动打折：只要求客户有储值账户，不要求本次用储值支付。
const DISCOUNT_FIELDS = { medical: 'medicalDiscountRate', grooming: 'groomingDiscountRate', retail: 'retailDiscountRate' };
const DISCOUNT_LABEL = { medical: '医疗', grooming: '洗护', retail: '零售' };

// 解析入参折数：未传的字段不出现在结果里（不改）；null/空/10 → null（无折扣）；校验 0<折数≤10
function parseDiscountRates(body) {
  const out = {};
  if (!body) return out;
  for (const [cat, field] of Object.entries(DISCOUNT_FIELDS)) {
    if (!(field in body)) continue;
    const v = body[field];
    if (v == null || v === '') { out[field] = null; continue; }
    let n = Number(v);
    // 两种填法都认：9.5 和 95 都表示 9.5 折（10<值≤100 时除以 10 归一，100=无折扣）
    if (Number.isFinite(n) && n > 10 && n <= 100) n = n / 10;
    if (!Number.isFinite(n) || n <= 0 || n > 10) {
      throw bad(`${DISCOUNT_LABEL[cat]}折扣不合法：填 9.5 或 95 都表示 9.5 折，10/100 或留空为无折扣`);
    }
    const rate = Math.round(n * 100) / 100;
    out[field] = rate >= 10 ? null : rate;
  }
  return out;
}

function discountRatesOf(acct) {
  if (!acct) return null;
  return {
    medical: acct.medicalDiscountRate ?? null,
    grooming: acct.groomingDiscountRate ?? null,
    retail: acct.retailDiscountRate ?? null,
  };
}

// 给明细打会员折扣：返回新 items（带 category/discountRate/memberDiscountCents）与折扣合计。
// excludeIndexes 的行不打折（次卡抵扣行）；无储值账户/散客/该类无折扣 → 全 0。
async function applyMemberDiscount(tx, orgId, customerId, items, category, excludeIndexes = new Set()) {
  let rate = null;
  if (customerId && DISCOUNT_FIELDS[category]) {
    const acct = await tx.storedValueAccount.findFirst({ where: { organizationId: orgId, customerId } });
    if (acct) rate = acct[DISCOUNT_FIELDS[category]] ?? null;
  }
  let memberDiscountCents = 0;
  const out = items.map((it, idx) => {
    const base = { ...it, category, discountRate: null, memberDiscountCents: 0 };
    if (!rate || rate >= 10 || excludeIndexes.has(idx)) return base;
    const discounted = Math.round((it.amountCents * rate) / 10);
    base.discountRate = rate;
    base.memberDiscountCents = Math.max(0, it.amountCents - discounted);
    memberDiscountCents += base.memberDiscountCents;
    return base;
  });
  return { items: out, memberDiscountCents, rate };
}

function dueOf(order) {
  return order.totalCents - (order.memberDiscountCents || 0) - order.discountCents - (order.cardCoveredCents || 0);
}

// ---------- 订单与支付 ----------
function validatePayment(payment, { allowStored = true, allowZero = false } = {}) {
  if (!payment) return null;
  if (!PAYMENT_METHODS.includes(payment.method)) throw bad('支付方式不合法，请重新选择支付方式');
  if (payment.method === 'card') throw unprocessable('CARD_NOT_PAYMENT', '次卡不能直接当支付方式：洗护请在结账时勾选次卡核销，剩余金额再选其他方式收款');
  if (payment.method === 'stored' && !allowStored) throw bad('该业务不能用储值支付，请换一种支付方式');
  const amountCents = Number(payment.amountCents);
  if (!Number.isInteger(amountCents) || amountCents < 0) throw bad('支付金额不合法，请检查应收金额后重试');
  if (amountCents === 0) {
    if (allowZero) return null; // 优惠/次卡全额抵扣：无须支付记录，订单直接结清
    throw unprocessable('ZERO_PAYMENT', '应收为 0，无须收款；如金额不对请检查优惠和明细');
  }
  return { method: payment.method, amountCents };
}

const PAY_METHOD_LABEL = { wechat: '微信', alipay: '支付宝', cash: '现金', stored: '储值余额', card: '次卡核销', other: '其他' };
// 系统设置支付方式开关真正生效：关掉的方式后端拦截收款（次卡核销不是收款方式，不受开关管）
async function assertPaymentEnabled(orgId, payment) {
  if (!payment) return;
  const org = await prisma.organization.findUnique({ where: { id: orgId }, select: { paymentMethods: true } });
  const enabled = String(org?.paymentMethods || '').split(',').filter(Boolean);
  if (enabled.length && !enabled.includes(payment.method)) {
    throw unprocessable('PAYMENT_METHOD_DISABLED', `「${PAY_METHOD_LABEL[payment.method] || payment.method}」已在系统设置中关闭，请换一种支付方式收款`);
  }
}

function orderStatusOf(order) {
  if (['cancelled', 'refunded', 'held'].includes(order.status) && order.paidCents === 0) return order.status;
  const due = dueOf(order);
  if (order.refundedCents > 0 && order.refundedCents >= order.paidCents && order.paidCents > 0) return 'refunded';
  if (order.paidCents >= due) return 'paid';
  if (order.paidCents > 0) return 'partial';
  return order.status === 'held' ? 'held' : 'unpaid';
}

// 在事务内建单：items 快照 + 可选首笔支付（储值扣桶同事务）。返回订单（含 items/payments）
async function createOrder(tx, orgId, { source, customerId, petId, visitId, groomingId, items, discountCents = 0, memberDiscountCents = 0, cardCoveredCents = 0, payment, note, held = false, operatorName = '' }) {
  const totalCents = items.reduce((s, i) => s + i.amountCents, 0);
  // 整单手动优惠在会员折扣与次卡抵扣之后再减，应收不为负
  const discount = Math.min(Math.max(0, discountCents || 0), Math.max(0, totalCents - (memberDiscountCents || 0) - (cardCoveredCents || 0)));
  const order = await tx.order.create({
    data: {
      organizationId: orgId, source,
      status: held ? 'held' : 'unpaid',
      customerId: customerId || null, petId: petId || null,
      visitId: visitId || null, groomingId: groomingId || null,
      totalCents, memberDiscountCents: memberDiscountCents || 0, discountCents: discount, cardCoveredCents: cardCoveredCents || 0,
      note: note || '',
    },
  });
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    await tx.orderItem.create({
      data: {
        organizationId: orgId, orderId: order.id, catalogItemId: it.catalogItemId || null,
        name: it.name, unit: it.unit || '', priceCents: it.priceCents, qty: it.qty,
        amountCents: it.amountCents, category: it.category || '', discountRate: it.discountRate ?? null,
        memberDiscountCents: it.memberDiscountCents || 0, sortOrder: i,
      },
    });
  }
  let current = order;
  if (payment) current = await applyPayment(tx, orgId, order, payment, operatorName);
  else {
    const status = orderStatusOf(current);
    if (status !== current.status) current = await tx.order.update({ where: { id: order.id }, data: { status, paidAt: status === 'paid' ? new Date() : null } });
  }
  return getOrder(tx, orgId, current.id);
}

async function applyPayment(tx, orgId, order, payment, operatorName = '') {
  const due = dueOf(order) - order.paidCents;
  if (due <= 0) throw unprocessable('ORDER_SETTLED', '订单已结清，不能重复收款');
  if (payment.amountCents > due) throw unprocessable('OVERPAY', `收款金额超过应收 ${(due / 100).toFixed(2)} 元`);
  if (payment.method === 'stored') await consumeStored(tx, orgId, order.customerId, payment.amountCents, order.id);
  await tx.payment.create({
    data: { organizationId: orgId, orderId: order.id, method: payment.method, amountCents: payment.amountCents, kind: 'pay', operatorName: operatorName || '' },
  });
  const paidCents = order.paidCents + payment.amountCents;
  const next = { ...order, paidCents };
  const status = orderStatusOf(next);
  return tx.order.update({
    where: { id: order.id },
    data: { paidCents, status, paidAt: status === 'paid' ? new Date() : order.paidAt },
  });
}

async function getOrder(db, orgId, orderId) {
  const order = await db.order.findFirst({ where: { id: orderId, organizationId: orgId } });
  if (!order) throw notFound('订单不存在');
  const [items, payments] = await Promise.all([
    db.orderItem.findMany({ where: { organizationId: orgId, orderId }, orderBy: { sortOrder: 'asc' } }),
    db.payment.findMany({ where: { organizationId: orgId, orderId }, orderBy: { createdAt: 'asc' } }),
  ]);
  return { ...order, items, payments, dueCents: Math.max(0, dueOf(order) - order.paidCents) };
}

// 明细入参归一：[{catalogItemId?, name?, unit?, priceCents?, qty, doseText?}]，有 catalogItemId 时以目录为准补齐
async function normalizeItems(tx, orgId, rawItems, { requireUse } = {}) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) throw bad('明细不能为空');
  const out = [];
  for (const raw of rawItems) {
    const qty = Number(raw.qty == null ? 1 : raw.qty);
    if (!Number.isFinite(qty) || qty <= 0) throw bad('数量必须大于 0');
    let item = null;
    if (raw.catalogItemId) {
      item = await tx.catalogItem.findFirst({ where: { id: raw.catalogItemId, organizationId: orgId } });
      if (!item) throw notFound('条目不存在');
      if (requireUse) {
        const ok = requireUse === 'medical' ? item.useMedical : requireUse === 'grooming' ? item.useGrooming : item.useRetail;
        if (!ok) {
          const { usesLabel, USE_LABEL } = require('./util');
          throw unprocessable('WRONG_USE', `「${item.name}」用途为${usesLabel(item)}，不能用于${USE_LABEL[requireUse]}`, { item: publicCatalog(item) });
        }
      }
    }
    const name = raw.name || (item && item.name);
    if (!name) throw bad('明细缺少名称');
    checkLen(name, '明细名称', LIMITS.itemName);
    checkLen(raw.unit || (item ? item.unit : ''), '单位', LIMITS.unit);
    const priceCents = raw.priceCents == null ? (item ? item.priceCents : 0) : Number(raw.priceCents);
    if (!Number.isInteger(priceCents) || priceCents < 0) throw bad('单价必须是非负整数（分）');
    out.push({
      catalogItemId: item ? item.id : null,
      kind: item ? item.kind : 'service',
      name,
      unit: raw.unit || (item ? item.unit : ''),
      priceCents,
      qty,
      amountCents: Math.round(priceCents * qty),
      doseText: raw.doseText || '',
    });
  }
  return out;
}

function publicUser(u) {
  return { id: u.id, username: u.username, displayName: u.displayName, role: u.role, enabled: u.enabled, organizationId: u.organizationId, createdAt: u.createdAt };
}

function publicOrg(o) {
  return {
    id: o.id, name: o.name, phone: o.phone, address: o.address,
    receiptHeader: o.receiptHeader, prescriptionHeader: o.prescriptionHeader, printFooter: o.printFooter,
    paymentMethods: o.paymentMethods.split(',').filter(Boolean),
    printReceipt: o.printReceipt !== false, printPrescription: o.printPrescription !== false,
    subscription: {
      plan: o.subscriptionPlan,
      startsAt: o.subscriptionStartsAt || o.createdAt,
      expiresAt: o.subscriptionExpiresAt,
      status: orgAccessStatus(o),
    },
  };
}

function publicCatalog(item) {
  const { usesOf } = require('./util');
  return { ...item, uses: usesOf(item) };
}

module.exports = {
  prisma, requireAuth, requireSettings, audit, runIdempotent, orgAccessStatus, assertOrgUsable,
  deductStock, addStock, consumeStored, validatePayment, assertPaymentEnabled, PAY_METHOD_LABEL, orderStatusOf,
  parseDiscountRates, discountRatesOf, applyMemberDiscount, dueOf, DISCOUNT_FIELDS, DISCOUNT_LABEL,
  createOrder, applyPayment, getOrder, normalizeItems,
  publicUser, publicOrg, publicCatalog,
};
