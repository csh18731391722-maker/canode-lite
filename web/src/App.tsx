import React from 'react';
import { Button, Layout, Space } from 'antd';
import {
  CalendarOutlined, MedicineBoxOutlined, WalletOutlined, ScissorOutlined,
  ShoppingCartOutlined, InboxOutlined, TeamOutlined, SettingOutlined, LockOutlined, LogoutOutlined,
} from '@ant-design/icons';
import { AppProvider, PageKey, useApp } from './store';
import { nowBJ } from './utils';
import LoginPage from './pages/LoginPage';
import HomePage from './pages/HomePage';
import VisitPage from './pages/VisitPage';
import CashierPage from './pages/CashierPage';
import GroomingPage from './pages/GroomingPage';
import RetailPage from './pages/RetailPage';
import InventoryPage from './pages/InventoryPage';
import CustomersPage from './pages/CustomersPage';
import SettingsPage from './pages/SettingsPage';

const { Sider, Header, Content } = Layout;

const NAV: { key: PageKey; label: string; icon: React.ReactNode }[] = [
  { key: 'home', label: '挂号', icon: <CalendarOutlined /> },
  { key: 'visit', label: '接诊', icon: <MedicineBoxOutlined /> },
  { key: 'cashier', label: '收银', icon: <WalletOutlined /> },
  { key: 'grooming', label: '洗护', icon: <ScissorOutlined /> },
  { key: 'retail', label: '零售', icon: <ShoppingCartOutlined /> },
  { key: 'inventory', label: '库存管理', icon: <InboxOutlined /> },
  { key: 'customers', label: '客户管理', icon: <TeamOutlined /> },
];

// 开单类页面（接诊处方/洗护/零售购物车）切菜单不卸载：开一半切走再回来，
// 未保存草稿原样保留。只在首次进入后保持挂载隐藏；退出登录 Shell 卸载，
// 草稿随之清掉，不残留给下一个账号。
const KEEP_ALIVE: PageKey[] = ['visit', 'grooming', 'retail'];

function Shell() {
  const { user, page, nav, dashboard, logout, storeName } = useApp();
  const [visited, setVisited] = React.useState<PageKey[]>([]);
  React.useEffect(() => {
    if (KEEP_ALIVE.includes(page)) {
      setVisited((prev) => (prev.includes(page) ? prev : [...prev, page]));
    }
  }, [page]);
  if (!user) return <LoginPage />;
  const keepAlive = (key: PageKey, node: React.ReactNode) => (
    (page === key || visited.includes(key)) && (
      <div key={key} style={{ display: page === key ? 'block' : 'none' }}>{node}</div>
    )
  );

  const badges: Partial<Record<PageKey, number>> = {
    visit: dashboard.waitingVisits,
    cashier: dashboard.unpaidOrders,
    grooming: dashboard.groomingToday,
  };

  return (
    <Layout style={{ minHeight: '100vh' }}>
      <Sider
        width={208}
        theme="light"
        style={{
          background: '#fff',
          borderRight: '1px solid #e3e9f2',
          position: 'fixed', left: 0, top: 0, bottom: 0, zIndex: 10,
          display: 'flex', flexDirection: 'column',
        }}
      >
        <div className="sider-brand">
          <div className="brand-name">康诺德 Lite</div>
          <div className="brand-sub">{storeName}</div>
        </div>
        <div style={{ flex: 1, paddingTop: 8 }}>
          {NAV.map((n) => (
            <div
              key={n.key}
              className={`nav-item ${page === n.key ? 'active' : ''}`}
              onClick={() => nav(n.key)}
            >
              {n.icon}
              <span>{n.label}</span>
              {!!badges[n.key] && <span className="nav-badge">{badges[n.key]}</span>}
            </div>
          ))}
        </div>
        <div style={{ borderTop: '1px solid #e3e9f2', padding: '8px 0' }}>
          <div
            className={`nav-item ${page === 'settings' ? 'active' : ''}`}
            onClick={() => nav('settings')}
          >
            <SettingOutlined />
            <span>系统设置</span>
            <span className="muted small" style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 3 }}>
              <LockOutlined /> admin
            </span>
          </div>
        </div>
      </Sider>

      <Layout style={{ marginLeft: 208, background: '#f5f7fa' }}>
        <Header
          style={{
            background: '#fff',
            borderBottom: '1px solid #e3e9f2',
            padding: '0 24px',
            height: 56,
            lineHeight: '56px',
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            position: 'sticky',
            top: 0,
            zIndex: 9,
          }}
        >
          <Space size={8} wrap>
            <span className={`status-chip ${dashboard.waitingVisits ? 'hot' : ''}`} onClick={() => nav('visit')}>
              待接诊 <b>{dashboard.waitingVisits}</b>
            </span>
            <span className={`status-chip ${dashboard.unpaidOrders ? 'hot' : ''}`} onClick={() => nav('cashier')}>
              待收款 <b>{dashboard.unpaidOrders}</b>
            </span>
          </Space>
          <div style={{ flex: 1 }} />
          <span className="muted" style={{ lineHeight: 1.4 }}>
            {nowBJ().format('M月D日 dddd')}
          </span>
          <span style={{ lineHeight: 1.4 }}>
            {user.name || user.username || '用户'}
            <span className="muted">（{user.role === 'admin' ? 'admin' : '员工'}）</span>
          </span>
          <Button type="text" icon={<LogoutOutlined />} onClick={logout}>退出</Button>
        </Header>

        <Content style={{ padding: '20px 24px 32px', maxWidth: 1440, width: '100%', margin: '0 auto' }}>
          {page === 'home' && <HomePage />}
          {keepAlive('visit', <VisitPage />)}
          {page === 'cashier' && <CashierPage />}
          {keepAlive('grooming', <GroomingPage />)}
          {keepAlive('retail', <RetailPage />)}
          {page === 'inventory' && <InventoryPage />}
          {page === 'customers' && <CustomersPage />}
          {page === 'settings' && <SettingsPage />}
        </Content>
      </Layout>
    </Layout>
  );
}

// 签发台是平台侧工具，不随门店前端提供；/console 只给说明页
function ConsoleMovedNotice() {
  return (
    <div style={{ minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center', background: '#F5F7FA', padding: 24 }}>
      <div style={{ background: '#fff', border: '1px solid #E3E9F2', borderRadius: 12, padding: '36px 40px', maxWidth: 460, textAlign: 'center' }}>
        <h1 style={{ fontSize: 20, color: '#1A2433', margin: '0 0 12px' }}>签发台不在门店端</h1>
        <p style={{ color: '#5A6B82', fontSize: 14, lineHeight: 1.7, margin: '0 0 24px' }}>
          客户开通、续费、停用等平台操作请通过部署方的签发台完成，
          门店端不提供签发界面。
        </p>
      </div>
    </div>
  );
}

export default function App() {
  if (window.location.pathname.startsWith('/console')) return <ConsoleMovedNotice />;
  return (
    <AppProvider>
      <Shell />
    </AppProvider>
  );
}
