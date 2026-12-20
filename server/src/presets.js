// 开业预置目录（虚构通用项目，价格为示例，店里自行改）。presetKey 保证幂等。
// kind: drug|service|package|product；uses 可多选。
const PRESETS = [
  // 医疗：处置/检查（service 不扣库存）
  { presetKey: 'exam', name: '门诊诊查', kind: 'service', unit: '次', priceCents: 5000, uses: ['medical'] },
  { presetKey: 'injection', name: '注射处置', kind: 'service', unit: '次', priceCents: 2000, uses: ['medical'] },
  { presetKey: 'iv-drip', name: '输液处置', kind: 'service', unit: '次', priceCents: 8000, uses: ['medical'] },
  { presetKey: 'blood-routine', name: '血常规', kind: 'service', unit: '项', priceCents: 8000, uses: ['medical'] },
  { presetKey: 'biochem', name: '生化检查', kind: 'service', unit: '项', priceCents: 20000, uses: ['medical'] },
  { presetKey: 'xray', name: 'X光检查', kind: 'service', unit: '张', priceCents: 12000, uses: ['medical'] },
  { presetKey: 'vaccine', name: '疫苗接种', kind: 'service', unit: '针', priceCents: 12000, uses: ['medical'] },
  { presetKey: 'deworm-service', name: '体内驱虫处置', kind: 'service', unit: '次', priceCents: 3000, uses: ['medical'] },
  // 医疗：药品（扣库存）
  { presetKey: 'amoxicillin', name: '阿莫西林片', kind: 'drug', unit: '片', priceCents: 300, stockQty: 200, uses: ['medical'], dosePerKg: 1, doseUnitText: '片/kg/次' },
  { presetKey: 'meloxicam', name: '美洛昔康片', kind: 'drug', unit: '片', priceCents: 800, stockQty: 100, uses: ['medical'], dosePerKg: 0.1, doseUnitText: '片/kg/次' },
  { presetKey: 'probiotic', name: '益生菌粉', kind: 'drug', unit: '袋', priceCents: 1500, stockQty: 60, uses: ['medical', 'retail'], barcode: '6900000000011' },
  { presetKey: 'deworm-drop', name: '体外驱虫滴剂', kind: 'drug', unit: '支', priceCents: 6800, stockQty: 40, uses: ['medical', 'retail'], barcode: '6900000000028' },
  { presetKey: 'eye-drops', name: '宠物滴眼液', kind: 'drug', unit: '瓶', priceCents: 3500, stockQty: 30, uses: ['medical', 'retail'], barcode: '6900000000035' },
  { presetKey: 'saline', name: '生理盐水 250ml', kind: 'drug', unit: '瓶', priceCents: 1200, stockQty: 50, uses: ['medical'] },
  // 洗护
  { presetKey: 'bath-small', name: '洗澡（小型犬）', kind: 'service', unit: '次', priceCents: 6000, uses: ['grooming'] },
  { presetKey: 'bath-cat', name: '洗澡（猫）', kind: 'service', unit: '次', priceCents: 8000, uses: ['grooming'] },
  { presetKey: 'haircut', name: '美容修剪', kind: 'service', unit: '次', priceCents: 12000, uses: ['grooming'] },
  { presetKey: 'nail', name: '剪指甲', kind: 'service', unit: '次', priceCents: 2000, uses: ['grooming'] },
  { presetKey: 'bath-card-10', name: '洗澡次卡（10次）', kind: 'package', unit: '张', priceCents: 48000, cardTimes: 10, uses: ['grooming'] },
  { presetKey: 'bath-card-5', name: '洗澡次卡（5次）', kind: 'package', unit: '张', priceCents: 26000, cardTimes: 5, uses: ['grooming'] },
  // 零售
  { presetKey: 'shampoo', name: '宠物香波 500ml', kind: 'product', unit: '瓶', priceCents: 4500, stockQty: 24, uses: ['grooming', 'retail'], barcode: '6900000000042' },
  { presetKey: 'dog-food', name: '犬粮 2kg', kind: 'product', unit: '袋', priceCents: 12800, stockQty: 20, uses: ['retail'], barcode: '6900000000059' },
  { presetKey: 'cat-food', name: '猫粮 2kg', kind: 'product', unit: '袋', priceCents: 11800, stockQty: 20, uses: ['retail'], barcode: '6900000000066' },
  { presetKey: 'cat-litter', name: '猫砂 5kg', kind: 'product', unit: '袋', priceCents: 3900, stockQty: 30, uses: ['retail'], barcode: '6900000000073' },
  { presetKey: 'snack', name: '宠物零食', kind: 'product', unit: '袋', priceCents: 2500, stockQty: 50, uses: ['retail'], barcode: '6900000000080' },
];

function presetToData(orgId, p) {
  return {
    organizationId: orgId,
    name: p.name,
    kind: p.kind,
    unit: p.unit,
    priceCents: p.priceCents,
    stockQty: p.stockQty || 0,
    barcode: p.barcode || null,
    useMedical: p.uses.includes('medical'),
    useGrooming: p.uses.includes('grooming'),
    useRetail: p.uses.includes('retail'),
    cardTimes: p.cardTimes || null,
    dosePerKg: p.dosePerKg || null,
    doseUnitText: p.doseUnitText || '',
    presetKey: p.presetKey,
  };
}

// 幂等预置：已存在的 presetKey 跳过（不覆盖店里改过的价格/库存）
async function applyPresets(prisma, orgId) {
  let created = 0;
  let skipped = 0;
  for (const p of PRESETS) {
    const existing = await prisma.catalogItem.findFirst({ where: { organizationId: orgId, presetKey: p.presetKey } });
    if (existing) { skipped++; continue; }
    await prisma.catalogItem.create({ data: presetToData(orgId, p) });
    created++;
  }
  return { created, skipped, total: PRESETS.length };
}

module.exports = { PRESETS, presetToData, applyPresets };
