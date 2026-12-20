// Canode Lite v3 后端自动化测试（SQLite 测试库，npm test 自动建库）
// 覆盖：核心链路、储值两桶/退卡、次卡核销、零售扫码拦截、进货、跨组织隔离、
//       设置密码门锁定、幂等、账号上限、导入行级错误、预置幂等、日结、退款回库。
process.env.DATABASE_URL = 'file:../test/test.db';
process.env.JWT_SECRET = 'test-secret';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { prisma } = require('../src/db');
const { hashPassword } = require('../src/auth');
const { applyPresets } = require('../src/presets');

let server;
let base;
let orgA; let orgB;
let adminToken; let staffToken; let staff2Token; let orgBToken;
let catalog = {};

async function req(method, path, { token, settingsToken, body, headers: extraHeaders } = {}) {
  const headers = { 'Content-Type': 'application/json', ...(extraHeaders || {}) };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (settingsToken) headers['X-Settings-Token'] = settingsToken;
  const res = await fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function login(username, password) {
  const r = await req('POST', '/api/auth/login', { body: { username, password } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data.token;
}

before(async () => {
  orgA = await prisma.organization.create({ data: { slug: 'test-a', name: '测试诊所A' } });
  orgB = await prisma.organization.create({ data: { slug: 'test-b', name: '测试诊所B' } });
  const mk = (orgId, username, role, pw) => prisma.user.create({
    data: { organizationId: orgId, username, displayName: username, role, passwordHash: hashPassword(pw) },
  });
  await mk(orgA.id, 'admin', 'admin', 'admin-pw');
  await mk(orgA.id, '13911111111', 'staff', 'staff-pw');
  await mk(orgA.id, '13922222222', 'staff', 'staff2-pw');
  await mk(orgB.id, 'admin', 'admin', 'b-admin-pw');
  await applyPresets(prisma, orgA.id);
  const items = await prisma.catalogItem.findMany({ where: { organizationId: orgA.id } });
  for (const i of items) catalog[i.presetKey] = i;

  server = createApp().listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
  adminToken = await login('admin', 'admin-pw');
  staffToken = await login('13911111111', 'staff-pw');
  staff2Token = await login('13922222222', 'staff2-pw');
  orgBToken = await login('admin', 'b-admin-pw');
});

after(async () => {
  server.close();
  await prisma.$disconnect();
});

test('登录：错密码 401，正确返回 token/user/organization', async () => {
  const badLogin = await req('POST', '/api/auth/login', { body: { username: 'admin', password: 'wrong' } });
  assert.equal(badLogin.status, 401);
  const me = await req('GET', '/api/me', { token: adminToken });
  assert.equal(me.data.user.role, 'admin');
  assert.equal(me.data.organization.name, '测试诊所A');
  const noAuth = await req('GET', '/api/me');
  assert.equal(noAuth.status, 401);
});

test('单账号单设备：后登踢先登，admin/员工同规则，不同账号互不影响', async () => {
  // admin 在第二台设备登录，旧 token 立即失效并给明确提示
  const adminToken2 = await login('admin', 'admin-pw');
  const kickedAdmin = await req('GET', '/api/me', { token: adminToken });
  assert.equal(kickedAdmin.status, 401);
  assert.equal(kickedAdmin.data.error?.code, 'SESSION_KICKED');
  assert.match(kickedAdmin.data.error?.message || '', /账号已在其他设备登录/);
  const meNew = await req('GET', '/api/me', { token: adminToken2 });
  assert.equal(meNew.status, 200);
  adminToken = adminToken2; // 后续用例用新会话

  // 员工同规则；另一员工账号不受影响
  const staffToken2 = await login('13911111111', 'staff-pw');
  const kickedStaff = await req('GET', '/api/me', { token: staffToken });
  assert.equal(kickedStaff.status, 401);
  assert.equal(kickedStaff.data.error?.code, 'SESSION_KICKED');
  const meStaff2 = await req('GET', '/api/me', { token: staff2Token });
  assert.equal(meStaff2.status, 200);
  const meOrgB = await req('GET', '/api/me', { token: orgBToken });
  assert.equal(meOrgB.status, 200);
  staffToken = staffToken2;
});

test('核心链路：建档→挂号→接诊开单→收款即完成扣库存（无发药步骤），幂等不重复', async () => {
  const created = await req('POST', '/api/customers', {
    token: staffToken,
    body: { name: '客户甲', phone: '13700000001', pet: { name: '大黄', species: 'dog', breed: '田园犬', weightKg: 10 } },
  });
  assert.equal(created.status, 201);
  const petId = created.data.pet.id;

  const visitRes = await req('POST', '/api/visits', { token: staffToken, body: { petId } });
  assert.equal(visitRes.data.visit.status, 'waiting');
  const visitId = visitRes.data.visit.id;

  const amoxBefore = (await prisma.catalogItem.findUnique({ where: { id: catalog.amoxicillin.id } })).stockQty;
  const patched = await req('PATCH', `/api/visits/${visitId}`, {
    token: staffToken,
    body: {
      chiefComplaint: '拉肚子', diagnosis: '肠炎', advice: '清淡饮食', weightKg: 10,
      items: [
        { catalogItemId: catalog.exam.id, qty: 1 },
        { catalogItemId: catalog.amoxicillin.id, qty: 10, doseText: '每日2次每次1片' },
      ],
    },
  });
  assert.equal(patched.data.visit.status, 'in_progress');
  assert.equal(patched.data.visit.items.length, 2);

  const total = catalog.exam.priceCents + catalog.amoxicillin.priceCents * 10;
  const checkout = await req('POST', `/api/visits/${visitId}/checkout`, {
    token: staffToken,
    body: { payment: { method: 'wechat', amountCents: total }, idempotencyKey: 'visit-ck-1' },
  });
  assert.equal(checkout.data.order.status, 'paid');
  assert.equal(checkout.data.visit.status, 'done'); // 收款结清即完成，无待发药状态
  const amoxAtCheckout = (await prisma.catalogItem.findUnique({ where: { id: catalog.amoxicillin.id } })).stockQty;
  assert.equal(amoxAtCheckout, amoxBefore - 10); // 收款同事务已扣库存

  const replay = await req('POST', `/api/visits/${visitId}/checkout`, {
    token: staffToken,
    body: { payment: { method: 'wechat', amountCents: total }, idempotencyKey: 'visit-ck-1' },
  });
  assert.equal(replay.data.idempotentReplay, true);
  assert.equal(replay.data.order.id, checkout.data.order.id);

  const dispense = await req('POST', `/api/visits/${visitId}/dispense`, {
    token: staffToken, body: { idempotencyKey: 'dispense-1' },
  });
  assert.equal(dispense.data.visit.status, 'done');
  const amoxAfter = (await prisma.catalogItem.findUnique({ where: { id: catalog.amoxicillin.id } })).stockQty;
  assert.equal(amoxAfter, amoxBefore - 10);

  const dispenseReplay = await req('POST', `/api/visits/${visitId}/dispense`, {
    token: staffToken, body: { idempotencyKey: 'dispense-1' },
  });
  assert.equal(dispenseReplay.data.idempotentReplay, true);
  const amoxFinal = (await prisma.catalogItem.findUnique({ where: { id: catalog.amoxicillin.id } })).stockQty;
  assert.equal(amoxFinal, amoxAfter); // 不重复扣库存
});

test('挂单→部分支付不扣库存→补齐即完成扣库存（先挂着不丢单）', async () => {
  const created = await req('POST', '/api/customers', {
    token: staffToken, body: { name: '客户乙', phone: '13700000002', pet: { name: '小黑', species: 'cat' } },
  });
  const visit = (await req('POST', '/api/visits', { token: staffToken, body: { petId: created.data.pet.id } })).data.visit;
  await req('PATCH', `/api/visits/${visit.id}`, {
    token: staffToken, body: { items: [{ catalogItemId: catalog['eye-drops'].id, qty: 1 }] },
  });
  const eyeBefore = (await prisma.catalogItem.findUnique({ where: { id: catalog['eye-drops'].id } })).stockQty;
  const hold = await req('POST', `/api/visits/${visit.id}/hold`, { token: staffToken, body: {} });
  assert.equal(hold.data.order.status, 'held');
  assert.equal(hold.data.visit.status, 'unpaid');
  const orderId = hold.data.order.id;
  const price = catalog['eye-drops'].priceCents;
  const part = await req('POST', `/api/orders/${orderId}/pay`, {
    token: staffToken, body: { payment: { method: 'cash', amountCents: 1000 }, idempotencyKey: 'pay-part-1' },
  });
  assert.equal(part.data.order.status, 'partial');
  const eyePartial = (await prisma.catalogItem.findUnique({ where: { id: catalog['eye-drops'].id } })).stockQty;
  assert.equal(eyePartial, eyeBefore); // 未结清不扣库存
  const rest = await req('POST', `/api/orders/${orderId}/pay`, {
    token: staffToken, body: { payment: { method: 'cash', amountCents: price - 1000 }, idempotencyKey: 'pay-rest-1' },
  });
  assert.equal(rest.data.order.status, 'paid');
  const visitAfter = await req('GET', `/api/visits/${visit.id}`, { token: staffToken });
  assert.equal(visitAfter.data.visit.status, 'done'); // 补齐结清即完成
  const eyeAfter = (await prisma.catalogItem.findUnique({ where: { id: catalog['eye-drops'].id } })).stockQty;
  assert.equal(eyeAfter, eyeBefore - 1); // 只在结清时扣一次
});

test('储值两桶：消费先扣本金、赠金沉底；退卡只退本金；余额不足整单拒绝', async () => {
  const created = await req('POST', '/api/customers', {
    token: staffToken, body: { name: '客户丙', phone: '13700000003', pet: { name: '球球', species: 'dog' } },
  });
  const customerId = created.data.customer.id;
  const recharge = await req('POST', '/api/member/recharge', {
    token: staffToken,
    body: { customerId, amountCents: 10000, giftCents: 2000, payment: { method: 'wechat', amountCents: 10000 }, idempotencyKey: 'recharge-1' },
  });
  assert.equal(recharge.data.order.source, 'member');
  assert.equal(recharge.data.order.status, 'paid');
  assert.equal(recharge.data.storedValue.principalCents, 10000);
  assert.equal(recharge.data.storedValue.giftCents, 2000);

  // 零售用储值付 3000：全扣本金
  const retail = await req('POST', '/api/retail/checkout', {
    token: staffToken,
    body: {
      customerId, items: [{ catalogItemId: catalog.snack.id, qty: 1, priceCents: 3000 }],
      payment: { method: 'stored', amountCents: 3000 }, idempotencyKey: 'retail-stored-1',
    },
  });
  assert.equal(retail.data.order.status, 'paid');
  let detail = await req('GET', `/api/customers/${customerId}`, { token: staffToken });
  assert.equal(detail.data.storedValue.principalCents, 7000);
  assert.equal(detail.data.storedValue.giftCents, 2000); // 赠金未动

  // 再付 8000：本金 7000 扣完 + 赠金 1000
  await req('POST', '/api/retail/checkout', {
    token: staffToken,
    body: {
      customerId, items: [{ catalogItemId: catalog.snack.id, qty: 1, priceCents: 8000 }],
      payment: { method: 'stored', amountCents: 8000 }, idempotencyKey: 'retail-stored-2',
    },
  });
  detail = await req('GET', `/api/customers/${customerId}`, { token: staffToken });
  assert.equal(detail.data.storedValue.principalCents, 0);
  assert.equal(detail.data.storedValue.giftCents, 1000);

  // 余额不足：422 且不建单、不扣库存
  const snackBefore = (await prisma.catalogItem.findUnique({ where: { id: catalog.snack.id } })).stockQty;
  const fail = await req('POST', '/api/retail/checkout', {
    token: staffToken,
    body: {
      customerId, items: [{ catalogItemId: catalog.snack.id, qty: 1, priceCents: 5000 }],
      payment: { method: 'stored', amountCents: 5000 }, idempotencyKey: 'retail-stored-3',
    },
  });
  assert.equal(fail.status, 422);
  assert.equal(fail.data.error.code, 'STORED_INSUFFICIENT');
  const snackAfter = (await prisma.catalogItem.findUnique({ where: { id: catalog.snack.id } })).stockQty;
  assert.equal(snackAfter, snackBefore);

  // 退卡：本金已 0，只清赠金不退钱
  const refund = await req('POST', '/api/member/refund-card', {
    token: staffToken, body: { customerId, method: 'cash', idempotencyKey: 'refund-card-1' },
  });
  assert.equal(refund.data.refundCents, 0);
  assert.equal(refund.data.giftClearedCents, 1000);
  detail = await req('GET', `/api/customers/${customerId}`, { token: staffToken });
  assert.equal(detail.data.storedValue.principalCents, 0);
  assert.equal(detail.data.storedValue.giftCents, 0);

  // 有本金时退卡退本金
  await req('POST', '/api/member/recharge', {
    token: staffToken,
    body: { customerId, amountCents: 5000, giftCents: 500, payment: { method: 'cash', amountCents: 5000 }, idempotencyKey: 'recharge-2' },
  });
  const refund2 = await req('POST', '/api/member/refund-card', {
    token: staffToken, body: { customerId, method: 'cash', idempotencyKey: 'refund-card-2' },
  });
  assert.equal(refund2.data.refundCents, 5000);
  assert.equal(refund2.data.giftClearedCents, 500);
});

test('次卡：售卡进 member 订单，洗护核销抵扣扣次，幂等不重复扣', async () => {
  const created = await req('POST', '/api/customers', {
    token: staffToken, body: { name: '客户丁', phone: '13700000004', pet: { name: '雪球', species: 'dog' } },
  });
  const customerId = created.data.customer.id;
  const petId = created.data.pet.id;
  const buy = await req('POST', '/api/member/cards', {
    token: staffToken,
    body: {
      customerId, packageItemId: catalog['bath-card-5'].id,
      payment: { method: 'alipay', amountCents: catalog['bath-card-5'].priceCents }, idempotencyKey: 'card-buy-1',
    },
  });
  assert.equal(buy.data.order.source, 'member');
  assert.equal(buy.data.card.remainingTimes, 5);

  const grooming = (await req('POST', '/api/grooming', {
    token: staffToken, body: { petId, items: [{ catalogItemId: catalog['bath-small'].id, qty: 1 }] },
  })).data.grooming;
  const checkout = await req('POST', `/api/grooming/${grooming.id}/checkout`, {
    token: staffToken,
    body: { cardRedemptions: [{ cardAccountId: buy.data.card.id, itemId: grooming.items[0].id }], idempotencyKey: 'groom-ck-1' },
  });
  assert.equal(checkout.data.order.status, 'paid');
  assert.equal(checkout.data.order.cardCoveredCents, catalog['bath-small'].priceCents);
  assert.equal(checkout.data.order.dueCents, 0);

  const replay = await req('POST', `/api/grooming/${grooming.id}/checkout`, {
    token: staffToken,
    body: { cardRedemptions: [{ cardAccountId: buy.data.card.id, itemId: grooming.items[0].id }], idempotencyKey: 'groom-ck-1' },
  });
  assert.equal(replay.data.idempotentReplay, true);
  const detail = await req('GET', `/api/customers/${customerId}`, { token: staffToken });
  assert.equal(detail.data.cards[0].remainingTimes, 4); // 只扣 1 次
});

test('零售扫码拦截：非零售用途条码 422 明确提示，零售结账同样拦截', async () => {
  const medOnly = await req('POST', '/api/catalog', {
    token: staffToken,
    body: { name: '处方药X', kind: 'drug', unit: '盒', priceCents: 9900, stockQty: 5, barcode: '6909999999999', uses: ['medical'] },
  });
  assert.equal(medOnly.status, 201);
  const scan = await req('GET', '/api/catalog/barcode/6909999999999?use=retail', { token: staffToken });
  assert.equal(scan.status, 422);
  assert.equal(scan.data.error.code, 'WRONG_USE');
  assert.match(scan.data.error.message, /医疗/);
  assert.match(scan.data.error.message, /零售/);

  const checkout = await req('POST', '/api/retail/checkout', {
    token: staffToken,
    body: { items: [{ barcode: '6909999999999', qty: 1 }], payment: { method: 'cash', amountCents: 9900 } },
  });
  assert.equal(checkout.status, 422);

  // 多用途条目（驱虫滴剂 medical+retail）零售可扫可卖
  const okScan = await req('GET', `/api/catalog/barcode/${catalog['deworm-drop'].barcode}?use=retail`, { token: staffToken });
  assert.equal(okScan.status, 200);
  const notFoundScan = await req('GET', '/api/catalog/barcode/0000000000000?use=retail', { token: staffToken });
  assert.equal(notFoundScan.status, 404);
});

test('进货：多行行内建品整单过账加库存，幂等不重复入库', async () => {
  const snackBefore = (await prisma.catalogItem.findUnique({ where: { id: catalog.snack.id } })).stockQty;
  const purchase = await req('POST', '/api/purchases', {
    token: staffToken,
    body: {
      supplier: '演示供应商',
      items: [
        { catalogItemId: catalog.snack.id, qty: 20, costCents: 1200 },
        { newItem: { name: '新品冻干', kind: 'product', unit: '袋', priceCents: 3600, barcode: '6908888888888', uses: ['retail'] }, qty: 10, costCents: 1800, expiryDate: '2027-06-01' },
      ],
      idempotencyKey: 'purchase-1',
    },
  });
  assert.equal(purchase.status, 201);
  assert.equal(purchase.data.purchase.totalCostCents, 20 * 1200 + 10 * 1800);
  const snackAfter = (await prisma.catalogItem.findUnique({ where: { id: catalog.snack.id } })).stockQty;
  assert.equal(snackAfter, snackBefore + 20);
  const newItem = await prisma.catalogItem.findFirst({ where: { organizationId: orgA.id, barcode: '6908888888888' } });
  assert.equal(newItem.stockQty, 10);

  const replay = await req('POST', '/api/purchases', {
    token: staffToken,
    body: { items: [{ catalogItemId: catalog.snack.id, qty: 20, costCents: 1200 }], idempotencyKey: 'purchase-1' },
  });
  assert.equal(replay.data.idempotentReplay, true);
  const snackFinal = (await prisma.catalogItem.findUnique({ where: { id: catalog.snack.id } })).stockQty;
  assert.equal(snackFinal, snackAfter);

  const adjust = await req('POST', '/api/stock/adjust', {
    token: staffToken, body: { catalogItemId: catalog.snack.id, newQty: 99, reason: '盘点' },
  });
  assert.equal(adjust.data.item.stockQty, 99);
});

test('跨组织隔离：B 看不到 A 的客户/订单/目录，列表为空', async () => {
  const customersA = await req('GET', '/api/customers', { token: adminToken });
  assert.ok(customersA.data.customers.length > 0);
  const target = customersA.data.customers[0];
  const cross = await req('GET', `/api/customers/${target.id}`, { token: orgBToken });
  assert.equal(cross.status, 404);
  const listB = await req('GET', '/api/customers', { token: orgBToken });
  assert.equal(listB.data.customers.length, 0);
  const ordersB = await req('GET', '/api/orders', { token: orgBToken });
  assert.equal(ordersB.data.orders.length, 0);
  const catalogB = await req('GET', '/api/catalog', { token: orgBToken });
  assert.equal(catalogB.data.items.length, 0);
  const scanB = await req('GET', `/api/catalog/barcode/${catalog['dog-food'].barcode}?use=retail`, { token: orgBToken });
  assert.equal(scanB.status, 404);
  const searchB = await req('GET', '/api/search?q=客户', { token: orgBToken });
  assert.equal(searchB.data.results.length, 0);
});

test('设置密码门：staff 无 token 403，连错 5 次锁 15 分钟，正确解锁后可改且审计标操作人', async () => {
  const denied = await req('GET', '/api/settings', { token: staffToken });
  assert.equal(denied.status, 403);

  for (let i = 0; i < 4; i++) {
    const r = await req('POST', '/api/settings/unlock', { token: staffToken, body: { password: 'wrong' } });
    assert.equal(r.status, 401);
  }
  const fifth = await req('POST', '/api/settings/unlock', { token: staffToken, body: { password: 'wrong' } });
  assert.equal(fifth.status, 423);
  const lockedEvenCorrect = await req('POST', '/api/settings/unlock', { token: staffToken, body: { password: 'admin-pw' } });
  assert.equal(lockedEvenCorrect.status, 423);

  // 另一员工输对 admin 密码解锁
  const unlock = await req('POST', '/api/settings/unlock', { token: staff2Token, body: { password: 'admin-pw' } });
  assert.equal(unlock.status, 200);
  assert.ok(unlock.data.settingsToken);
  const settings = await req('GET', '/api/settings', { token: staff2Token, settingsToken: unlock.data.settingsToken });
  assert.equal(settings.status, 200);
  assert.ok(settings.data.settings.subscription);
  const patch = await req('PATCH', '/api/settings', {
    token: staff2Token, settingsToken: unlock.data.settingsToken, body: { phone: '022-12345678' },
  });
  assert.equal(patch.data.settings.phone, '022-12345678');

  const auditRes = await req('GET', '/api/settings/audit', { token: adminToken });
  const unlockLog = auditRes.data.logs.find((l) => l.action === 'settings.unlock');
  assert.ok(unlockLog);
  assert.equal(unlockLog.actorName, '13922222222'); // 实际操作人是员工本人
});

test('账号上限 3：建第 4 个被拒', async () => {
  const r = await req('POST', '/api/settings/users', {
    token: adminToken, body: { username: '13933333333', password: 'staff3-pw' },
  });
  assert.equal(r.status, 422);
  assert.equal(r.data.error.code, 'USER_LIMIT');
  const users = await req('GET', '/api/settings/users', { token: adminToken });
  assert.equal(users.data.users.length, 3);
});

test('导入行级错误不整表拒绝；预置幂等', async () => {
  const imp = await req('POST', '/api/import/customers', {
    token: staffToken,
    body: {
      rows: [
        { name: '导入甲', phone: '13600000001', petName: '导入宠', species: 'cat', breed: '狸花' },
        { phone: '13600000002' },
        { name: '重复电话', phone: '13700000001' },
      ],
    },
  });
  assert.equal(imp.data.created, 1);
  assert.equal(imp.data.skipped, 1);
  assert.equal(imp.data.errors.length, 1);
  assert.equal(imp.data.errors[0].row, 2);

  const impCat = await req('POST', '/api/import/catalog', {
    token: staffToken,
    body: { rows: [{ name: '导入商品', unit: '个', priceYuan: 12.5, use: 'retail', barcode: '6907777777777', stockQty: 3 }, { priceYuan: 1 }] },
  });
  assert.equal(impCat.data.created, 1);
  assert.equal(impCat.data.errors.length, 1);
  const imported = await prisma.catalogItem.findFirst({ where: { organizationId: orgA.id, barcode: '6907777777777' } });
  assert.equal(imported.priceCents, 1250);

  const presets = await req('POST', '/api/catalog/presets', { token: staffToken, body: {} });
  assert.equal(presets.data.created, 0);
  assert.ok(presets.data.skipped > 0);
});

test('导入中文映射：物种「其他」不建档成犬；用途「医疗,商品」多用途全保留；数字手机号/条码不丢位', async () => {
  const imp = await req('POST', '/api/import/customers', {
    token: staffToken,
    body: {
      rows: [
        { name: '复验兔主', phone: 13812345678, petName: '垂耳兔', species: '其他', breed: '垂耳兔' },
        { name: '复验猫主', phone: '13812345679', petName: '复验猫', species: '猫', breed: '英短' },
      ],
    },
  });
  assert.equal(imp.data.created, 2, JSON.stringify(imp.data));
  const rabbitOwner = await prisma.customer.findFirst({ where: { organizationId: orgA.id, phone: '13812345678' } });
  assert.ok(rabbitOwner, '数字手机号应完整落库为 11 位字符串');
  const rabbit = await prisma.pet.findFirst({ where: { organizationId: orgA.id, customerId: rabbitOwner.id } });
  assert.equal(rabbit.species, 'other');

  const impCat = await req('POST', '/api/import/catalog', {
    token: staffToken,
    body: {
      rows: [
        { name: '复验驱虫滴剂', unit: '支', priceYuan: 68, use: '医疗,商品', barcode: 690123456789, stockQty: 10 },
        { name: '复验香波', unit: '瓶', priceYuan: 45, use: '洗护、商品', barcode: '690123456790', stockQty: 5 },
        { name: '复验猫粮', unit: '袋', priceYuan: 118, use: '商品', barcode: '690123456791', stockQty: 8 },
      ],
    },
  });
  assert.equal(impCat.data.created, 3, JSON.stringify(impCat.data));
  const drop = await prisma.catalogItem.findFirst({ where: { organizationId: orgA.id, barcode: '690123456789' } });
  assert.ok(drop, '数字条码应完整落库为 12 位字符串');
  assert.equal(drop.useMedical, true);
  assert.equal(drop.useRetail, true, '「医疗,商品」的商品用途不能丢');
  assert.equal(drop.useGrooming, false);
  const shampoo = await prisma.catalogItem.findFirst({ where: { organizationId: orgA.id, barcode: '690123456790' } });
  assert.equal(shampoo.useGrooming, true);
  assert.equal(shampoo.useRetail, true, '顿号分隔的多用途也要全保留');
  // 零售目录能搜到多用途条目
  const retail = await req('GET', '/api/catalog?use=retail', { token: staffToken });
  assert.equal(retail.status, 200, JSON.stringify(retail.data));
  const names = (retail.data.items || retail.data.catalog || []).map((i) => i.name);
  assert.ok(names.includes('复验驱虫滴剂'), `零售目录应含复验驱虫滴剂，实际：${names.join('、')}`);
});

test('日结：按方式分列、储值新办、退款与待收；退款回库', async () => {
  // 一笔零售后退款回库
  const litterBefore = (await prisma.catalogItem.findUnique({ where: { id: catalog['cat-litter'].id } })).stockQty;
  const retail = await req('POST', '/api/retail/checkout', {
    token: staffToken,
    body: {
      items: [{ catalogItemId: catalog['cat-litter'].id, qty: 1 }],
      payment: { method: 'wechat', amountCents: catalog['cat-litter'].priceCents }, idempotencyKey: 'retail-refund-1',
    },
  });
  const refundable = await req('GET', `/api/orders/${retail.data.order.id}/refundable`, { token: staffToken });
  const refund = await req('POST', `/api/orders/${retail.data.order.id}/refund`, {
    token: staffToken,
    body: {
      items: [{ orderItemId: refundable.data.items[0].orderItemId, qty: 1, restock: true }],
      method: 'wechat', reason: '买错了', idempotencyKey: 'refund-litter-1',
    },
  });
  assert.equal(refund.data.order.status, 'refunded');
  const litterAfter = (await prisma.catalogItem.findUnique({ where: { id: catalog['cat-litter'].id } })).stockQty;
  assert.equal(litterAfter, litterBefore);

  const daily = await req('GET', '/api/cashier/daily', { token: staffToken });
  assert.equal(daily.status, 200);
  assert.ok(daily.data.byMethod.wechat > 0);
  assert.ok(daily.data.member.rechargeCount >= 2);
  assert.ok(daily.data.member.cardCount >= 1);
  assert.ok(daily.data.refundCents >= catalog['cat-litter'].priceCents);
  assert.equal(daily.data.netCents, daily.data.incomeCents - daily.data.refundCents);
  assert.ok(Array.isArray(daily.data.unpaid));

  const dash = await req('GET', '/api/dashboard', { token: staffToken });
  assert.ok('waitingVisits' in dash.data.counts);
  assert.equal(dash.data.onboarding.done, true);
});

test('零售收款回归：散客+优惠3元+其他支付（幂等结果超191字符，MySQL 须 TEXT 列）', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const schema = fs.readFileSync(path.join(__dirname, '..', 'prisma', 'schema.prisma'), 'utf8');
  assert.match(schema, /resultJson\s+String\s+@db\.Text/, 'resultJson 必须是 TEXT，否则 MySQL VARCHAR(191) 超长');
  const before = {};
  for (const k of ['deworm-drop', 'eye-drops']) {
    before[k] = (await prisma.catalogItem.findUnique({ where: { id: catalog[k].id } })).stockQty;
  }
  const body = {
    items: [{ catalogItemId: catalog['deworm-drop'].id, qty: 1 }, { catalogItemId: catalog['eye-drops'].id, qty: 1 }],
    discountCents: 300,
    payment: { method: 'other', amountCents: 10000 },
    idempotencyKey: 'retail-other-discount-1',
  };
  const r = await req('POST', '/api/retail/checkout', { token: staffToken, body });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.order.totalCents, 10300);
  assert.equal(r.data.order.discountCents, 300);
  assert.equal(r.data.order.paidCents, 10000);
  assert.equal(r.data.order.status, 'paid');
  assert.ok(JSON.stringify(r.data).length > 191, '结果 JSON 应超过旧 VARCHAR(191) 上限');
  const replay = await req('POST', '/api/retail/checkout', { token: staffToken, body });
  assert.equal(replay.data.idempotentReplay, true);
  for (const k of ['deworm-drop', 'eye-drops']) {
    const after = (await prisma.catalogItem.findUnique({ where: { id: catalog[k].id } })).stockQty;
    assert.equal(after, before[k] - 1, `${k} 只扣一次库存`);
  }
});

test('支付方式矩阵：微信/支付宝/现金/储值/其他在零售·接诊·洗护都通，优惠与零应收', async () => {
  const created = await req('POST', '/api/customers', {
    token: staffToken,
    body: { name: '支付矩阵客户', phone: '13700000009', pet: { name: '矩阵宠', species: 'dog' } },
  });
  const customerId = created.data.customer.id;
  const petId = created.data.pet.id;
  await req('POST', '/api/member/recharge', {
    token: staffToken,
    body: { customerId, amountCents: 100000, giftCents: 0, payment: { method: 'cash', amountCents: 100000 }, idempotencyKey: 'matrix-recharge' },
  });
  const methods = ['wechat', 'alipay', 'cash', 'stored', 'other'];
  for (const [i, method] of methods.entries()) {
    // 零售（优惠 100 分）
    const retail = await req('POST', '/api/retail/checkout', {
      token: staffToken,
      body: { customerId, items: [{ catalogItemId: catalog.snack.id, qty: 1 }], discountCents: 100, payment: { method, amountCents: 2400 }, idempotencyKey: `matrix-retail-${method}` },
    });
    assert.equal(retail.data.order?.status, 'paid', `零售 ${method}: ${JSON.stringify(retail.data)}`);
    // 接诊
    const visit = (await req('POST', '/api/visits', { token: staffToken, body: { petId } })).data.visit;
    await req('PATCH', `/api/visits/${visit.id}`, { token: staffToken, body: { items: [{ catalogItemId: catalog.exam.id, qty: 1 }] } });
    const vc = await req('POST', `/api/visits/${visit.id}/checkout`, {
      token: staffToken,
      body: { discountCents: 500, payment: { method, amountCents: 4500 }, idempotencyKey: `matrix-visit-${method}` },
    });
    assert.equal(vc.data.order?.status, 'paid', `接诊 ${method}: ${JSON.stringify(vc.data)}`);
    // 洗护
    const g = (await req('POST', '/api/grooming', { token: staffToken, body: { petId, items: [{ catalogItemId: catalog.nail.id, qty: 1 }] } })).data.grooming;
    const gc = await req('POST', `/api/grooming/${g.id}/checkout`, {
      token: staffToken,
      body: { discountCents: 200, payment: { method, amountCents: 1800 }, idempotencyKey: `matrix-groom-${method}` },
    });
    assert.equal(gc.data.order?.status, 'paid', `洗护 ${method}: ${JSON.stringify(gc.data)}`);
    void i;
  }
  // 优惠全额抵扣：应收 0 直接结清，不报支付金额错误
  const free = await req('POST', '/api/retail/checkout', {
    token: staffToken,
    body: { items: [{ catalogItemId: catalog.snack.id, qty: 1 }], discountCents: 2500, payment: { method: 'wechat', amountCents: 0 }, idempotencyKey: 'matrix-free' },
  });
  assert.equal(free.data.order?.status, 'paid', JSON.stringify(free.data));
  // 次卡不能当支付方式，错误要可读
  const cardPay = await req('POST', '/api/retail/checkout', {
    token: staffToken,
    body: { customerId, items: [{ catalogItemId: catalog.snack.id, qty: 1 }], payment: { method: 'card', amountCents: 2500 }, idempotencyKey: 'matrix-card' },
  });
  assert.equal(cardPay.status, 422);
  assert.match(cardPay.data.error.message, /次卡不能直接当支付方式/);
  // 挂账（先挂着）仍通
  const hold = await req('POST', '/api/retail/hold', { token: staffToken, body: { items: [{ catalogItemId: catalog.snack.id, qty: 1 }] } });
  assert.equal(hold.data.order.status, 'held');
});

test('多宠物：一个客户多只宠物，就诊/洗护绑具体宠物，储值次卡客户共享，体征随病历', async () => {
  const created = await req('POST', '/api/customers', {
    token: staffToken,
    body: { name: '多宠客户', phone: '13700000010', pet: { name: '大宝', species: 'dog', breed: '柯基', weightKg: 11 } },
  });
  const customerId = created.data.customer.id;
  const pet1 = created.data.pet;
  const pet2 = (await req('POST', `/api/customers/${customerId}/pets`, {
    token: staffToken, body: { name: '二宝', species: 'cat', breed: '英短', weightKg: 4.2 },
  })).data.pet;
  assert.ok(pet2.id && pet2.id !== pet1.id);
  const edited = await req('PATCH', `/api/pets/${pet2.id}`, { token: staffToken, body: { weightKg: 4.5 } });
  assert.equal(edited.data.pet.weightKg, 4.5);
  // 搜索客户展开两只宠物
  const search = await req('GET', `/api/search?q=${encodeURIComponent('13700000010')}`, { token: staffToken });
  assert.ok(search.data.results.some((r) => r.type === 'customer' && r.customerId === customerId));
  // 二宝就诊 + 基础体征
  const visit = (await req('POST', '/api/visits', { token: staffToken, body: { petId: pet2.id } })).data.visit;
  assert.equal(visit.petId, pet2.id);
  assert.equal(visit.customerId, customerId);
  const patched = await req('PATCH', `/api/visits/${visit.id}`, {
    token: staffToken,
    body: { chiefComplaint: '打喷嚏', weightKg: 4.5, tempC: 39.8, heartRate: 160, respRate: 32, spo2: 98, bpSystolic: 128, bpDiastolic: 82, items: [{ catalogItemId: catalog.exam.id, qty: 1 }] },
  });
  assert.equal(patched.data.visit.tempC, 39.8);
  assert.equal(patched.data.visit.heartRate, 160);
  assert.equal(patched.data.visit.respRate, 32);
  assert.equal(patched.data.visit.spo2, 98);
  assert.equal(patched.data.visit.bpSystolic, 128);
  const badVital = await req('PATCH', `/api/visits/${visit.id}`, { token: staffToken, body: { tempC: 99 } });
  assert.equal(badVital.status, 400);
  assert.match(badVital.data.error.message, /基础体征数值不合理/);
  // 大宝洗护绑大宝
  const g = (await req('POST', '/api/grooming', { token: staffToken, body: { petId: pet1.id, items: [{ catalogItemId: catalog['bath-small'].id, qty: 1 }] } })).data.grooming;
  assert.equal(g.petId, pet1.id);
  // 储值归客户：给二宝就诊用储值付
  await req('POST', '/api/member/recharge', {
    token: staffToken,
    body: { customerId, amountCents: 20000, giftCents: 0, payment: { method: 'wechat', amountCents: 20000 }, idempotencyKey: 'multipet-recharge' },
  });
  const vc = await req('POST', `/api/visits/${visit.id}/checkout`, {
    token: staffToken, body: { payment: { method: 'stored', amountCents: 5000 }, idempotencyKey: 'multipet-visit-pay' },
  });
  assert.equal(vc.data.order.status, 'paid');
  assert.equal(vc.data.order.petId, pet2.id);
  // 次卡客户通用：办卡后给大宝洗护核销
  const cardBuy = await req('POST', '/api/member/cards', {
    token: staffToken,
    body: { customerId, packageItemId: catalog['bath-card-5'].id, payment: { method: 'alipay', amountCents: catalog['bath-card-5'].priceCents }, idempotencyKey: 'multipet-card' },
  });
  const card = cardBuy.data.card || cardBuy.data.cardAccount;
  assert.ok(card?.id, JSON.stringify(cardBuy.data));
  const gc = await req('POST', `/api/grooming/${g.id}/checkout`, {
    token: staffToken,
    body: { payment: { method: 'wechat', amountCents: 0 }, cardRedemptions: [{ cardAccountId: card.id, itemId: g.items[0].id }], idempotencyKey: 'multipet-groom-pay' },
  });
  assert.equal(gc.data.order?.status, 'paid', JSON.stringify(gc.data));
  assert.equal(gc.data.order.petId, pet1.id);
  // 客户详情：两只宠物、历史带 petId 与体征
  const detail = await req('GET', `/api/customers/${customerId}`, { token: staffToken });
  assert.equal(detail.data.pets.length, 2);
  const visitHist = detail.data.history.find((h) => h.type === 'visit' && h.data.id === visit.id);
  assert.equal(visitHist.data.petId, pet2.id);
  assert.equal(visitHist.data.tempC, 39.8);
});

test('历史收款：默认近7天、按方式/类型/客户筛选、带操作人与明细', async () => {
  const all = await req('GET', '/api/cashier/history', { token: staffToken });
  assert.equal(all.status, 200, JSON.stringify(all.data));
  assert.ok(all.data.rows.length > 0);
  const other = all.data.rows.find((r) => r.method === 'other' && r.type === 'retail' && r.amountCents === 10000);
  assert.ok(other, '应能查到散客优惠后其他支付 100 元那笔');
  assert.equal(other.discountCents, 300);
  assert.ok(other.operatorName, '历史收款应带操作人');
  assert.equal(other.items.length, 2);
  const byMethod = await req('GET', '/api/cashier/history?method=other', { token: staffToken });
  assert.ok(byMethod.data.rows.every((r) => r.method === 'other'));
  const byType = await req('GET', '/api/cashier/history?type=visit', { token: staffToken });
  assert.ok(byType.data.rows.length > 0 && byType.data.rows.every((r) => r.type === 'visit'));
  const byQ = await req('GET', `/api/cashier/history?q=${encodeURIComponent('多宠客户')}`, { token: staffToken });
  assert.ok(byQ.data.rows.length > 0 && byQ.data.rows.every((r) => r.customer?.name === '多宠客户'));
  const old = await req('GET', '/api/cashier/history?from=2020-01-01&to=2020-01-07', { token: staffToken });
  assert.equal(old.data.rows.length, 0);
  const recharge = await req('GET', '/api/cashier/history?type=recharge', { token: staffToken });
  assert.ok(recharge.data.rows.length > 0);
  const card = await req('GET', '/api/cashier/history?type=card', { token: staffToken });
  assert.ok(card.data.rows.length > 0);
});

test('零费用接诊：全额优惠结清即完成扣库存，作废回库', async () => {
  const created = await req('POST', '/api/customers', {
    token: staffToken,
    body: { name: '零费用客户', phone: '13700000021', pet: { name: '零宠', species: 'cat' } },
  });
  const visit = (await req('POST', '/api/visits', { token: staffToken, body: { petId: created.data.pet.id } })).data.visit;
  await req('PATCH', `/api/visits/${visit.id}`, {
    token: staffToken,
    body: { items: [{ catalogItemId: catalog.saline.id, qty: 1 }] },
  });
  const salineBefore = (await prisma.catalogItem.findUnique({ where: { id: catalog.saline.id } })).stockQty;
  const checkout = await req('POST', `/api/visits/${visit.id}/checkout`, {
    token: staffToken,
    body: { discountCents: catalog.saline.priceCents, payment: { method: 'cash', amountCents: 0 }, idempotencyKey: 'visit-zero-1' },
  });
  assert.equal(checkout.data.order.status, 'paid');
  assert.equal(checkout.data.visit.status, 'done');
  const salineAfter = (await prisma.catalogItem.findUnique({ where: { id: catalog.saline.id } })).stockQty;
  assert.equal(salineAfter, salineBefore - 1);
  const cancel = await req('POST', `/api/orders/${checkout.data.order.id}/cancel`, { token: staffToken, body: {} });
  assert.equal(cancel.data.order.status, 'cancelled');
  const salineRestored = (await prisma.catalogItem.findUnique({ where: { id: catalog.saline.id } })).stockQty;
  assert.equal(salineRestored, salineBefore); // 作废回库
});

test('按明细退款：多商品只退一个、部分数量、优惠分摊、多次上限、库存只回所退项', async () => {
  // 驱虫滴剂 68 + 滴眼液 35×2，优惠 3 元，实付 135
  const stockBefore = {};
  for (const k of ['deworm-drop', 'eye-drops']) {
    stockBefore[k] = (await prisma.catalogItem.findUnique({ where: { id: catalog[k].id } })).stockQty;
  }
  const retail = await req('POST', '/api/retail/checkout', {
    token: staffToken,
    body: {
      items: [
        { catalogItemId: catalog['deworm-drop'].id, qty: 1 },
        { catalogItemId: catalog['eye-drops'].id, qty: 2 },
      ],
      discountCents: 300,
      payment: { method: 'wechat', amountCents: 13500 },
      idempotencyKey: 'refund-multi-retail-1',
    },
  });
  assert.equal(retail.data.order.status, 'paid');
  const orderId = retail.data.order.id;
  const refundable = await req('GET', `/api/orders/${orderId}/refundable`, { token: staffToken });
  assert.equal(refundable.data.items.length, 2);
  const [deworm, eye] = refundable.data.items;
  // 优惠 300 按 6800:7000 分摊 → 148/152，净额 6652/6848，合计 13500
  assert.equal(deworm.discountShareCents + eye.discountShareCents, 300);
  assert.equal(deworm.netCents + eye.netCents, 13500);
  assert.equal(deworm.netCents, 6652);
  assert.equal(eye.netCents, 6848);
  assert.equal(refundable.data.order.maxRefundCents, 13500);

  // 只退滴眼液 1 瓶（部分数量），自动算 3424，只回滴眼液库存
  const r1 = await req('POST', `/api/orders/${orderId}/refund`, {
    token: staffToken,
    body: { items: [{ orderItemId: eye.orderItemId, qty: 1, restock: true }], method: 'wechat', idempotencyKey: 'refund-multi-1' },
  });
  assert.equal(r1.status, 200, JSON.stringify(r1.data));
  assert.equal(r1.data.refund.amountCents, 3424);
  assert.equal(r1.data.refund.restocked.length, 1);
  let eyeStock = (await prisma.catalogItem.findUnique({ where: { id: catalog['eye-drops'].id } })).stockQty;
  let dewormStock = (await prisma.catalogItem.findUnique({ where: { id: catalog['deworm-drop'].id } })).stockQty;
  assert.equal(eyeStock, stockBefore['eye-drops'] - 1); // 卖2退1
  assert.equal(dewormStock, stockBefore['deworm-drop'] - 1); // 未退不动

  // 幂等重放不重复退
  const replay = await req('POST', `/api/orders/${orderId}/refund`, {
    token: staffToken,
    body: { items: [{ orderItemId: eye.orderItemId, qty: 1, restock: true }], method: 'wechat', idempotencyKey: 'refund-multi-1' },
  });
  assert.equal(replay.data.idempotentReplay, true);
  eyeStock = (await prisma.catalogItem.findUnique({ where: { id: catalog['eye-drops'].id } })).stockQty;
  assert.equal(eyeStock, stockBefore['eye-drops'] - 1);

  // 超可退数量被拒
  const overQty = await req('POST', `/api/orders/${orderId}/refund`, {
    token: staffToken,
    body: { items: [{ orderItemId: eye.orderItemId, qty: 2, restock: true }], method: 'wechat', idempotencyKey: 'refund-multi-over' },
  });
  assert.equal(overQty.status, 422);
  // 手动金额超所选明细可退被拒
  const overAmt = await req('POST', `/api/orders/${orderId}/refund`, {
    token: staffToken,
    body: { items: [{ orderItemId: deworm.orderItemId, qty: 1, restock: true }], amountCents: 99999, method: 'wechat', idempotencyKey: 'refund-multi-over2' },
  });
  assert.equal(overAmt.status, 422);

  // 第二次退驱虫滴剂，不回库存（药品不退回），手动改小金额
  const r2 = await req('POST', `/api/orders/${orderId}/refund`, {
    token: staffToken,
    body: { items: [{ orderItemId: deworm.orderItemId, qty: 1, restock: false }], amountCents: 6000, method: 'cash', idempotencyKey: 'refund-multi-2' },
  });
  assert.equal(r2.data.refund.amountCents, 6000);
  assert.equal(r2.data.refund.restocked.length, 0);
  dewormStock = (await prisma.catalogItem.findUnique({ where: { id: catalog['deworm-drop'].id } })).stockQty;
  assert.equal(dewormStock, stockBefore['deworm-drop'] - 1);

  // 第三次退完滴眼液剩余 1 瓶，累计 3424+6000+3424=12848 ≤13500
  const r3 = await req('POST', `/api/orders/${orderId}/refund`, {
    token: staffToken,
    body: { items: [{ orderItemId: eye.orderItemId, qty: 1, restock: true }], method: 'wechat', idempotencyKey: 'refund-multi-3' },
  });
  assert.equal(r3.data.refund.amountCents, 3424);
  assert.equal(r3.data.order.refundedCents, 12848);
  // 全部退完后再退被拒（无可退数量）
  const r4 = await req('POST', `/api/orders/${orderId}/refund`, {
    token: staffToken,
    body: { items: [{ orderItemId: eye.orderItemId, qty: 1, restock: true }], method: 'wechat', idempotencyKey: 'refund-multi-4' },
  });
  assert.equal(r4.status, 422);
});

test('按明细退款：储值支付退回本金；就诊药品可选择不回库存', async () => {
  const created = await req('POST', '/api/customers', {
    token: staffToken,
    body: { name: '退款储值客户', phone: '13700000022', pet: { name: '退宠', species: 'dog' } },
  });
  const customerId = created.data.customer.id;
  await req('POST', '/api/member/recharge', {
    token: staffToken,
    body: { customerId, amountCents: 20000, giftCents: 0, payment: { method: 'wechat', amountCents: 20000 }, idempotencyKey: 'refund-stored-recharge' },
  });
  const visit = (await req('POST', '/api/visits', { token: staffToken, body: { petId: created.data.pet.id } })).data.visit;
  await req('PATCH', `/api/visits/${visit.id}`, {
    token: staffToken,
    body: { items: [{ catalogItemId: catalog.exam.id, qty: 1 }, { catalogItemId: catalog.saline.id, qty: 2 }] },
  });
  const total = catalog.exam.priceCents + catalog.saline.priceCents * 2;
  const checkout = await req('POST', `/api/visits/${visit.id}/checkout`, {
    token: staffToken,
    body: { payment: { method: 'stored', amountCents: total }, idempotencyKey: 'refund-stored-visit' },
  });
  assert.equal(checkout.data.visit.status, 'done');
  const salineBefore = (await prisma.catalogItem.findUnique({ where: { id: catalog.saline.id } })).stockQty;
  const refundable = await req('GET', `/api/orders/${checkout.data.order.id}/refundable`, { token: staffToken });
  assert.equal(refundable.data.payMethods.stored, total);
  const salineRow = refundable.data.items.find((i) => i.name.includes('生理盐水'));
  const examRow = refundable.data.items.find((i) => i.name.includes('诊查'));
  assert.equal(examRow.canRestock, false); // 处置无库存
  // 只退盐水 1 瓶回库存，退回储值
  const r = await req('POST', `/api/orders/${checkout.data.order.id}/refund`, {
    token: staffToken,
    body: { items: [{ orderItemId: salineRow.orderItemId, qty: 1, restock: true }], method: 'stored', idempotencyKey: 'refund-stored-1' },
  });
  assert.equal(r.data.refund.amountCents, catalog.saline.priceCents);
  const salineAfter = (await prisma.catalogItem.findUnique({ where: { id: catalog.saline.id } })).stockQty;
  assert.equal(salineAfter, salineBefore + 1);
  const detail = await req('GET', `/api/customers/${customerId}`, { token: staffToken });
  const balance = detail.data.customer.storedBalanceCents ?? detail.data.storedValue?.principalCents;
  assert.equal(balance, 20000 - total + catalog.saline.priceCents);
});

test('按明细退款：洗护次卡抵扣行退回次数不退现金，服务行退现金', async () => {
  const created = await req('POST', '/api/customers', {
    token: staffToken,
    body: { name: '退款次卡客户', phone: '13700000023', pet: { name: '卡宠', species: 'dog' } },
  });
  const customerId = created.data.customer.id;
  const buy = await req('POST', '/api/member/cards', {
    token: staffToken,
    body: {
      customerId, packageItemId: catalog['bath-card-5'].id,
      payment: { method: 'wechat', amountCents: catalog['bath-card-5'].priceCents }, idempotencyKey: 'refund-card-buy',
    },
  });
  const grooming = (await req('POST', '/api/grooming', {
    token: staffToken,
    body: {
      petId: created.data.pet.id,
      items: [{ catalogItemId: catalog['bath-small'].id, qty: 1 }, { catalogItemId: catalog.nail.id, qty: 1 }],
    },
  })).data.grooming;
  const checkout = await req('POST', `/api/grooming/${grooming.id}/checkout`, {
    token: staffToken,
    body: {
      cardRedemptions: [{ cardAccountId: buy.data.card.id, itemId: grooming.items[0].id }],
      payment: { method: 'wechat', amountCents: catalog.nail.priceCents },
      idempotencyKey: 'refund-card-groom',
    },
  });
  assert.equal(checkout.data.order.cardCoveredCents, catalog['bath-small'].priceCents);
  assert.equal(checkout.data.order.paidCents, catalog.nail.priceCents);
  const refundable = await req('GET', `/api/orders/${checkout.data.order.id}/refundable`, { token: staffToken });
  const bathRow = refundable.data.items.find((i) => i.redeemed);
  const nailRow = refundable.data.items.find((i) => !i.redeemed);
  assert.equal(bathRow.netCents, 0); // 次卡行不退现金
  assert.equal(nailRow.netCents, catalog.nail.priceCents);
  // 退次卡行：金额 0，退回 1 次
  const r1 = await req('POST', `/api/orders/${checkout.data.order.id}/refund`, {
    token: staffToken,
    body: { items: [{ orderItemId: bathRow.orderItemId, qty: 1, restock: false }], method: 'wechat', idempotencyKey: 'refund-card-1' },
  });
  assert.equal(r1.status, 200, JSON.stringify(r1.data));
  assert.equal(r1.data.refund.amountCents, 0);
  assert.equal(r1.data.refund.cardTimesReturned, 1);
  let detail = await req('GET', `/api/customers/${customerId}`, { token: staffToken });
  assert.equal(detail.data.cards[0].remainingTimes, 5); // 5-1+1
  // 再退剪指甲现金，整单变已退款
  const r2 = await req('POST', `/api/orders/${checkout.data.order.id}/refund`, {
    token: staffToken,
    body: { items: [{ orderItemId: nailRow.orderItemId, qty: 1, restock: false }], method: 'wechat', idempotencyKey: 'refund-card-2' },
  });
  assert.equal(r2.data.refund.amountCents, catalog.nail.priceCents);
  assert.equal(r2.data.order.status, 'refunded');
  detail = await req('GET', `/api/customers/${customerId}`, { token: staffToken });
  assert.equal(detail.data.cards[0].remainingTimes, 5); // 不重复退次
});

test('字段长度：长名称可存、超限报具体中文、导入超长行级报错不整批回滚', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const schema = fs.readFileSync(path.join(__dirname, '..', 'prisma', 'schema.prisma'), 'utf8');
  // MySQL 列宽口径断言（SQLite 不限长，靠 schema + 应用层校验）
  assert.match(schema, /model CatalogItem \{[^}]*name\s+String\s+@db\.VarChar\(500\)/s);
  assert.match(schema, /barcode\s+String\?\s+@db\.VarChar\(100\)/);
  assert.match(schema, /supplier\s+String\s+@default\(""\)\s+@db\.VarChar\(500\)/);
  assert.match(schema, /address\s+String\s+@default\(""\)\s+@db\.VarChar\(500\)/);
  assert.match(schema, /model Customer \{[^}]*name\s+String\s+@db\.VarChar\(255\)/s);

  // 300 字商品名（旧 VARCHAR(191) 会爆）现在可存
  const longName = '长'.repeat(300);
  const created = await req('POST', '/api/catalog', {
    token: staffToken,
    body: { name: longName, kind: 'product', unit: '盒', priceCents: 100, uses: ['retail'] },
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.equal(created.data.item.name.length, 300);

  // 超 500 字报具体原因
  const tooLong = await req('POST', '/api/catalog', {
    token: staffToken,
    body: { name: '长'.repeat(501), kind: 'product', unit: '盒', priceCents: 100, uses: ['retail'] },
  });
  assert.equal(tooLong.status, 400);
  assert.match(tooLong.data.error.message, /商品\/项目名称太长了：最多 500 个字，当前 501 个字/);

  // 条码超 100、客户名超 255、供应商超 500
  const badBarcode = await req('POST', '/api/catalog', {
    token: staffToken,
    body: { name: '条码测试品', kind: 'product', unit: '盒', priceCents: 100, barcode: '9'.repeat(101), uses: ['retail'] },
  });
  assert.equal(badBarcode.status, 400);
  assert.match(badBarcode.data.error.message, /条码太长/);
  const badCustomer = await req('POST', '/api/customers', {
    token: staffToken, body: { name: '客'.repeat(256), phone: '13700000031' },
  });
  assert.equal(badCustomer.status, 400);
  assert.match(badCustomer.data.error.message, /客户姓名太长了：最多 255 个字/);
  const badSupplier = await req('POST', '/api/purchases', {
    token: staffToken,
    body: { supplier: '供'.repeat(501), items: [{ catalogItemId: catalog.snack.id, qty: 1 }] },
  });
  assert.equal(badSupplier.status, 400);
  assert.match(badSupplier.data.error.message, /供应商太长了：最多 500 个字/);

  // 导入：超长行报错，其余行正常导入
  const imp = await req('POST', '/api/import/catalog', {
    token: staffToken,
    body: {
      rows: [
        { name: '导入正常品', unit: '盒', priceYuan: 10, use: '商品' },
        { name: '长'.repeat(501), unit: '盒', priceYuan: 10, use: '商品' },
        { name: '导入条码超长品', unit: '盒', priceYuan: 10, use: '商品', barcode: '8'.repeat(101) },
      ],
    },
  });
  assert.equal(imp.data.created, 1);
  assert.equal(imp.data.errors.length, 2);
  assert.match(imp.data.errors[0].message, /名称太长/);
  assert.match(imp.data.errors[1].message, /条码太长/);
  const impCust = await req('POST', '/api/import/customers', {
    token: staffToken,
    body: {
      rows: [
        { name: '导入客户甲', phone: '13700000032', petName: '导入宠' },
        { name: '客'.repeat(256), phone: '13700000033' },
      ],
    },
  });
  assert.equal(impCust.data.created, 1);
  assert.equal(impCust.data.errors.length, 1);
  assert.match(impCust.data.errors[0].message, /客户姓名太长/);
});

test('库存流水：按商品/类型/日期筛选分页，带变动后库存与操作人；进货分页', async () => {
  const snackBefore = (await prisma.catalogItem.findUnique({ where: { id: catalog.snack.id } })).stockQty;
  const purchase = await req('POST', '/api/purchases', {
    token: staffToken,
    body: {
      supplier: '流水测试供应商',
      items: [{ catalogItemId: catalog.snack.id, qty: 5, costCents: 1000 }],
      idempotencyKey: 'movement-purchase-1',
    },
  });
  assert.equal(purchase.status, 201, JSON.stringify(purchase.data));
  const retail = await req('POST', '/api/retail/checkout', {
    token: staffToken,
    body: {
      items: [{ catalogItemId: catalog.snack.id, qty: 2 }],
      payment: { method: 'cash', amountCents: catalog.snack.priceCents * 2 },
      idempotencyKey: 'movement-retail-1',
    },
  });
  assert.equal(retail.data.order.status, 'paid');

  const byItem = await req('GET', `/api/stock/movements?catalogItemId=${catalog.snack.id}&pageSize=2&page=1`, { token: staffToken });
  assert.equal(byItem.status, 200, JSON.stringify(byItem.data));
  assert.ok(byItem.data.total >= 2);
  assert.equal(byItem.data.rows.length, 2); // 分页
  const latest = byItem.data.rows[0];
  assert.equal(latest.reason, 'retail');
  assert.equal(latest.deltaQty, -2);
  assert.equal(latest.balanceAfter, snackBefore + 3);
  assert.ok(latest.operatorName, '流水应带操作人');
  assert.equal(latest.refId, retail.data.order.id);
  const page2 = await req('GET', `/api/stock/movements?catalogItemId=${catalog.snack.id}&pageSize=2&page=2`, { token: staffToken });
  assert.ok(page2.data.rows.length >= 1);
  assert.notEqual(page2.data.rows[0].id, latest.id);

  const byReason = await req('GET', '/api/stock/movements?reason=purchase&q=宠物零食', { token: staffToken });
  assert.ok(byReason.data.rows.length >= 1);
  assert.ok(byReason.data.rows.every((r) => r.reason === 'purchase'));
  const purchaseRow = byReason.data.rows.find((r) => r.refId === purchase.data.purchase.id);
  assert.ok(purchaseRow);
  assert.equal(purchaseRow.deltaQty, 5);
  assert.equal(purchaseRow.balanceAfter, snackBefore + 5);

  const old = await req('GET', '/api/stock/movements?from=2020-01-01&to=2020-01-07', { token: staffToken });
  assert.equal(old.data.total, 0);

  // 盘点调整流水
  const current = (await prisma.catalogItem.findUnique({ where: { id: catalog.snack.id } })).stockQty;
  await req('POST', '/api/stock/adjust', {
    token: staffToken, body: { catalogItemId: catalog.snack.id, newQty: current - 1, reason: '流水测试盘点' },
  });
  const adjust = await req('GET', `/api/stock/movements?reason=adjust&catalogItemId=${catalog.snack.id}`, { token: staffToken });
  assert.equal(adjust.data.rows[0].deltaQty, -1);
  assert.equal(adjust.data.rows[0].balanceAfter, current - 1);
  assert.equal(adjust.data.rows[0].note, '流水测试盘点');

  // 进货记录分页与日期筛选
  const purchases = await req('GET', '/api/purchases?page=1&pageSize=2', { token: staffToken });
  assert.ok(purchases.data.total >= 2);
  assert.equal(purchases.data.purchases.length, 2);
  const purchasesOld = await req('GET', '/api/purchases?from=2020-01-01&to=2020-01-07', { token: staffToken });
  assert.equal(purchasesOld.data.total, 0);
});

test('无剂量自动计算：加药数量默认1、用法手填保存，体重不改数量', async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const visitSrc = fs.readFileSync(path.join(__dirname, '../../web/src/pages/VisitPage.tsx'), 'utf8');
  const utilsSrc = fs.readFileSync(path.join(__dirname, '../../web/src/utils.ts'), 'utf8');
  assert.doesNotMatch(visitSrc + utilsSrc, /doseSuggestion|自动算剂量|kg 算/);
  assert.match(visitSrc, /qty: 1,/);
  assert.match(visitSrc, /用法用量（手填，可空）/);
  const created = await req('POST', '/api/customers', {
    token: staffToken,
    body: { name: '手填剂量客户', phone: '13700000099', pet: { name: '手填猫', species: 'cat', weightKg: 4.5 } },
  });
  const visit = (await req('POST', '/api/visits', { token: staffToken, body: { petId: created.data.pet.id } })).data.visit;
  const patched = await req('PATCH', `/api/visits/${visit.id}`, {
    token: staffToken,
    body: { weightKg: 4.5, items: [{ catalogItemId: catalog.amoxicillin.id, qty: 1, doseText: '每次1片，一日2次，连用3天' }] },
  });
  assert.equal(patched.status, 200, JSON.stringify(patched.data));
  assert.equal(patched.data.visit.items[0].qty, 1);
  assert.equal(patched.data.visit.items[0].doseText, '每次1片，一日2次，连用3天');
  assert.equal(patched.data.visit.items[0].amountCents, catalog.amoxicillin.priceCents);
  const reloaded = await req('GET', `/api/visits/${visit.id}`, { token: staffToken });
  assert.equal(reloaded.data.visit.items[0].kind, 'drug');
  assert.equal(reloaded.data.visit.items[0].doseText, '每次1片，一日2次，连用3天');
  assert.equal(reloaded.data.visit.items[0].qty, 1);
});

test('列表分页：大批量数据各接口只回一页、翻页筛选正确、搜索限量提示', async () => {
  const orgId = orgA.id;
  // 批量造数（本地测试库）：客户60+宠物、目录60、订单/支付80、流水120、就诊/洗护各30、日志30
  const custData = Array.from({ length: 60 }, (_, i) => ({
    organizationId: orgId, name: `分页客户${i}`, phone: `136${String(10000000 + i)}`,
  }));
  await prisma.customer.createMany({ data: custData });
  const custs = await prisma.customer.findMany({ where: { organizationId: orgId, name: { startsWith: '分页客户' } } });
  await prisma.pet.createMany({
    data: custs.map((c, i) => ({ organizationId: orgId, customerId: c.id, name: `分页宠${i}`, species: 'dog' })),
  });
  await prisma.catalogItem.createMany({
    data: Array.from({ length: 60 }, (_, i) => ({
      organizationId: orgId, name: `分页商品${i}`, kind: 'product', unit: '件',
      priceCents: 100 + i, stockQty: 10, useRetail: true,
    })),
  });
  const orderData = Array.from({ length: 80 }, (_, i) => ({
    organizationId: orgId, source: 'retail', status: i < 30 ? 'unpaid' : 'paid',
    customerId: custs[i % custs.length].id, totalCents: 1000, paidCents: i < 30 ? 0 : 1000,
  }));
  await prisma.order.createMany({ data: orderData });
  const orders = await prisma.order.findMany({ where: { organizationId: orgId, source: 'retail' }, orderBy: { createdAt: 'desc' }, take: 80 });
  await prisma.payment.createMany({
    data: orders.map((o) => ({
      organizationId: orgId, orderId: o.id, method: 'wechat', amountCents: 1000, kind: 'pay', operatorName: '分页操作人',
    })),
  });
  const anyItem = await prisma.catalogItem.findFirst({ where: { organizationId: orgId, name: '分页商品0' } });
  await prisma.stockMovement.createMany({
    data: Array.from({ length: 120 }, () => ({
      organizationId: orgId, catalogItemId: anyItem.id, deltaQty: 1, reason: 'purchase', balanceAfter: 10, operatorName: '分页操作人',
    })),
  });
  const pets = await prisma.pet.findMany({ where: { organizationId: orgId, name: { startsWith: '分页宠' } }, take: 30 });
  await prisma.visit.createMany({
    data: pets.map((x) => ({ organizationId: orgId, petId: x.id, customerId: x.customerId, status: 'waiting' })),
  });
  await prisma.groomingOrder.createMany({
    data: pets.map((x) => ({ organizationId: orgId, petId: x.id, customerId: x.customerId, status: 'waiting' })),
  });
  const adminUser = await prisma.user.findFirst({ where: { organizationId: orgId, username: 'admin' } });
  await prisma.auditLog.createMany({
    data: Array.from({ length: 30 }, (_, i) => ({
      organizationId: orgId, actorUserId: adminUser.id, actorName: '店长', action: 'test', detail: `分页日志${i}`,
    })),
  });

  const pageCheck = async (path, key, minTotal) => {
    const p1 = await req('GET', `${path}${path.includes('?') ? '&' : '?'}page=1&pageSize=20`, { token: staffToken });
    assert.equal(p1.status, 200, `${path} ${JSON.stringify(p1.data).slice(0, 200)}`);
    assert.equal(p1.data[key].length, 20, `${path} 第一页应 20 条`);
    assert.ok(p1.data.total >= minTotal, `${path} total=${p1.data.total} 应>=${minTotal}`);
    const p2 = await req('GET', `${path}${path.includes('?') ? '&' : '?'}page=2&pageSize=20`, { token: staffToken });
    assert.ok(p2.data[key].length > 0, `${path} 第二页应有数据`);
    const ids1 = new Set(p1.data[key].map((x) => x.id));
    assert.ok(p2.data[key].every((x) => !ids1.has(x.id)), `${path} 两页不应重叠`);
    return p1.data;
  };
  await pageCheck('/api/customers', 'customers', 60);
  await pageCheck('/api/catalog?use=retail', 'items', 60);
  await pageCheck('/api/orders?status=unpaid,paid', 'orders', 80);
  await pageCheck('/api/visits?status=waiting', 'visits', 30);
  await pageCheck('/api/grooming', 'grooming', 30);
  await pageCheck('/api/cashier/history', 'rows', 80);
  const mv = await req('GET', '/api/stock/movements?page=1', { token: staffToken });
  assert.equal(mv.data.rows.length, 50, '库存流水默认每页 50');
  assert.ok(mv.data.total >= 120);
  const cap = await req('GET', '/api/customers?pageSize=500', { token: staffToken });
  assert.equal(cap.data.pageSize, 100, 'pageSize 上限 100');
  assert.ok(cap.data.customers.length <= 100);

  // 筛选：客户按宠物名搜、目录按名搜、历史按类型/操作人搜
  const byPet = await req('GET', `/api/customers?q=${encodeURIComponent('分页宠7')}`, { token: staffToken });
  assert.ok(byPet.data.customers.some((c) => c.pets.some((x) => x.name === '分页宠7')), '客户列表应能按宠物名搜');
  assert.ok(byPet.data.customers[0].storedBalanceCents != null, '客户列表带储值余额，不再逐个补拉');
  const catQ = await req('GET', `/api/catalog?use=retail&q=${encodeURIComponent('分页商品5')}`, { token: staffToken });
  assert.ok(catQ.data.total >= 1 && catQ.data.items.every((i) => i.name.includes('分页商品5')));
  const histType = await req('GET', '/api/cashier/history?type=retail&pageSize=20', { token: staffToken });
  assert.ok(histType.data.rows.every((r) => r.type === 'retail'));
  const histQ = await req('GET', `/api/cashier/history?q=${encodeURIComponent('分页操作人')}&pageSize=20`, { token: staffToken });
  assert.ok(histQ.data.total >= 80, `按操作人搜历史 total=${histQ.data.total}`);

  // 搜索限量 + 截断提示
  const search = await req('GET', `/api/search?q=${encodeURIComponent('分页')}`, { token: staffToken });
  assert.ok(search.data.results.length <= 40, '搜索结果限量');
  assert.equal(search.data.truncated, true, '搜索超限应标记 truncated');
  assert.ok(search.data.results.some((r) => r.type === 'customer' && Array.isArray(r.pets)), '客户行带宠物');

  // 客户详情历史分页：给一位客户造 45 笔订单
  const hero = custs[0];
  await prisma.order.createMany({
    data: Array.from({ length: 45 }, () => ({
      organizationId: orgId, source: 'retail', status: 'paid', customerId: hero.id, totalCents: 500, paidCents: 500,
    })),
  });
  const detail1 = await req('GET', `/api/customers/${hero.id}?historyPage=1&historyPageSize=20`, { token: staffToken });
  assert.equal(detail1.data.history.length, 20);
  assert.ok(detail1.data.historyTotal >= 45, `historyTotal=${detail1.data.historyTotal}`);
  assert.ok(detail1.data.totalSpentCents >= 45 * 500, '累计消费服务端汇总');
  const detail3 = await req('GET', `/api/customers/${hero.id}?historyPage=3&historyPageSize=20`, { token: staffToken });
  assert.ok(detail3.data.history.length > 0 && detail3.data.history.length <= 20);

  // 操作日志分页
  const unlock = await req('POST', '/api/settings/unlock', { token: staff2Token, body: { password: 'admin-pw' } });
  const audit = await req('GET', '/api/settings/audit?page=1&pageSize=20', { token: staff2Token, settingsToken: unlock.data.settingsToken });
  assert.equal(audit.data.logs.length, 20);
  assert.ok(audit.data.total >= 30);
});

test('会员分类折扣：三类各一单、手动优惠叠加、次卡行不打折、退款按折后退', async () => {
  const created = await req('POST', '/api/customers', {
    token: staffToken,
    body: { name: '折扣会员', phone: '13700000099', pet: { name: '团子', species: 'cat', weightKg: 4 } },
  });
  const customerId = created.data.customer.id;
  const petId = created.data.pet.id;

  // 充值时设置三类折扣：医疗8.5 / 洗护8 / 零售9；充值本身不打折
  const recharge = await req('POST', '/api/member/recharge', {
    token: staffToken,
    body: {
      customerId, amountCents: 100000, giftCents: 0,
      medicalDiscountRate: 8.5, groomingDiscountRate: 8, retailDiscountRate: 9,
      payment: { method: 'wechat', amountCents: 100000 }, idempotencyKey: 'md-recharge-1',
    },
  });
  assert.equal(recharge.status, 200, JSON.stringify(recharge.data));
  assert.equal(recharge.data.order.memberDiscountCents, 0);
  assert.equal(recharge.data.order.paidCents, 100000);
  assert.equal(recharge.data.storedValue.medicalDiscountRate, 8.5);

  const detail = await req('GET', `/api/customers/${customerId}`, { token: staffToken });
  assert.deepEqual(detail.data.memberDiscounts, { medical: 8.5, grooming: 8, retail: 9 });

  // 折数校验：>100 / 0 拒绝（11 按新口径归一为 1.1 折，合法）
  const badRate = await req('POST', '/api/member/discounts', {
    token: staffToken, body: { customerId, medicalDiscountRate: 120 },
  });
  assert.equal(badRate.status, 400);
  const zeroRate = await req('POST', '/api/member/discounts', {
    token: staffToken, body: { customerId, retailDiscountRate: 0 },
  });
  assert.equal(zeroRate.status, 400);

  // 医疗单：诊查50 + 阿莫西林3×10=30，合计80，8.5折后68；不用储值支付也打折
  const visit = (await req('POST', '/api/visits', { token: staffToken, body: { petId } })).data.visit;
  await req('PATCH', `/api/visits/${visit.id}`, {
    token: staffToken,
    body: { items: [{ catalogItemId: catalog.exam.id, qty: 1 }, { catalogItemId: catalog.amoxicillin.id, qty: 10 }] },
  });
  const visitCk = await req('POST', `/api/visits/${visit.id}/checkout`, {
    token: staffToken,
    body: { payment: { method: 'cash', amountCents: 6800 }, idempotencyKey: 'md-visit-1' },
  });
  assert.equal(visitCk.status, 200, JSON.stringify(visitCk.data));
  assert.equal(visitCk.data.order.totalCents, 8000);
  assert.equal(visitCk.data.order.memberDiscountCents, 1200);
  assert.equal(visitCk.data.order.dueCents, 0);
  assert.equal(visitCk.data.order.items[0].discountRate, 8.5);
  assert.equal(visitCk.data.order.items[0].category, 'medical');

  // 零售单：犬粮128，9折后115.20，再手动优惠5.20，应收110
  const retailCk = await req('POST', '/api/retail/checkout', {
    token: staffToken,
    body: {
      customerId, items: [{ catalogItemId: catalog['dog-food'].id, qty: 1 }],
      discountCents: 520, payment: { method: 'wechat', amountCents: 11000 }, idempotencyKey: 'md-retail-1',
    },
  });
  assert.equal(retailCk.status, 200, JSON.stringify(retailCk.data));
  assert.equal(retailCk.data.order.memberDiscountCents, 1280);
  assert.equal(retailCk.data.order.discountCents, 520);
  assert.equal(retailCk.data.order.status, 'paid');

  // 退款按折后实付：退犬粮应退110（128-12.8会员-5.2手动），不是128
  const refundable = await req('GET', `/api/orders/${retailCk.data.order.id}/refundable`, { token: staffToken });
  assert.equal(refundable.data.order.memberDiscountCents, 1280);
  assert.equal(refundable.data.items[0].memberDiscountCents, 1280);
  assert.equal(refundable.data.items[0].netCents, 11000);
  const refund = await req('POST', `/api/orders/${retailCk.data.order.id}/refund`, {
    token: staffToken,
    body: {
      method: 'wechat',
      items: [{ orderItemId: refundable.data.items[0].orderItemId, qty: 1, restock: true }],
      idempotencyKey: 'md-refund-1',
    },
  });
  assert.equal(refund.status, 200, JSON.stringify(refund.data));
  assert.equal(refund.data.refund.amountCents, 11000);

  // 洗护混合单：洗澡60次卡抵扣（不打折）+ 剪指甲20打8折=16，应收16
  const buyCard = await req('POST', '/api/member/cards', {
    token: staffToken,
    body: {
      customerId, packageItemId: catalog['bath-card-5'].id,
      payment: { method: 'alipay', amountCents: catalog['bath-card-5'].priceCents }, idempotencyKey: 'md-card-1',
    },
  });
  assert.equal(buyCard.data.order.memberDiscountCents, 0); // 办卡本身不打折
  const grooming = (await req('POST', '/api/grooming', {
    token: staffToken,
    body: { petId, items: [{ catalogItemId: catalog['bath-small'].id, qty: 1 }, { catalogItemId: catalog.nail.id, qty: 1 }] },
  })).data.grooming;
  const groomCk = await req('POST', `/api/grooming/${grooming.id}/checkout`, {
    token: staffToken,
    body: {
      cardRedemptions: [{ cardAccountId: buyCard.data.card.id, itemId: grooming.items[0].id }],
      payment: { method: 'cash', amountCents: 1600 }, idempotencyKey: 'md-groom-1',
    },
  });
  assert.equal(groomCk.status, 200, JSON.stringify(groomCk.data));
  assert.equal(groomCk.data.order.totalCents, 8000);
  assert.equal(groomCk.data.order.cardCoveredCents, 6000);
  assert.equal(groomCk.data.order.memberDiscountCents, 400); // 只有剪指甲20×(1-0.8)
  assert.equal(groomCk.data.order.items[0].memberDiscountCents, 0); // 次卡行不打折
  assert.equal(groomCk.data.order.items[1].memberDiscountCents, 400);
  assert.equal(groomCk.data.order.dueCents, 0);

  // 日结与历史能看会员折扣
  const daily = await req('GET', '/api/cashier/daily', { token: staffToken });
  assert.ok(daily.data.memberDiscountCents >= 1200 + 1280 + 400, `daily memberDiscount=${daily.data.memberDiscountCents}`);
  const history = await req('GET', `/api/cashier/history?q=${encodeURIComponent('折扣会员')}`, { token: staffToken });
  const retailRow = history.data.rows.find((r) => r.orderId === retailCk.data.order.id && r.kind === 'pay');
  assert.equal(retailRow.memberDiscountCents, 1280);

  // 操作记录留痕
  const logs = await prisma.auditLog.findMany({ where: { organizationId: orgA.id, action: 'member_discount' } });
  assert.ok(logs.length >= 1 && logs.some((l) => l.detail.includes('医疗8.5折')), '折扣设置应留操作记录');
});

test('会员折扣：无折扣客户与散客不变；详情改折扣后生效、清折扣恢复原价', async () => {
  // 散客零售无折扣
  const walkIn = await req('POST', '/api/retail/checkout', {
    token: staffToken,
    body: { items: [{ catalogItemId: catalog.snack.id, qty: 1 }], payment: { method: 'cash', amountCents: 2500 }, idempotencyKey: 'md-walkin-1' },
  });
  assert.equal(walkIn.data.order.memberDiscountCents, 0);
  assert.equal(walkIn.data.order.paidCents, 2500);

  // 有储值账户但没设折扣的客户不变
  const created = await req('POST', '/api/customers', {
    token: staffToken,
    body: { name: '无折扣会员', phone: '13700000098', pet: { name: '年糕', species: 'dog' } },
  });
  const customerId = created.data.customer.id;
  await req('POST', '/api/member/recharge', {
    token: staffToken,
    body: { customerId, amountCents: 50000, payment: { method: 'cash', amountCents: 50000 }, idempotencyKey: 'md-recharge-2' },
  });
  const plain = await req('POST', '/api/retail/checkout', {
    token: staffToken,
    body: { customerId, items: [{ catalogItemId: catalog.snack.id, qty: 2 }], payment: { method: 'stored', amountCents: 5000 }, idempotencyKey: 'md-plain-1' },
  });
  assert.equal(plain.data.order.memberDiscountCents, 0);
  assert.equal(plain.data.order.paidCents, 5000);

  // 客户详情改零售5折后生效（储值支付也打折，扣折后价）
  const set = await req('POST', '/api/member/discounts', {
    token: staffToken, body: { customerId, retailDiscountRate: 5 },
  });
  assert.equal(set.status, 200, JSON.stringify(set.data));
  assert.equal(set.data.memberDiscounts.retail, 5);
  const half = await req('POST', '/api/retail/checkout', {
    token: staffToken,
    body: { customerId, items: [{ catalogItemId: catalog.snack.id, qty: 2 }], payment: { method: 'stored', amountCents: 2500 }, idempotencyKey: 'md-half-1' },
  });
  assert.equal(half.data.order.memberDiscountCents, 2500);
  assert.equal(half.data.order.paidCents, 2500);

  // 填10清折扣，恢复原价
  await req('POST', '/api/member/discounts', { token: staffToken, body: { customerId, retailDiscountRate: 10 } });
  const cleared = await req('GET', `/api/customers/${customerId}`, { token: staffToken });
  assert.equal(cleared.data.memberDiscounts.retail, null);
  const full = await req('POST', '/api/retail/checkout', {
    token: staffToken,
    body: { customerId, items: [{ catalogItemId: catalog.snack.id, qty: 1 }], payment: { method: 'cash', amountCents: 2500 }, idempotencyKey: 'md-full-1' },
  });
  assert.equal(full.data.order.memberDiscountCents, 0);
});

test('折数两种填法：95=9.5折、85=8.5折、100无折扣、超限报错不静默清空', async () => {
  const created = await req('POST', '/api/customers', {
    token: staffToken,
    body: { name: '折数归一会员', phone: '13700000097', pet: { name: '汤圆', species: 'cat' } },
  });
  const customerId = created.data.customer.id;
  const set = await req('POST', '/api/member/discounts', {
    token: staffToken,
    body: { customerId, medicalDiscountRate: 95, groomingDiscountRate: 85, retailDiscountRate: 100 },
  });
  assert.equal(set.status, 200, JSON.stringify(set.data));
  assert.equal(set.data.memberDiscounts.medical, 9.5);
  assert.equal(set.data.memberDiscounts.grooming, 8.5);
  assert.equal(set.data.memberDiscounts.retail, null);
  // 保存后回显：客户详情带现行折数
  const detail = await req('GET', `/api/customers/${customerId}`, { token: staffToken });
  assert.equal(detail.data.memberDiscounts.medical, 9.5);
  assert.equal(detail.data.memberDiscounts.grooming, 8.5);
  // 9.5 填法同样生效
  const set2 = await req('POST', '/api/member/discounts', {
    token: staffToken, body: { customerId, medicalDiscountRate: 9.5 },
  });
  assert.equal(set2.data.memberDiscounts.medical, 9.5);
  // 超限明确报错且不改现行值
  const over = await req('POST', '/api/member/discounts', {
    token: staffToken, body: { customerId, medicalDiscountRate: 120 },
  });
  assert.equal(over.status, 400);
  assert.match(over.data.message || over.data.error?.message || '', /9\.5 或 95/);
  const after = await req('GET', `/api/customers/${customerId}`, { token: staffToken });
  assert.equal(after.data.memberDiscounts.medical, 9.5);
});

test('支付方式开关生效：关支付宝后后端拦截、全关拦截、日志中文、打印开关落库', async () => {
  await applyPresets(prisma, orgB.id);
  const bItems = await prisma.catalogItem.findMany({ where: { organizationId: orgB.id, useRetail: true } });
  const snackB = bItems[0];
  assert.ok(snackB, 'orgB 应有零售预置');

  // 关掉支付宝 + 处方抬头 + 关处方打印
  const saved = await req('PATCH', '/api/settings', {
    token: orgBToken,
    body: {
      storeName: '测试诊所B', phone: '022-11111111', address: '测试地址',
      receiptHeader: '测试诊所B小票', prescriptionHeader: '测试诊所B处方笺',
      paymentMethods: ['wechat', 'cash', 'stored', 'card', 'other'],
      printReceipt: true, printPrescription: false,
    },
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  assert.ok(!saved.data.settings.paymentMethods.includes('alipay'));
  assert.equal(saved.data.settings.printPrescription, false);
  assert.equal(saved.data.settings.prescriptionHeader, '测试诊所B处方笺');

  // 支付宝收款被后端拦截，报具体原因
  const blocked = await req('POST', '/api/retail/checkout', {
    token: orgBToken,
    body: { items: [{ catalogItemId: snackB.id, qty: 1 }], payment: { method: 'alipay', amountCents: snackB.priceCents }, idempotencyKey: 'pay-switch-alipay' },
  });
  assert.equal(blocked.status, 422, JSON.stringify(blocked.data));
  assert.match(blocked.data.message || blocked.data.error?.message || '', /支付宝.*已在系统设置中关闭/);

  // 微信照常收款
  const okPay = await req('POST', '/api/retail/checkout', {
    token: orgBToken,
    body: { items: [{ catalogItemId: snackB.id, qty: 1 }], payment: { method: 'wechat', amountCents: snackB.priceCents }, idempotencyKey: 'pay-switch-wechat' },
  });
  assert.equal(okPay.status, 200, JSON.stringify(okPay.data));

  // 全关拦截
  const allOff = await req('PATCH', '/api/settings', {
    token: orgBToken, body: { paymentMethods: ['stored', 'card'] },
  });
  assert.equal(allOff.status, 422);
  assert.match(allOff.data.message || allOff.data.error?.message || '', /至少保留一种收款方式/);

  // 操作日志中文可读，无英文字段串
  const audit = await req('GET', '/api/settings/audit?page=1&pageSize=20', { token: orgBToken });
  const detail = (audit.data.logs || []).map((l) => l.detail).join(' | ');
  assert.match(detail, /修改门店与打印设置：.*支付方式开关/);
  assert.doesNotMatch(detail, /receiptHeader|prescriptionHeader|paymentMethods/);
});

test('签发台：平台登录隔离、开通租户隔离、停用/到期拦截、续费、重置密码、留痕', async () => {
  await prisma.platformUser.create({
    data: { username: 'platform', displayName: '平台管理员', passwordHash: hashPassword('platform-pw') },
  });
  // 门店账号无权访问签发台（无 token 与门店 token 都拒）
  const noToken = await req('GET', '/api/platform/organizations');
  assert.equal(noToken.status, 403);
  const storeToken = await req('GET', '/api/platform/organizations', { token: adminToken });
  assert.equal(storeToken.status, 403);
  assert.match(storeToken.data.message || storeToken.data.error?.message || '', /仅限平台管理员/);
  const storeCreate = await req('POST', '/api/platform/organizations', {
    token: staffToken, body: { storeName: '越权店', contactPhone: '13799999999' },
  });
  assert.equal(storeCreate.status, 403);
  // 平台错密码拒，正确登录
  const badPlatform = await req('POST', '/api/platform/login', { body: { username: 'platform', password: 'wrong' } });
  assert.equal(badPlatform.status, 401);
  const platformLogin = await req('POST', '/api/platform/login', { body: { username: 'platform', password: 'platform-pw' } });
  assert.equal(platformLogin.status, 200, JSON.stringify(platformLogin.data));
  const pToken = platformLogin.data.token;
  // 平台 token 进不了门店接口
  const platformInStore = await req('GET', '/api/me', { token: pToken });
  assert.equal(platformInStore.status, 401);

  // 开通新客户（带预置目录、台账金额可空）
  const created = await req('POST', '/api/platform/organizations', {
    token: pToken,
    body: { storeName: '城东宠物诊所', contactName: '赵老板', contactPhone: '13788888888', withPresets: true },
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const newOrg = created.data.organization;
  assert.equal(newOrg.status, 'active');
  assert.equal(newOrg.adminUsername, '13788888888');
  assert.ok(created.data.login.initialPassword.length >= 6);
  assert.ok(new Date(newOrg.expiresAt) > new Date(Date.now() + 360 * 24 * 3600 * 1000)); // 默认 1 年
  // 同手机号重复开通被拒（登录账号全平台唯一）
  const dup = await req('POST', '/api/platform/organizations', {
    token: pToken, body: { storeName: '重复店', contactPhone: '13788888888' },
  });
  assert.equal(dup.status, 400);

  // 新租户 admin 能登录，且看不到演示店（orgA）数据：客户为空、目录只有自家预置
  const newAdminToken = await login('13788888888', created.data.login.initialPassword);
  const newCustomers = await req('GET', '/api/customers?page=1&pageSize=20', { token: newAdminToken });
  assert.equal(newCustomers.data.total, 0);
  const newCatalog = await req('GET', '/api/catalog?page=1&pageSize=50', { token: newAdminToken });
  const newItems = newCatalog.data.items || newCatalog.data.catalog || [];
  assert.ok(newItems.length > 0);
  assert.ok(newItems.every((i) => i.organizationId === newOrg.id));

  // 列表搜索 + 状态筛选
  const list = await req('GET', '/api/platform/organizations?q=城东', { token: pToken });
  assert.equal(list.data.total, 1);
  assert.equal(list.data.items[0].userCount, 1);
  assert.equal(list.data.items[0].customerCount, 0);

  // 停用：登录被明确拦截，已发 token 也失效，数据保留
  const disabled = await req('POST', `/api/platform/organizations/${newOrg.id}/disable`, { token: pToken, body: {} });
  assert.equal(disabled.data.organization.status, 'disabled');
  const loginDisabled = await req('POST', '/api/auth/login', {
    body: { username: '13788888888', password: created.data.login.initialPassword },
  });
  assert.equal(loginDisabled.status, 403);
  assert.match(loginDisabled.data.message || loginDisabled.data.error?.message || '', /已被停用/);
  const meDisabled = await req('GET', '/api/me', { token: newAdminToken });
  assert.equal(meDisabled.status, 403);
  // 恢复后可登录
  await req('POST', `/api/platform/organizations/${newOrg.id}/enable`, { token: pToken, body: {} });
  await login('13788888888', created.data.login.initialPassword);

  // 到期拦截 + 续费恢复（直接改到期日模拟到期）
  await prisma.organization.update({
    where: { id: newOrg.id },
    data: { subscriptionExpiresAt: new Date(Date.now() - 24 * 3600 * 1000) },
  });
  const loginExpired = await req('POST', '/api/auth/login', {
    body: { username: '13788888888', password: created.data.login.initialPassword },
  });
  assert.equal(loginExpired.status, 403);
  assert.match(loginExpired.data.message || loginExpired.data.error?.message || '', /订阅已于.*到期/);
  const expiredList = await req('GET', '/api/platform/organizations?status=expired', { token: pToken });
  assert.ok(expiredList.data.items.some((o) => o.id === newOrg.id));
  const renewed = await req('POST', `/api/platform/organizations/${newOrg.id}/renew`, {
    token: pToken, body: { months: 12, amountCents: 98000 },
  });
  assert.equal(renewed.data.organization.status, 'active');
  assert.equal(renewed.data.organization.amountCents, 98000);
  await login('13788888888', created.data.login.initialPassword);

  // 临期标记：到期 10 天后 status=expiring
  await prisma.organization.update({
    where: { id: newOrg.id },
    data: { subscriptionExpiresAt: new Date(Date.now() + 10 * 24 * 3600 * 1000) },
  });
  const expiringList = await req('GET', '/api/platform/organizations?status=expiring', { token: pToken });
  assert.ok(expiringList.data.items.some((o) => o.id === newOrg.id && o.status === 'expiring'));

  // 重置 admin 密码：旧密码失效、新密码可登录
  const reset = await req('POST', `/api/platform/organizations/${newOrg.id}/reset-admin-password`, { token: pToken, body: {} });
  assert.equal(reset.status, 200);
  const oldPw = await req('POST', '/api/auth/login', {
    body: { username: '13788888888', password: created.data.login.initialPassword },
  });
  assert.equal(oldPw.status, 401);
  await login('13788888888', reset.data.login.initialPassword);

  // 修改联系信息 + 留痕齐全
  const patched = await req('PATCH', `/api/platform/organizations/${newOrg.id}`, {
    token: pToken, body: { contactName: '赵老板（新）', note: '渠道：转介绍' },
  });
  assert.equal(patched.data.organization.contactName, '赵老板（新）');
  const audit = await req('GET', `/api/platform/audit-logs?organizationId=${newOrg.id}&page=1&pageSize=50`, { token: pToken });
  const actions = audit.data.items.map((l) => l.action);
  for (const a of ['开通客户', '停用客户', '恢复客户', '续费', '重置admin密码', '修改客户信息']) {
    assert.ok(actions.includes(a), `留痕缺少 ${a}: ${actions.join(',')}`);
  }
  assert.ok(audit.data.items.every((l) => l.actorName === '平台管理员'));

  // console 来源校验：生产设共享密钥后，直连平台接口拒绝，带 console 反代密钥头放行
  process.env.LITE_CONSOLE_PROXY_SECRET = 'test-console-secret';
  try {
    const direct = await req('GET', '/api/platform/organizations', { token: pToken });
    assert.equal(direct.status, 403);
    assert.match(direct.data.message || direct.data.error?.message || '', /签发台/);
    const directLogin = await req('POST', '/api/platform/login', { body: { username: 'platform', password: 'platform-pw' } });
    assert.equal(directLogin.status, 403);
    const viaConsole = await req('GET', '/api/platform/organizations', {
      token: pToken, headers: { 'X-Console-Proxy-Secret': 'test-console-secret' },
    });
    assert.equal(viaConsole.status, 200);
    const wrongSecret = await req('GET', '/api/platform/organizations', {
      token: pToken, headers: { 'X-Console-Proxy-Secret': 'wrong' },
    });
    assert.equal(wrongSecret.status, 403);
    // 门店接口不受来源校验影响
    const storeOk = await req('GET', '/api/me', { token: adminToken });
    assert.equal(storeOk.status, 200);
  } finally {
    delete process.env.LITE_CONSOLE_PROXY_SECRET;
  }
});
