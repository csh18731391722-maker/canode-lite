const TOKEN_KEY = 'canode_lite_token';
const SETTINGS_TOKEN_KEY = 'canode_lite_settings_token';

export const getToken = () => localStorage.getItem(TOKEN_KEY) || '';
export const setToken = (t: string) => (t ? localStorage.setItem(TOKEN_KEY, t) : localStorage.removeItem(TOKEN_KEY));
export const getSettingsToken = () => sessionStorage.getItem(SETTINGS_TOKEN_KEY) || '';
export const setSettingsToken = (t: string) =>
  t ? sessionStorage.setItem(SETTINGS_TOKEN_KEY, t) : sessionStorage.removeItem(SETTINGS_TOKEN_KEY);

export class ApiError extends Error {
  status: number;
  code?: string;
  data?: unknown;
  constructor(message: string, status: number, code?: string, data?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

let onUnauthorized: ((message?: string, code?: string) => void) | null = null;
export const setUnauthorizedHandler = (fn: (message?: string, code?: string) => void) => { onUnauthorized = fn; };

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const token = getToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  const st = getSettingsToken();
  if (st && path.startsWith('/settings')) headers['X-Settings-Token'] = st;
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError('连不上服务器，请检查网络后重试（后端服务可能未启动）。', 0, 'NETWORK');
  }
  const text = await res.text();
  let data: unknown = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    const err = (data as { error?: { code?: string; message?: string } })?.error;
    const message = err?.message || (typeof data === 'string' && data ? data : `请求失败（${res.status}），请稍后重试。`);
    if (res.status === 401 && !path.startsWith('/auth/login') && !path.startsWith('/settings/unlock')) {
      setToken('');
      setSettingsToken('');
      // 被其他设备登录踢下线：把提示带到登录页展示
      if (err?.code === 'SESSION_KICKED') sessionStorage.setItem('canode_lite_kicked_notice', message);
      onUnauthorized?.(message, err?.code);
    }
    throw new ApiError(message, res.status, err?.code, data);
  }
  return data as T;
}

export const api = {
  get: <T>(path: string) => request<T>('GET', path),
  post: <T>(path: string, body?: unknown) => request<T>('POST', path, body ?? {}),
  patch: <T>(path: string, body?: unknown) => request<T>('PATCH', path, body ?? {}),
  del: <T>(path: string) => request<T>('DELETE', path),
};

// ---------- 签发台（平台管理员，token 与门店登录完全隔离，存 sessionStorage） ----------
const PLATFORM_TOKEN_KEY = 'canode_lite_platform_token';
export const getPlatformToken = () => sessionStorage.getItem(PLATFORM_TOKEN_KEY) || '';
export const setPlatformToken = (t: string) =>
  t ? sessionStorage.setItem(PLATFORM_TOKEN_KEY, t) : sessionStorage.removeItem(PLATFORM_TOKEN_KEY);

