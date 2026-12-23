// 未保存草稿存浏览器：刷新页面、关掉浏览器重开，写一半的处方/购物车还在。
// key 带组织+账号标识，同一台电脑换账号登录不会串到别人的草稿；
// 退出登录时 clearAllDrafts 全清。草稿只存业务表单内容，不存任何登录凭据。

const PREFIX = 'canode_lite_draft:';
const MAX_AGE_MS = 7 * 24 * 3600 * 1000; // 超过 7 天的草稿视为过期，不再恢复

export interface DraftScope {
  orgId?: string | null;
  userId?: string | null;
}

function keyOf(scope: DraftScope, kind: string, id?: string): string | null {
  if (!scope.orgId || !scope.userId) return null;
  return `${PREFIX}${scope.orgId}:${scope.userId}:${kind}${id ? `:${id}` : ''}`;
}

export function saveDraft(scope: DraftScope, kind: string, id: string | undefined, data: unknown): void {
  const k = keyOf(scope, kind, id);
  if (!k) return;
  try {
    localStorage.setItem(k, JSON.stringify({ savedAt: Date.now(), data }));
  } catch { /* 存储满/被禁用时静默放弃，不挡业务 */ }
}

export function loadDraft<T>(scope: DraftScope, kind: string, id?: string): T | null {
  const k = keyOf(scope, kind, id);
  if (!k) return null;
  try {
    const raw = localStorage.getItem(k);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { savedAt?: number; data?: T };
    if (!parsed || typeof parsed.savedAt !== 'number' || Date.now() - parsed.savedAt > MAX_AGE_MS) {
      localStorage.removeItem(k);
      return null;
    }
    return (parsed.data ?? null) as T | null;
  } catch {
    return null;
  }
}

export function clearDraft(scope: DraftScope, kind: string, id?: string): void {
  const k = keyOf(scope, kind, id);
  if (!k) return;
  try { localStorage.removeItem(k); } catch { /* ignore */ }
}

/** 退出登录/被踢下线时清掉本机全部草稿，防下一个账号看到上一账号未保存内容 */
export function clearAllDrafts(): void {
  try {
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k && k.startsWith(PREFIX)) keys.push(k);
    }
    keys.forEach((k) => localStorage.removeItem(k));
  } catch { /* ignore */ }
}
