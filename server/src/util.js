class ApiError extends Error {
  constructor(status, code, message, extra) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra || {};
  }
}

const bad = (msg) => new ApiError(400, 'BAD_REQUEST', msg);
const notFound = (msg = '记录不存在') => new ApiError(404, 'NOT_FOUND', msg);
const unprocessable = (code, msg, extra) => new ApiError(422, code, msg, extra);

function intCents(v, field) {
  const n = Number(v);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) throw bad(`${field} 必须是非负整数（分）`);
  return n;
}

// 字段长度上限与 MySQL 列宽一致（本地 SQLite 不限长，靠这里统一口径，超限报具体原因）
const LIMITS = {
  storeName: 255, address: 500, phone: 50,
  customerName: 255, petName: 255, breed: 255,
  itemName: 500, unit: 50, barcode: 100, supplier: 500,
  username: 100, displayName: 100, doseUnitText: 100,
};
function checkLen(value, label, max) {
  if (value == null) return value;
  const str = String(value);
  if (str.length > max) throw bad(`${label}太长了：最多 ${max} 个字，当前 ${str.length} 个字，请缩短后再保存`);
  return str;
}

function qtyNum(v, field = 'qty') {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw bad(`${field} 必须大于 0`);
  return n;
}

// 北京时间某日 [start,end) 的 UTC 区间
function beijingDayRange(dateStr) {
  const d = dateStr || beijingToday();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw bad('date 格式应为 YYYY-MM-DD');
  const start = new Date(`${d}T00:00:00+08:00`);
  const end = new Date(start.getTime() + 24 * 3600 * 1000);
  return { start, end, date: d };
}

function beijingToday() {
  const now = new Date(Date.now() + 8 * 3600 * 1000);
  return now.toISOString().slice(0, 10);
}

const PAYMENT_METHODS = ['wechat', 'alipay', 'cash', 'stored', 'card', 'other'];
const USE_LABEL = { medical: '医疗', grooming: '洗护', retail: '零售' };

function usesOf(item) {
  const uses = [];
  if (item.useMedical) uses.push('medical');
  if (item.useGrooming) uses.push('grooming');
  if (item.useRetail) uses.push('retail');
  return uses;
}

function usesLabel(item) {
  const uses = usesOf(item);
  return uses.length ? uses.map((u) => USE_LABEL[u]).join('、') : '未设置用途';
}

// 服务端分页参数：page 从 1 起，pageSize 默认 20、上限 100（历史/流水类传 50）
function parsePage(query, defaultSize = 20) {
  const page = Math.max(1, Math.floor(Number(query.page)) || 1);
  const pageSize = Math.min(100, Math.max(1, Math.floor(Number(query.pageSize)) || defaultSize));
  return { page, pageSize, skip: (page - 1) * pageSize, take: pageSize };
}

module.exports = { ApiError, bad, notFound, unprocessable, intCents, qtyNum, LIMITS, checkLen, beijingDayRange, beijingToday, PAYMENT_METHODS, USE_LABEL, usesOf, usesLabel, parsePage };
