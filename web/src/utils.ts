import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import timezone from 'dayjs/plugin/timezone';

dayjs.extend(utc);
dayjs.extend(timezone);
export const TZ = 'Asia/Shanghai';
export const nowBJ = () => dayjs().tz(TZ);
export const todayBJ = () => nowBJ().format('YYYY-MM-DD');
export const fmtTimeBJ = (v?: string | null, withDate = true) =>
  v ? dayjs(v).tz(TZ).format(withDate ? 'YYYY-MM-DD HH:mm' : 'HH:mm') : '—';

/** 分 -> ¥x.xx */
export const yuan = (cents?: number | null) =>
  `¥${(((cents ?? 0) as number) / 100).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const yuanNum = (cents?: number | null) => Math.round(((cents ?? 0) as number)) / 100;
export const toCents = (yuanValue?: number | null) => Math.round((yuanValue ?? 0) * 100);

/** 会员分类折扣：折数如 8.5=8.5折，空/10=无折扣。返回该行折扣金额（分），与后端同口径按行四舍五入 */
export const memberDiscountOf = (amountCents: number, rate?: number | null) =>
  (!rate || rate >= 10 || amountCents <= 0) ? 0 : amountCents - Math.round((amountCents * rate) / 10);
export const rateText = (rate?: number | null) => (rate == null || rate >= 10 ? '无折扣' : `${rate}折`);

export const PAY_METHODS: { key: string; label: string }[] = [
  { key: 'wechat', label: '微信' },
  { key: 'alipay', label: '支付宝' },
  { key: 'cash', label: '现金' },
  { key: 'stored', label: '储值余额' },
  { key: 'card', label: '次卡核销' },
  { key: 'other', label: '其他' },
];
export const payLabel = (m?: string) => PAY_METHODS.find((p) => p.key === m)?.label || m || '—';

export const SOURCE_LABEL: Record<string, string> = {
  visit: '接诊', grooming: '洗护', retail: '零售', member: '储值/次卡',
};
export const ORDER_STATUS: Record<string, { text: string; color: string }> = {
  unpaid: { text: '待收款', color: 'orange' },
  partial: { text: '部分付款', color: 'gold' },
  paid: { text: '已收款', color: 'green' },
  held: { text: '挂单', color: 'default' },
  refunded: { text: '已退款', color: 'red' },
  cancelled: { text: '已取消', color: 'default' },
};
export const VISIT_STATUS: Record<string, { text: string; color: string }> = {
  waiting: { text: '待接诊', color: 'orange' },
  in_progress: { text: '接诊中', color: 'blue' },
  unpaid: { text: '待收款', color: 'gold' },
  done: { text: '已完成', color: 'green' },
  cancelled: { text: '已取消', color: 'default' },
};
export const GROOM_STATUS: Record<string, { text: string; color: string }> = {
  waiting: { text: '待洗', color: 'orange' },
  doing: { text: '洗护中', color: 'blue' },
  done: { text: '洗完', color: 'green' },
  cancelled: { text: '已取消', color: 'default' },
};
/** 物种：后端种子是 dog/cat，新建档是犬/猫，显示统一中文 */
export const speciesLabel = (s?: string | null) =>
  ({ dog: '犬', cat: '猫', other: '其他' } as Record<string, string>)[(s || '').toLowerCase()] || s || '';

export const KIND_LABEL: Record<string, string> = {
  drug: '药品', service: '处置/项目', package: '次卡套餐', product: '商品',
};
export const useLabel = (item: { useMedical?: boolean; useGrooming?: boolean; useRetail?: boolean }) => {
  const parts: string[] = [];
  if (item.useMedical) parts.push('医疗');
  if (item.useGrooming) parts.push('洗护');
  if (item.useRetail) parts.push('商品');
  return parts.join(' + ') || '未设用途';
};

export const trimNum = (n: number) => (Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100));

export const errMsg = (e: unknown) => (e instanceof Error ? e.message : '操作失败，请重试。');

export interface Vitals { weightKg?: number | null; tempC?: number | null; heartRate?: number | null; respRate?: number | null; spo2?: number | null; bpSystolic?: number | null; bpDiastolic?: number | null }
export const vitalsText = (v?: Vitals | null) => {
  if (!v) return '';
  const parts: string[] = [];
  if (v.weightKg != null) parts.push(`体重 ${v.weightKg}kg`);
  if (v.tempC != null) parts.push(`体温 ${v.tempC}℃`);
  if (v.heartRate != null) parts.push(`心率 ${v.heartRate}次/分`);
  if (v.respRate != null) parts.push(`呼吸 ${v.respRate}次/分`);
  if (v.spo2 != null) parts.push(`血氧 ${v.spo2}%`);
  if (v.bpSystolic != null || v.bpDiastolic != null) parts.push(`血压 ${v.bpSystolic ?? '—'}/${v.bpDiastolic ?? '—'}mmHg`);
  return parts.join(' · ');
};
/** 异常只温和提示不拦截（犬猫粗略参考，幼年/紧张时可偏高） */
export const vitalsHints = (v: Vitals) => {
  const hints: string[] = [];
  if (v.tempC != null && (v.tempC < 37.5 || v.tempC > 39.5)) hints.push(`体温 ${v.tempC}℃ 偏${v.tempC > 39.5 ? '高' : '低'}，请结合临床判断`);
  if (v.heartRate != null && (v.heartRate < 60 || v.heartRate > 180)) hints.push(`心率 ${v.heartRate}次/分 偏${v.heartRate > 180 ? '快' : '慢'}，紧张时也会升高`);
  if (v.respRate != null && (v.respRate < 10 || v.respRate > 40)) hints.push(`呼吸 ${v.respRate}次/分 偏${v.respRate > 40 ? '快' : '慢'}`);
  if (v.spo2 != null && v.spo2 < 95) hints.push(`血氧 ${v.spo2}% 偏低，请复核探头位置`);
  if (v.bpSystolic != null && (v.bpSystolic < 90 || v.bpSystolic > 160)) hints.push(`收缩压 ${v.bpSystolic}mmHg 偏${v.bpSystolic > 160 ? '高' : '低'}`);
  return hints;
};
