// 种子：虚构演示组织「阳光宠物诊所」。口令从环境变量读，不写死进仓库：
//   SEED_ADMIN_PASSWORD（必填） SEED_STAFF_PASSWORD（可选，默认同 admin）
// 幂等：组织/账号/预置目录/演示单据重复执行不重复建。
const { prisma } = require('../src/db');
const { hashPassword } = require('../src/auth');
const { applyPresets } = require('../src/presets');

async function main() {
  const adminPassword = process.env.SEED_ADMIN_PASSWORD;
  if (!adminPassword) {
    console.error('缺少环境变量 SEED_ADMIN_PASSWORD，种子中止（口令不写死进仓库）');
    process.exit(1);
  }
  const staffPassword = process.env.SEED_STAFF_PASSWORD || adminPassword;

  let org = await prisma.organization.findUnique({ where: { slug: 'demo-sunshine' } });
  if (!org) {
    org = await prisma.organization.create({
      data: {
        slug: 'demo-sunshine', name: '阳光宠物诊所', phone: '022-00000000',
        address: '演示地址 1 号', receiptHeader: '阳光宠物诊所', prescriptionHeader: '阳光宠物诊所处方笺',
        subscriptionPlan: 'lite', subscriptionExpiresAt: new Date(Date.now() + 365 * 24 * 3600 * 1000),
      },
    });
  }
  const orgId = org.id;

  const accounts = [
    { username: 'admin', displayName: '店长', role: 'admin', password: adminPassword },
    { username: '13800000001', displayName: '前台小李', role: 'staff', password: staffPassword },
    { username: '13800000002', displayName: '美容师小王', role: 'staff', password: staffPassword },
  ];
  for (const a of accounts) {
    const existing = await prisma.user.findFirst({ where: { organizationId: orgId, username: a.username } });
    if (!existing) {
      await prisma.user.create({
        data: { organizationId: orgId, username: a.username, displayName: a.displayName, role: a.role, passwordHash: hashPassword(a.password) },
      });
    }
  }

  const presetResult = await applyPresets(prisma, orgId);
  console.log('presets:', presetResult);

  const existingCustomers = await prisma.customer.count({ where: { organizationId: orgId } });
  if (existingCustomers > 0) {
    console.log('演示客户已存在，跳过演示单据。组织:', org.name, '账号: admin / 13800000001 / 13800000002');
    return;
  }

  const item = async (presetKey) => prisma.catalogItem.findFirst({ where: { organizationId: orgId, presetKey } });
  const [exam, amox, bathSmall, bathCard10, dogFood, dewormDrop] = await Promise.all([
    item('exam'), item('amoxicillin'), item('bath-small'), item('bath-card-10'), item('dog-food'), item('deworm-drop'),
  ]);

  const c1 = await prisma.customer.create({ data: { organizationId: orgId, name: '张演示', phone: '13900000001' } });
  const c2 = await prisma.customer.create({ data: { organizationId: orgId, name: '李演示', phone: '13900000002' } });
  const c3 = await prisma.customer.create({ data: { organizationId: orgId, name: '王演示', phone: '13900000003' } });
  const p1 = await prisma.pet.create({ data: { organizationId: orgId, customerId: c1.id, name: '豆豆', species: 'dog', breed: '泰迪', weightKg: 4.2 } });
  const p2 = await prisma.pet.create({ data: { organizationId: orgId, customerId: c1.id, name: '咪咪', species: 'cat', breed: '英短', weightKg: 3.8 } });
  const p3 = await prisma.pet.create({ data: { organizationId: orgId, customerId: c2.id, name: '旺财', species: 'dog', breed: '金毛', weightKg: 26 } });
  const p4 = await prisma.pet.create({ data: { organizationId: orgId, customerId: c3.id, name: '团团', species: 'cat', breed: '布偶', weightKg: 4.5, allergyNote: '对鸡肉过敏（演示）' } });

  const now = new Date();
  const yesterday = new Date(now.getTime() - 24 * 3600 * 1000);

  async function paidOrder({ source, customerId, petId, visitId, groomingId, items, method, at, note }) {
    const total = items.reduce((s, i) => s + i.amountCents, 0);
    const order = await prisma.order.create({
      data: {
        organizationId: orgId, source, status: 'paid', customerId, petId: petId || null,
        visitId: visitId || null, groomingId: groomingId || null,
        totalCents: total, paidCents: total, paidAt: at, createdAt: at, note: note || '',
      },
    });
    for (let i = 0; i < items.length; i++) {
      await prisma.orderItem.create({ data: { organizationId: orgId, orderId: order.id, sortOrder: i, ...items[i] } });
    }
    await prisma.payment.create({
      data: { organizationId: orgId, orderId: order.id, method, amountCents: total, kind: 'pay', createdAt: at },
    });
    return order;
  }

  // 历史就诊（已完成，昨日）：诊查 + 阿莫西林，已发药扣库存
  const visit1 = await prisma.visit.create({
    data: {
      organizationId: orgId, petId: p1.id, customerId: c1.id, status: 'done',
      chiefComplaint: '咳嗽两天（演示）', diagnosis: '上呼吸道感染（演示）', advice: '按时吃药，一周后复诊',
      weightKg: 4.2, createdAt: yesterday,
    },
  });
  await prisma.visitItem.createMany({
    data: [
      { organizationId: orgId, visitId: visit1.id, catalogItemId: exam.id, name: exam.name, unit: exam.unit, priceCents: exam.priceCents, qty: 1, amountCents: exam.priceCents, dispensed: true, sortOrder: 0 },
      { organizationId: orgId, visitId: visit1.id, catalogItemId: amox.id, name: amox.name, unit: amox.unit, priceCents: amox.priceCents, qty: 10, amountCents: amox.priceCents * 10, doseText: '每日2次，每次1片，连用5天', dispensed: true, sortOrder: 1 },
    ],
  });
  const order1 = await paidOrder({
    source: 'visit', customerId: c1.id, petId: p1.id, visitId: visit1.id, method: 'wechat', at: yesterday,
    items: [
      { catalogItemId: exam.id, name: exam.name, unit: exam.unit, priceCents: exam.priceCents, qty: 1, amountCents: exam.priceCents },
      { catalogItemId: amox.id, name: amox.name, unit: amox.unit, priceCents: amox.priceCents, qty: 10, amountCents: amox.priceCents * 10 },
    ],
  });
  await prisma.visit.update({ where: { id: visit1.id }, data: { orderId: order1.id } });
  await prisma.catalogItem.update({ where: { id: amox.id }, data: { stockQty: amox.stockQty - 10 } });
  await prisma.stockMovement.create({ data: { organizationId: orgId, catalogItemId: amox.id, deltaQty: -10, reason: 'dispense', refId: visit1.id, createdAt: yesterday } });

  // 储值充值（今日）：本金 1000 元赠 100 元
  const recharge = await paidOrder({
    source: 'member', customerId: c1.id, method: 'wechat', at: now,
    items: [{ catalogItemId: null, name: '储值充值（赠 100.00 元）', unit: '次', priceCents: 100000, qty: 1, amountCents: 100000 }],
  });
  await prisma.storedValueAccount.create({
    data: { organizationId: orgId, customerId: c1.id, principalCents: 100000, giftCents: 10000 },
  });
  await prisma.storedValueTxn.create({
    data: { organizationId: orgId, customerId: c1.id, type: 'recharge', principalDelta: 100000, giftDelta: 10000, orderId: recharge.id },
  });

  // 次卡售卡（今日）+ 洗护已完成一单（核销 1 次）
  const cardOrder = await paidOrder({
    source: 'member', customerId: c2.id, method: 'alipay', at: now,
    items: [{ catalogItemId: bathCard10.id, name: bathCard10.name, unit: bathCard10.unit, priceCents: bathCard10.priceCents, qty: 1, amountCents: bathCard10.priceCents }],
  });
  const card = await prisma.cardAccount.create({
    data: {
      organizationId: orgId, customerId: c2.id, packageItemId: bathCard10.id, name: bathCard10.name,
      totalTimes: 10, remainingTimes: 9, orderId: cardOrder.id,
    },
  });
  const grooming1 = await prisma.groomingOrder.create({
    data: { organizationId: orgId, petId: p3.id, customerId: c2.id, status: 'done', createdAt: now },
  });
  await prisma.groomingItem.create({
    data: {
      organizationId: orgId, groomingId: grooming1.id, catalogItemId: bathSmall.id, name: bathSmall.name,
      unit: bathSmall.unit, priceCents: bathSmall.priceCents, qty: 1, amountCents: bathSmall.priceCents, redeemed: true,
    },
  });
  const groomingOrder = await prisma.order.create({
    data: {
      organizationId: orgId, source: 'grooming', status: 'paid', customerId: c2.id, petId: p3.id, groomingId: grooming1.id,
      totalCents: bathSmall.priceCents, cardCoveredCents: bathSmall.priceCents, paidAt: now, createdAt: now,
    },
  });
  await prisma.orderItem.create({
    data: { organizationId: orgId, orderId: groomingOrder.id, catalogItemId: bathSmall.id, name: bathSmall.name, unit: bathSmall.unit, priceCents: bathSmall.priceCents, qty: 1, amountCents: bathSmall.priceCents },
  });
  await prisma.groomingOrder.update({ where: { id: grooming1.id }, data: { orderId: groomingOrder.id } });
  await prisma.cardRedemption.create({
    data: { organizationId: orgId, cardAccountId: card.id, customerId: c2.id, groomingId: grooming1.id, orderId: groomingOrder.id, times: 1, amountCents: bathSmall.priceCents },
  });

  // 零售一单（今日）：犬粮 + 驱虫滴剂（多用途条目）
  await paidOrder({
    source: 'retail', customerId: c3.id, method: 'cash', at: now,
    items: [
      { catalogItemId: dogFood.id, name: dogFood.name, unit: dogFood.unit, priceCents: dogFood.priceCents, qty: 1, amountCents: dogFood.priceCents },
      { catalogItemId: dewormDrop.id, name: dewormDrop.name, unit: dewormDrop.unit, priceCents: dewormDrop.priceCents, qty: 1, amountCents: dewormDrop.priceCents },
    ],
  });
  await prisma.catalogItem.update({ where: { id: dogFood.id }, data: { stockQty: dogFood.stockQty - 1 } });
  await prisma.catalogItem.update({ where: { id: dewormDrop.id }, data: { stockQty: dewormDrop.stockQty - 1 } });

  // 待接诊一单 + 待收款一单：打开工作台就能看到状态条
  await prisma.visit.create({
    data: { organizationId: orgId, petId: p2.id, customerId: c1.id, status: 'waiting', chiefComplaint: '打喷嚏（演示）', weightKg: 3.8 },
  });
  const grooming2 = await prisma.groomingOrder.create({
    data: { organizationId: orgId, petId: p4.id, customerId: c3.id, status: 'doing' },
  });
  await prisma.groomingItem.create({
    data: {
      organizationId: orgId, groomingId: grooming2.id, catalogItemId: bathSmall.id, name: '洗澡（猫）',
      unit: '次', priceCents: 8000, qty: 1, amountCents: 8000,
    },
  });

  console.log('种子完成：阳光宠物诊所 / admin / 13800000001 / 13800000002（口令为环境变量注入值）');
  console.log('演示数据：3 客户 4 宠物、储值/次卡、历史就诊/洗护/零售单、1 待接诊、1 洗护进行中');
}

main()
  .catch((e) => { console.error(e); process.exit(1); })
  .finally(() => prisma.$disconnect());
