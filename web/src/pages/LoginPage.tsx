import React, { useState } from 'react';
import { Alert, Button, Form, Input } from 'antd';
import { LockOutlined, UserOutlined } from '@ant-design/icons';
import { api } from '../api';
import { errMsg } from '../utils';
import { useApp } from '../store';
import type { Organization, User } from '../types';

export default function LoginPage() {
  const { login, authNotice } = useApp();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(() => {
    const notice = sessionStorage.getItem('canode_lite_kicked_notice') || '';
    if (notice) sessionStorage.removeItem('canode_lite_kicked_notice');
    return notice;
  });

  const submit = async (v: { username: string; password: string }) => {
    setBusy(true);
    setError('');
    try {
      const r = await api.post<{ token: string; user: User; organization?: Organization }>('/auth/login', v);
      if (!r?.token) throw new Error('登录返回异常，请重试。');
      login(r.token, r.user, r.organization || null);
    } catch (e) {
      setError(errMsg(e));
    } finally { setBusy(false); }
  };

  return (
    <div className="login-wrap">
      <div className="login-box">
        <div style={{ fontSize: 24, fontWeight: 700 }}>康诺德 Lite</div>
        <div className="muted" style={{ margin: '4px 0 26px' }}>宠物诊所 · 挂号接诊收银一页办完</div>
        {(error || authNotice) && <Alert type="error" showIcon message={error || authNotice} style={{ marginBottom: 16 }} />}
        <Form layout="vertical" onFinish={submit}>
          <Form.Item name="username" label="账号" rules={[{ required: true, message: '请输入账号（手机号或 admin）' }]}>
            <Input size="large" prefix={<UserOutlined />} placeholder="手机号或 admin" autoFocus autoComplete="username" />
          </Form.Item>
          <Form.Item name="password" label="密码" rules={[{ required: true, message: '请输入密码' }]}>
            <Input.Password size="large" prefix={<LockOutlined />} placeholder="请输入密码" autoComplete="current-password" />
          </Form.Item>
          <Button type="primary" htmlType="submit" size="large" block loading={busy} style={{ height: 48, fontSize: 16 }}>
            登录
          </Button>
        </Form>
        <div className="muted small" style={{ marginTop: 16, textAlign: 'center' }}>
          员工账号由管理员在系统设置里开通（共 3 个账号）
        </div>
      </div>
    </div>
  );
}
