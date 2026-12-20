import React, { useCallback, useEffect, useState } from 'react';
import {
  Alert, Button, Checkbox, Col, Form, Input, Modal, Row, Space, Spin, Switch, Table, Tag, message,
} from 'antd';
import { DownloadOutlined, LockOutlined, PlusOutlined } from '@ant-design/icons';
import { api, asList, getSettingsToken, setSettingsToken, ApiError } from '../api';
import { errMsg, fmtTimeBJ, nowBJ } from '../utils';
import { useApp } from '../store';
import type { User } from '../types';

const UNLOCK_EXPIRY_KEY = 'canode_lite_settings_expiry';

// 操作日志中文可读：存量英文 action/detail 在前端翻译，新日志后端已写中文
const ACTION_LABEL: Record<string, string> = {
  'settings.update': '修改门店与打印设置', 'settings.unlock': '进入系统设置',
  'settings.unlock_failed': '系统设置密码验证失败', 'settings.user_create': '新建员工账号',
  'settings.user_update': '修改员工账号', 'settings.export': '导出数据备份',
  member_discount: '修改会员折扣',
};
const FIELD_LABEL: Record<string, string> = {
  name: '门店名称', phone: '门店电话', address: '门店地址', receiptHeader: '小票抬头',
  prescriptionHeader: '处方抬头', printFooter: '打印页脚', paymentMethods: '支付方式开关',
  printReceipt: '小票打印开关', printPrescription: '处方打印开关',
  enabled: '启用状态', displayName: '员工姓名', passwordHash: '重置密码',
};
function logText(r: Record<string, unknown>): string {
  const action = String(r.action || '');
  const detail = String(r.detail || r.message || '');
  // 存量格式：detail 是逗号分隔的英文字段名
  if (/^[a-zA-Z]+(,[a-zA-Z]+)*$/.test(detail)) {
    const fields = detail.split(',').map((f) => FIELD_LABEL[f] || f).join('、');
    return `${ACTION_LABEL[action] || '操作'}：${fields}`;
  }
  if (detail) return detail;
  return ACTION_LABEL[action] || action || '操作';
}