async function platformRequest<T>(method: string, path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const token = getPlatformToken();
  if (token) headers.Authorization = `Bearer ${token}`;
  let res: Response;
  try {
    res = await fetch(`/api/platform${path}`, {
      method, headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError('连不上服务器，请检查网络后重试。', 0, 'NETWORK');
  }
  const text = await res.text();
  let data: unknown = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    const err = (data as { error?: { code?: string; message?: string } })?.error;
    if (res.status === 401) setPlatformToken('');
    throw new ApiError(err?.message || `请求失败（${res.status}），请稍后重试。`, res.status, err?.code, data);
  }
  return data as T;
}

export const platformApi = {
  get: <T>(path: string) => platformRequest<T>('GET', path),
  post: <T>(path: string, body?: unknown) => platformRequest<T>('POST', path, body ?? {}),
  patch: <T>(path: string, body?: unknown) => platformRequest<T>('PATCH', path, body ?? {}),
};

export const idemKey = () =>
  (crypto as Crypto & { randomUUID?: () => string }).randomUUID?.() ||
  `k-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

// 稳定幂等键：一次业务会话（一次收款/退款/充值/进货）一个键。
// 请求在服务器成功但响应丢失、或报错后重试，复用同一键，后端回放首次结果不重复执行；
// 每次点击现生成新键等于没有防重。键存 sessionStorage，页面切换/刷新后重试仍是同一键；
// 成功后 resetIdemKey 换新，退出登录 sessionStorage.clear() 一并清掉。
const IDEM_PREFIX = 'canode_lite_idem:';

export function stableIdemKey(scope: string): string {
  try {
    const existing = sessionStorage.getItem(IDEM_PREFIX + scope);
    if (existing) return existing;
    const k = idemKey();
    sessionStorage.setItem(IDEM_PREFIX + scope, k);
    return k;
  } catch {
    return idemKey();
  }
}

export function resetIdemKey(scope: string): void {
  try { sessionStorage.removeItem(IDEM_PREFIX + scope); } catch { /* ignore */ }
}

/** 后端列表接口返回 {items/customers/visits/orders/grooming/users/logs/purchases/results}，统一成数组 */
export function asList<T>(data: unknown): T[] {
  if (Array.isArray(data)) return data as T[];
  if (data && typeof data === 'object') {
    const o = data as Record<string, unknown>;
    for (const k of ['items', 'customers', 'visits', 'orders', 'grooming', 'users', 'logs', 'purchases', 'list', 'data', 'results', 'rows']) {
      if (Array.isArray(o[k])) return o[k] as T[];
    }
  }
  return [];
}

/** 后端单体接口返回 {visit/customer/item/grooming/order/settings} 包装，拆出实体本身 */
export function unwrap<T>(data: unknown, ...keys: string[]): T {
  if (data && typeof data === 'object') {
    const o = data as Record<string, unknown>;
    for (const k of keys) {
      if (o[k] && typeof o[k] === 'object') return o[k] as T;
    }
  }
  return data as T;
}

/**
 * 客户详情接口形状：{customer, pets, storedValue{principalCents,giftCents}, cards, history}
 * 归一成页面用的 Customer（name/phone/pets/cards/storedBalanceCents 同层）。
 */
export function normalizeCustomer<T extends Record<string, unknown>>(data: unknown): T {
  if (!data || typeof data !== 'object') return data as T;
  const o = data as Record<string, unknown>;
  const base = (o.customer && typeof o.customer === 'object')
    ? { ...(o.customer as Record<string, unknown>) }
    : { ...o };
  if (Array.isArray(o.pets)) base.pets = o.pets;
  if (Array.isArray(o.cards)) base.cards = o.cards;
  if (Array.isArray(o.history)) base.history = o.history;
  // 历史分页总数/累计消费在响应顶层，不带上会恒为 0、分页器永不出现
  if (typeof o.historyTotal === 'number') base.historyTotal = o.historyTotal;
  if (typeof o.totalSpentCents === 'number') base.totalSpentCents = o.totalSpentCents;
  const sv = o.storedValue as Record<string, unknown> | undefined;
  if (sv && typeof sv === 'object') {
    const principal = typeof sv.principalCents === 'number' ? sv.principalCents : 0;
    const gift = typeof sv.giftCents === 'number' ? sv.giftCents : 0;
    base.storedPrincipalCents = principal;
    base.storedGiftCents = gift;
    base.storedBalanceCents = principal + gift;
    base.memberDiscounts = {
      medical: (sv.medicalDiscountRate as number | null) ?? null,
      grooming: (sv.groomingDiscountRate as number | null) ?? null,
      retail: (sv.retailDiscountRate as number | null) ?? null,
    };
  }
  if (o.memberDiscounts && typeof o.memberDiscounts === 'object') base.memberDiscounts = o.memberDiscounts;
  return base as T;
}
