import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { api, setToken, setUnauthorizedHandler } from './api';
import { clearAllDrafts } from './drafts';
import type { Dashboard, Organization, User } from './types';

export type PageKey = 'home' | 'visit' | 'cashier' | 'grooming' | 'retail' | 'inventory' | 'customers' | 'settings';

export interface NavParams {
  visitId?: string;
  petId?: string;
  customerId?: string;
  inventoryTab?: string;
  openPurchase?: boolean;
  openMember?: 'recharge' | 'card';
  [k: string]: unknown;
}

interface AppState {
  user: User | null;
  org: Organization | null;
  page: PageKey;
  params: NavParams;
  nav: (page: PageKey, params?: NavParams) => void;
  dashboard: Dashboard;
  refreshDashboard: () => void;
  login: (token: string, user: User, org: Organization | null) => void;
  logout: () => void;
  storeName: string;
  authNotice: string;
  setOrg: (o: Organization | null) => void;
}

const Ctx = createContext<AppState>(null as unknown as AppState);
export const useApp = () => useContext(Ctx);

const num = (...vals: unknown[]) => {
  for (const v of vals) if (typeof v === 'number' && Number.isFinite(v)) return v;
  return 0;
};

export function normalizeDashboard(raw: Record<string, unknown>): Dashboard {
  const counts = (raw.counts || {}) as Record<string, unknown>;
  return {
    waitingVisits: num(raw.waitingVisits, raw.waiting, raw.pendingVisits, counts.waitingVisits, counts.waiting),
    unpaidOrders: num(raw.unpaidOrders, raw.unpaid, raw.pendingPayment, counts.unpaidOrders, counts.unpaid),
    groomingToday: num(raw.groomingToday, raw.grooming, counts.groomingToday),
    raw,
  };
}

export function AppProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [org, setOrg] = useState<Organization | null>(null);
  const [page, setPage] = useState<PageKey>('home');
  const [params, setParams] = useState<NavParams>({});
  const [authNotice, setAuthNotice] = useState('');
  const [dashboard, setDashboard] = useState<Dashboard>({ waitingVisits: 0, unpaidOrders: 0, groomingToday: 0, raw: {} });
  const timer = useRef<number | undefined>(undefined);

  const refreshDashboard = useCallback(() => {
    api.get<Record<string, unknown>>('/dashboard')
      .then((d) => setDashboard(normalizeDashboard(d || {})))
      .catch(() => { /* 顶部计数失败不打扰主流程 */ });
  }, []);

  const nav = useCallback((p: PageKey, prm: NavParams = {}) => {
    setPage(p);
    setParams(prm);
    window.scrollTo(0, 0);
  }, []);

  const logout = useCallback(() => {
    setToken('');
    sessionStorage.clear();
    clearAllDrafts();
    setUser(null);
    setOrg(null);
    setPage('home');
  }, []);

  const login = useCallback((token: string, u: User, o: Organization | null) => {
    setToken(token);
    setUser({ ...u, name: u.name || (u as { displayName?: string }).displayName });
    setOrg(o);
    setAuthNotice('');
    setPage('home');
    setParams({});
  }, []);

  useEffect(() => { setUnauthorizedHandler((message, code) => { clearAllDrafts(); setUser(null); setOrg(null); if (code === 'SESSION_KICKED' && message) setAuthNotice(message); }); }, []);

  // 已有 token 时恢复登录态
  useEffect(() => {
    const token = localStorage.getItem('canode_lite_token');
    if (!token) return;
    api.get<{ user: User; organization?: Organization }>('/me')
      .then((d) => { setUser({ ...d.user, name: d.user.name || (d.user as { displayName?: string }).displayName }); setOrg(d.organization || null); })
      .catch(() => setToken(''));
  }, []);

  useEffect(() => {
    if (!user) return;
    refreshDashboard();
    timer.current = window.setInterval(refreshDashboard, 60000);
    return () => window.clearInterval(timer.current);
  }, [user, refreshDashboard]);

  const storeName = (org?.name as string) || '阳光宠物诊所';
  return (
    <Ctx.Provider value={{ user, org, page, params, nav, dashboard, refreshDashboard, login, logout, storeName, authNotice, setOrg }}>
      {children}
    </Ctx.Provider>
  );
}