/** 系统设置：admin 直进；员工先输 admin 密码（服务端校验，10 分钟有效） */
export default function SettingsPage() {
  const { user, setOrg } = useApp();
  const isAdmin = user?.role === 'admin';
  const [unlocked, setUnlocked] = useState<boolean>(() => {
    if (isAdmin) return true;
    const exp = Number(sessionStorage.getItem(UNLOCK_EXPIRY_KEY) || 0);
    return !!getSettingsToken() && exp > Date.now();
  });
  const [password, setPassword] = useState('');
  const [unlockError, setUnlockError] = useState('');
  const [busy, setBusy] = useState(false);

  const [settings, setSettings] = useState<Record<string, unknown> | null>(null);
  const [users, setUsers] = useState<User[]>([]);
  const [audit, setAudit] = useState<Record<string, unknown>[]>([]);
  const [auditPage, setAuditPage] = useState(1);
  const [auditTotal, setAuditTotal] = useState(0);
  const [loadError, setLoadError] = useState('');
  const [newUserOpen, setNewUserOpen] = useState(false);
  const [resetUser, setResetUser] = useState<User | null>(null);
  const [form] = Form.useForm();
  const [userForm] = Form.useForm();
  const [resetForm] = Form.useForm();

  const load = useCallback(async () => {
    setLoadError('');
    const [s, u, a] = await Promise.allSettled([
      api.get<Record<string, unknown>>('/settings'),
      api.get('/settings/users'),
      api.get<{ logs?: Record<string, unknown>[]; total?: number }>('/settings/audit?page=1&pageSize=20'),
    ]);
    if (s.status === 'fulfilled') {
      const data = (s.value?.settings as Record<string, unknown>) || s.value || {};
      setSettings({ ...data, subscription: s.value?.subscription ?? data.subscription });
      // 后端 settings: {name, paymentMethods: ['wechat',...]} 数组形
      const pmRaw = data.paymentMethods;
      const pm: Record<string, boolean> = Array.isArray(pmRaw)
        ? Object.fromEntries(['wechat', 'alipay', 'cash', 'stored', 'card', 'other'].map((k) => [k, pmRaw.includes(k)]))
        : ((pmRaw || {}) as Record<string, boolean>);
      form.setFieldsValue({
        storeName: data.storeName || data.name,
        phone: data.phone,
        address: data.address,
        receiptHeader: data.receiptHeader,
        prescriptionHeader: data.prescriptionHeader,
        printReceipt: data.printReceipt !== false,
        printPrescription: data.printPrescription !== false,
        payWechat: pm.wechat !== false,
        payAlipay: pm.alipay !== false,
        payCash: pm.cash !== false,
        payStored: pm.stored !== false,
        payOther: pm.other !== false,
      });
    } else {
      setLoadError(errMsg(s.reason));
      if (s.reason instanceof ApiError && s.reason.status === 403 && !isAdmin) {
        setUnlocked(false);
        setSettingsToken('');
      }
    }
    if (u.status === 'fulfilled') setUsers(asList<User>(u.value));
    if (a.status === 'fulfilled') {
      setAudit(asList<Record<string, unknown>>(a.value));
      setAuditTotal(a.value.total ?? 0);
      setAuditPage(1);
    }
  }, [form, isAdmin]);

  useEffect(() => { if (unlocked) void load(); }, [unlocked, load]);

  const loadAuditPage = async (page: number) => {
    try {
      const d = await api.get<{ logs?: Record<string, unknown>[]; total?: number }>(
        `/settings/audit?page=${page}&pageSize=20`);
      setAudit(asList<Record<string, unknown>>(d));
      setAuditTotal(d.total ?? 0);
      setAuditPage(page);
    } catch (e) { message.error(errMsg(e)); }
  };

  const unlock = async () => {
    if (!password) { setUnlockError('请输入 admin 密码。'); return; }
    setBusy(true);
    setUnlockError('');
    try {
      const r = await api.post<{ settingsToken?: string; token?: string; expiresInMinutes?: number }>(
        '/settings/unlock', { password },
      );
      const token = r.settingsToken || r.token || '';
      if (token) setSettingsToken(token);
      const minutes = r.expiresInMinutes ?? 10;
      sessionStorage.setItem(UNLOCK_EXPIRY_KEY, String(Date.now() + minutes * 60000));
      setPassword('');
      setUnlocked(true);
      message.success(`验证通过，${minutes} 分钟内可使用系统设置。`);
    } catch (e) {
      setUnlockError(errMsg(e));
    } finally { setBusy(false); }
  };

  const saveSettings = async (v: Record<string, unknown>) => {
    if (!v.payWechat && !v.payAlipay && !v.payCash && !v.payOther) {
      message.warning('至少保留一种收款方式（微信/支付宝/现金/其他），全关了就没法收款了。');
      return;
    }
    setBusy(true);
    try {
      const saved = await api.patch<{ settings?: Record<string, unknown> }>('/settings', {
        storeName: v.storeName,
        name: v.storeName,
        phone: v.phone,
        address: v.address,
        receiptHeader: v.receiptHeader,
        prescriptionHeader: v.prescriptionHeader,
        printReceipt: v.printReceipt,
        printPrescription: v.printPrescription,
        paymentMethods: [
          v.payWechat && 'wechat', v.payAlipay && 'alipay', v.payCash && 'cash',
          v.payStored && 'stored', 'card', v.payOther && 'other',
        ].filter(Boolean),
      });
      // 同步全局门店信息：支付开关/打印抬头立即生效，不用重新登录
      if (saved?.settings) setOrg(saved.settings as never);
      message.success('设置已保存。');
      await load();
    } catch (e) {
      message.error(errMsg(e));
    } finally { setBusy(false); }
  };

  const createUser = async (v: { username: string; name?: string; password: string }) => {
    setBusy(true);
    try {
      await api.post('/settings/users', { username: v.username.trim(), name: v.name?.trim(), displayName: v.name?.trim(), password: v.password, role: 'staff' });
      message.success('员工账号已开通。');
      setNewUserOpen(false);
      userForm.resetFields();
      await load();
    } catch (e) {
      message.error(errMsg(e));
    } finally { setBusy(false); }
  };

  const toggleUser = async (u: User, enabled: boolean) => {
    try {
      await api.patch(`/settings/users/${u.id}`, { enabled });
      message.success(enabled ? '账号已启用。' : '账号已停用。');
      await load();
    } catch (e) {
      message.error(errMsg(e));
    }
  };

  const resetPassword = async (v: { password: string }) => {
    if (!resetUser) return;
    setBusy(true);
    try {
      await api.patch(`/settings/users/${resetUser.id}`, { resetPassword: v.password });
      message.success('密码已重置，请告知员工新密码。');
      setResetUser(null);
      resetForm.resetFields();
    } catch (e) {
      message.error(errMsg(e));
    } finally { setBusy(false); }
  };

  const exportBackup = async () => {
    setBusy(true);
    try {
      const data = await api.get('/settings/export');
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `canode-lite-backup-${nowBJ().format('YYYYMMDD-HHmm')}.json`;
      a.click();
      URL.revokeObjectURL(url);
      message.success('备份文件已下载，请妥善保存。');
    } catch (e) {
      message.error(errMsg(e));
    } finally { setBusy(false); }
  };

  if (!unlocked) {
    return (
      <div>
        <h1 className="page-title">系统设置</h1>
        <p className="page-sub">员工账号进入系统设置需要 admin 密码验证。</p>
        <div className="panel" style={{ maxWidth: 460 }}>
          <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
            <LockOutlined style={{ fontSize: 22, color: '#0b63e5', marginTop: 2 }} />
            <div style={{ flex: 1 }}>
              <div><b>当前账号：{user?.name || user?.username || '员工'}</b>（员工）</div>
              <div className="muted" style={{ margin: '4px 0 14px' }}>
                请输入 admin 密码。验证通过后 10 分钟内免重复输入；连续输错 5 次将锁定 15 分钟。
                进入与修改会记入日志，并标明实际操作账号。
              </div>
              {unlockError && <Alert type="error" showIcon message={unlockError} style={{ marginBottom: 12 }} />}
              <Input.Password
                size="large"
                placeholder="admin 密码"
                value={password}
                autoFocus
                onChange={(e) => setPassword(e.target.value)}
                onPressEnter={unlock}
              />
              <Button type="primary" size="large" block loading={busy} onClick={unlock} style={{ marginTop: 14, height: 48 }}>
                验证并进入
              </Button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const subscription = (settings?.subscription || {}) as Record<string, unknown>;
  const subRaw = subscription.planName || subscription.plan || settings?.subscriptionPlan;
  const subText = subRaw === 'lite' ? '康诺德 Lite' : subRaw;
  const subExpiry = subscription.expiresAt || subscription.expiryDate || settings?.subscriptionExpiresAt;

  return (
    <div>
      <h1 className="page-title">系统设置</h1>
      <p className="page-sub">
        当前以 {isAdmin ? 'admin' : `${user?.name || user?.username || '员工'}（经 admin 密码验证）`} 身份进入。
        员工须经 admin 密码验证，验证后 10 分钟内免重复输入；进入与修改记入日志。
      </p>
      {loadError && <Alert type="error" showIcon message={`设置加载失败：${loadError}`} style={{ marginBottom: 16 }} action={<Button onClick={load}>重试</Button>} />}
      {!settings && !loadError && <div style={{ textAlign: 'center', padding: 40 }}><Spin /></div>}

      <Row gutter={16} align="top">
        <Col xs={24} xl={14}>
          <div className="panel">
            <h2 className="section-title">门店与打印</h2>
            <Form form={form} layout="vertical" onFinish={saveSettings}>
              <Row gutter={12}>
                <Col span={12}>
                  <Form.Item name="storeName" label="门店名称">
                    <Input placeholder="如 阳光宠物诊所" maxLength={255} />
                  </Form.Item>
                </Col>
                <Col span={12}>
                  <Form.Item name="phone" label="门店电话">
                    <Input placeholder="打印在小票上" maxLength={50} />
                  </Form.Item>
                </Col>
              </Row>
              <Form.Item name="address" label="门店地址">
                <Input placeholder="打印在小票上，可不填" maxLength={500} showCount />
              </Form.Item>
              <Row gutter={12}>
                <Col span={12}>
                  <Form.Item name="receiptHeader" label="小票抬头">
                    <Input placeholder="默认用门店名称" />
                  </Form.Item>
                </Col>
                <Col span={12}>
                  <Form.Item name="prescriptionHeader" label="处方抬头">
                    <Input placeholder="默认用门店名称" />
                  </Form.Item>
                </Col>
              </Row>
              <Row gutter={12}>
                <Col span={12}>
                  <Form.Item name="printReceipt" label="收款后可打印小票" valuePropName="checked">
                    <Switch />
                  </Form.Item>
                </Col>
                <Col span={12}>
                  <Form.Item name="printPrescription" label="收款完成后可打印处方" valuePropName="checked">
                    <Switch />
                  </Form.Item>
                </Col>
              </Row>
              <div className="divider-row">
                <div style={{ marginBottom: 10 }}><b>支付方式开关</b><span className="muted">　关掉的方式不在收款时出现</span></div>
                <Space size="large" wrap>
                  <Form.Item name="payWechat" valuePropName="checked" noStyle><Checkbox>微信</Checkbox></Form.Item>
                  <Form.Item name="payAlipay" valuePropName="checked" noStyle><Checkbox>支付宝</Checkbox></Form.Item>
                  <Form.Item name="payCash" valuePropName="checked" noStyle><Checkbox>现金</Checkbox></Form.Item>
                  <Form.Item name="payStored" valuePropName="checked" noStyle><Checkbox>储值余额</Checkbox></Form.Item>
                  <Form.Item name="payOther" valuePropName="checked" noStyle><Checkbox>其他</Checkbox></Form.Item>
                </Space>
              </div>
              <Button type="primary" htmlType="submit" size="large" loading={busy}
                style={{ marginTop: 18, height: 48, paddingInline: 36 }}>
                保存设置
              </Button>
            </Form>
          </div>

          <div className="panel">
            <h2 className="section-title">数据备份与导出</h2>
            <p className="muted" style={{ marginTop: 0 }}>
              导出全店数据 JSON 备份（客户、宠物、目录、订单等），建议每月下载一份存到自己电脑。
            </p>
            <Button icon={<DownloadOutlined />} size="large" loading={busy} onClick={exportBackup}>
              下载数据备份
            </Button>
          </div>
        </Col>

        <Col xs={24} xl={10}>
          <div className="panel">
            <Row justify="space-between" align="middle">
              <Col><h2 className="section-title" style={{ margin: 0 }}>账号管理</h2></Col>
              <Col>
                <Button icon={<PlusOutlined />} disabled={users.length >= 3} onClick={() => setNewUserOpen(true)}>
                  新增员工
                </Button>
              </Col>
            </Row>
            <div className="muted small" style={{ margin: '8px 0' }}>
              Lite 共 3 个账号（1 个 admin + 2 个员工），员工业务全功能。
              {users.length >= 3 && '已满 3 个，新增前请先停用不用的员工账号。'}
            </div>
            <Table
              size="small"
              rowKey="id"
              dataSource={users}
              pagination={false}
              locale={{ emptyText: '账号列表加载中或暂无数据。' }}
              columns={[
                {
                  title: '账号',
                  render: (_: unknown, u: User) => (
                    <div>
                      <b>{u.name || (u as { displayName?: string }).displayName || u.username || '—'}</b>
                      <Tag color={u.role === 'admin' ? 'blue' : 'default'} style={{ marginLeft: 8 }}>
                        {u.role === 'admin' ? 'admin' : '员工'}
                      </Tag>
                      <div className="muted small num">{u.username || u.phone || ''}</div>
                    </div>
                  ),
                },
                {
                  title: '启用', width: 76,
                  render: (_: unknown, u: User) => (
                    <Switch size="small" checked={u.enabled !== false} disabled={u.role === 'admin'}
                      onChange={(v) => toggleUser(u, v)} />
                  ),
                },
                {
                  title: '操作', width: 92,
                  render: (_: unknown, u: User) => (
                    <Button type="link" size="small" onClick={() => setResetUser(u)}>重置密码</Button>
                  ),
                },
              ]}
            />
          </div>

          <div className="panel">
            <h2 className="section-title">订阅状态</h2>
            {subText || subExpiry ? (
              <div>
                <div>当前套餐：<b>{String(subText || '康诺德 Lite')}</b></div>
                {subExpiry ? <div className="muted" style={{ marginTop: 4 }}>到期时间：{fmtTimeBJ(String(subExpiry))}</div> : null}
                {subscription.status ? <Tag color={{ active: 'green', expiring: 'red', expired: 'red', disabled: 'default' }[String(subscription.status)] || 'green'} style={{ marginTop: 8 }}>{{ active: '使用中', expiring: '临期（30天内到期）', expired: '已到期', disabled: '已停用' }[String(subscription.status)] || String(subscription.status)}</Tag> : null}
              </div>
            ) : (
              <div className="muted">订阅信息由服务商开通后显示；到期前会提前提醒续费。</div>
            )}
          </div>

          <div className="panel">
            <h2 className="section-title">操作日志</h2>
            <Table
              size="small"
              rowKey={(r) => String(r.id)}
              dataSource={audit}
              pagination={{
                current: auditPage, pageSize: 20, total: auditTotal, hideOnSinglePage: true,
                showTotal: (t) => `共 ${t} 条`, onChange: (page) => void loadAuditPage(page),
              }}
              locale={{ emptyText: '暂无日志。员工进入系统设置与修改会记在这里。' }}
              columns={[
                { title: '时间', width: 118, render: (_: unknown, r: Record<string, unknown>) => <span className="num" style={{ whiteSpace: 'nowrap' }}>{fmtTimeBJ(r.createdAt as string)}</span> },
                {
                  title: '操作',
                  render: (_: unknown, r: Record<string, unknown>) => (
                    <div style={{ wordBreak: 'break-word', overflowWrap: 'anywhere', whiteSpace: 'normal' }}>
                      {logText(r)}
                      <div className="muted small">{String(r.username || r.userName || r.displayName || r.actorName || r.actor || '')}</div>
                    </div>
                  ),
                },
              ]}
            />
          </div>
        </Col>
      </Row>

      <Modal open={newUserOpen} title="新增员工账号" onCancel={() => setNewUserOpen(false)} footer={null} destroyOnClose>
        <Form form={userForm} layout="vertical" onFinish={createUser}>
          <Form.Item name="username" label="登录账号（手机号）"
            rules={[{ required: true, message: '请填手机号' }, { pattern: /^1\d{10}$/, message: '11 位手机号' }]}>
            <Input maxLength={11} placeholder="员工手机号" />
          </Form.Item>
          <Form.Item name="name" label="员工姓名">
            <Input placeholder="如 小王" maxLength={100} />
          </Form.Item>
          <Form.Item name="password" label="初始密码" rules={[{ required: true, message: '请设初始密码' }, { min: 6, message: '至少 6 位' }]}>
            <Input.Password placeholder="至少 6 位" />
          </Form.Item>
          <Button type="primary" htmlType="submit" block size="large" loading={busy}>开通账号</Button>
        </Form>
      </Modal>

      <Modal open={!!resetUser} title={`重置密码：${resetUser?.name || resetUser?.username || ''}`}
        onCancel={() => setResetUser(null)} footer={null} destroyOnClose>
        <Form form={resetForm} layout="vertical" onFinish={resetPassword}>
          <Form.Item name="password" label="新密码" rules={[{ required: true }, { min: 6, message: '至少 6 位' }]}>
            <Input.Password placeholder="至少 6 位" />
          </Form.Item>
          <Button type="primary" htmlType="submit" block size="large" loading={busy}>确认重置</Button>
        </Form>
      </Modal>
    </div>
  );
}
