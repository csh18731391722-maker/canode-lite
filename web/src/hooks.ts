import { useEffect, useRef } from 'react';
import { useApp, PageKey } from './store';

/**
 * 保活页（接诊/洗护/零售）切回自动刷新：
 * 切菜单回来、窗口重新获得焦点、标签页从后台切回时，静默刷新列表类数据，
 * 避免看到别人刚改过的旧数。刷新函数只许动列表，绝不覆盖正在写的草稿/购物车。
 * 首次挂载不触发（页面自己已有初始加载）；最小间隔去重，focus 与切菜单撞一起只刷一次。
 */
export function useRevisitRefresh(pageKey: PageKey, refresh: () => void, minIntervalMs = 5000): void {
  const { page } = useApp();
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const lastRef = useRef(0);
  const wasActiveRef = useRef(false);

  useEffect(() => {
    const active = page === pageKey;
    if (active && !wasActiveRef.current) {
      // 从别的菜单切回来（首次进入时 wasActive 也是 false，但那时页面刚挂载自带加载，
      // 用时间戳挡掉：挂载后 minInterval 内不重复刷）
      const now = Date.now();
      if (lastRef.current !== 0 && now - lastRef.current >= minIntervalMs) {
        lastRef.current = now;
        refreshRef.current();
      } else if (lastRef.current === 0) {
        lastRef.current = now;
      }
    }
    wasActiveRef.current = active;
  }, [page, pageKey, minIntervalMs]);

  useEffect(() => {
    const maybeRefresh = () => {
      if (document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now - lastRef.current < minIntervalMs) return;
      lastRef.current = now;
      refreshRef.current();
    };
    const onFocus = () => { if (wasActiveRef.current) maybeRefresh(); };
    const onVisible = () => { if (wasActiveRef.current) maybeRefresh(); };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [minIntervalMs]);
}
