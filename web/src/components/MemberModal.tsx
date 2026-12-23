import React, { useEffect, useState } from 'react';
import { Alert, Button, Form, InputNumber, Modal, Radio, Select, Tabs, message } from 'antd';
import { api, asList, normalizeCustomer, resetIdemKey, stableIdemKey } from '../api';
import { errMsg, yuan, toCents } from '../utils';
import { useApp } from '../store';
import PetSearch, { SearchHit } from './PetSearch';
import type { CatalogItem, Customer } from '../types';

interface Props {
  open: boolean;
  tab: 'recharge' | 'card';
  customer?: Customer | null;
  onCancel: () => void;
  onDone?: () => void;
}

/** 储值充值 / 办次卡 / 退储值。办理即生成 member 订单进日结。 */
export default function MemberModal(p: Props) {
  const { refreshDashboard, org } = useApp();
  const enabledPay = org?.paymentMethods?.length ? org.paymentMethods : ['wechat', 'alipay', 'cash', 'other'];
  const payOptions = ([['wechat', '微信'], ['alipay', '支付宝'], ['cash', '现金'], ['other', '其他']] as [string, string][])
    .filter(([k]) => enabledPay.includes(k));
  const [tab, setTab] = useState<'recharge' | 'card' | 'refund'>('recharge');
  const [customer, setCustomer] = useState<Customer | null>(null);
  const [packages, setPackages] = useState<CatalogItem[]>([]);
  const [packagesTotal, setPackagesTotal] = useState(0);
  const [busy, setBusy] = useState(false);
  const [form] = Form.useForm();

  useEffect(() => {
    if (!p.open) return;
    setTab(p.tab);
    setCustomer(p.customer || null);
    form.resetFields();
    form.setFieldsValue({
      method: payOptions[0]?.[0] || 'wechat',
      medicalDiscountRate: p.customer?.memberDiscounts?.medical ?? undefined,
      groomingDiscountRate: p.customer?.memberDiscounts?.grooming ?? undefined,
      retailDiscountRate: p.customer?.memberDiscounts?.retail ?? undefined,
    });
    void loadPackages('');
  }, [p.open, p.tab, p.customer, form]);

  const loadPackages = async (q: string) => {
    try {
      const qs = new URLSearchParams({ use: 'grooming', kind: 'package', page: '1', pageSize: '50' });
      if (q.trim()) qs.set('q', q.trim());
      const d = await api.get<{ items?: CatalogItem[]; total?: number }>(`/catalog?${qs.toString()}`);
      setPackages(asList<CatalogItem>(d));
      setPackagesTotal(d.total ?? 0);
    } catch { setPackages([]); setPackagesTotal(0); }
  };

  const pick = async (h: SearchHit) => {
    setCustomer(h.customer);
    if (h.customer.id) {
      try {
        const c = normalizeCustomer<Customer & Record<string, unknown>>(await api.get(`/customers/${h.customer.id}`));
        setCustomer(c);
        form.setFieldsValue({
          medicalDiscountRate: c.memberDiscounts?.medical ?? undefined,
          groomingDiscountRate: c.memberDiscounts?.grooming ?? undefined,
          retailDiscountRate: c.memberDiscounts?.retail ?? undefined,
        });
      } catch { /* 用搜索结果即可 */ }
    }
  };

  const submit = async () => {
    if (!customer?.id) { message.warning('请先搜索并选择客户。'); return; }
    const v = await form.validateFields().catch(() => null);
    if (!v) return;
    setBusy(true);
    try {
      if (tab === 'recharge') {
        const amountCents = toCents(v.amount);
        await api.post('/member/recharge', {
          customerId: customer.id,
          amountCents,
          giftCents: toCents(v.gift || 0),
          medicalDiscountRate: v.medicalDiscountRate ?? null,
          groomingDiscountRate: v.groomingDiscountRate ?? null,
          retailDiscountRate: v.retailDiscountRate ?? null,
          payment: { method: v.method, amountCents },
          // 稳定幂等键：同一客户充值失败重试复用同键，响应丢失不重复充值
          idempotencyKey: stableIdemKey(`member-recharge:${customer.id}`),
        });
        resetIdemKey(`member-recharge:${customer.id}`);
        message.success(`已为 ${customer.name} 充值 ${yuan(amountCents)}${v.gift ? `（赠送 ${yuan(toCents(v.gift))}）` : ''}，已进今日日结。`);
      } else if (tab === 'card') {
        const pkg = packages.find((x) => x.id === v.packageItemId);
        await api.post('/member/cards', {
          customerId: customer.id,
          packageItemId: v.packageItemId,
          payment: { method: v.method, amountCents: pkg?.priceCents ?? 0 },
          idempotencyKey: stableIdemKey(`member-cards:${customer.id}`),
        });
        resetIdemKey(`member-cards:${customer.id}`);
        message.success(`已为 ${customer.name} 办理「${pkg?.name || '次卡'}」，已进今日日结。`);
      } else {
        const r = await api.post<{ refundCents?: number }>('/member/refund-card', {
          customerId: customer.id,
          idempotencyKey: stableIdemKey(`member-refund-card:${customer.id}`),
        });
        resetIdemKey(`member-refund-card:${customer.id}`);
        message.success(`已退还 ${customer.name} 储值剩余本金 ${r?.refundCents != null ? yuan(r.refundCents) : ''}（赠金不退）。`);
      }
      refreshDashboard();
      p.onDone?.();
      p.onCancel();
    } catch (e) {
      message.error(errMsg(e));
    } finally { setBusy(false); }
  };

  const payMethodField = (
    <Form.Item name="method" label="收款方式" rules={[{ required: true }]}>
      <Radio.Group>
        {payOptions.map(([k, label]) => <Radio key={k} value={k}>{label}</Radio>)}
      </Radio.Group>
    </Form.Item>
  );

  return (
    <Modal
      open={p.open}
      title="储值 / 次卡办理"
      onCancel={p.onCancel}
      width={560}
      destroyOnClose
      footer={[
        <Button key="c" onClick={p.onCancel}>取消</Button>,
        <Button key="ok" type="primary" loading={busy} onClick={submit}>
          {tab === 'recharge' ? '确认充值' : tab === 'card' ? '确认办卡' : '确认退还本金'}
        </Button>,
      ]}
    >
      {!customer ? (
        <>
          <p className="muted" style={{ marginTop: 0 }}>先选客户（搜姓名、手机号或宠物名，点一行选中）：</p>
          <PetSearch onPick={pick} placeholder="搜索客户" />
        </>
      ) : (
        <Alert
          type="info"
          showIcon={false}
          style={{ marginBottom: 14 }}
          message={<span>客户：<b>{customer.name}</b>　{customer.phone || ''}
            {customer.storedBalanceCents != null && <>　储值余额 {yuan(customer.storedBalanceCents)}</>}
            <Button type="link" size="small" onClick={() => setCustomer(null)}>换一位</Button></span>}
        />
      )}
      <Tabs
        activeKey={tab}
        onChange={(k) => setTab(k as typeof tab)}
        items={[
          { key: 'recharge', label: '储值充值' },
          { key: 'card', label: '办次卡' },
          { key: 'refund', label: '退储值' },
        ]}
      />
      <Form form={form} layout="vertical">
        {tab === 'recharge' && (
          <>
            <Form.Item name="amount" label="充值金额（元）" rules={[{ required: true, message: '请填充值金额' }]}>
              <InputNumber min={1} style={{ width: '100%' }} placeholder="如 1000" />
            </Form.Item>
            <Form.Item name="gift" label="赠送金额（元，可不填）" extra="消费先扣本金、赠金沉底；退卡只退剩余本金。">
              <InputNumber min={0} style={{ width: '100%' }} placeholder="如 100" />
            </Form.Item>

            <div style={{ display: 'flex', gap: 12 }}>
              {([['medicalDiscountRate', '医疗折扣'], ['groomingDiscountRate', '洗护折扣'], ['retailDiscountRate', '零售折扣']] as const).map(([name, label]) => (
                <Form.Item key={name} name={name} label={label} style={{ flex: 1 }}
                  rules={[{ type: 'number', min: 0.1, max: 100, message: '填 9.5 或 95 都表示 9.5 折，10/100 或留空为无折扣' }]}>
                  <InputNumber min={0} max={100} step={0.1} style={{ width: '100%' }} placeholder="如 8.5 或 85" addonAfter="折" />
                </Form.Item>
              ))}
            </div>
            <p className="muted small" style={{ marginTop: -8 }}>
              会员折扣按项目分类：收款时医疗/洗护/零售明细自动打折，不要求本次用储值支付；填 9.5 或 95 都表示 9.5 折，10/100 或留空为无折扣。次卡抵扣行、充值与办卡本身不打折。
            </p>
            {payMethodField}
          </>
        )}
        {tab === 'card' && (
          <>
            <Form.Item name="packageItemId" label="次卡套餐（客户通用，名下宠物都可核销）" rules={[{ required: true, message: '请选择次卡套餐' }]}>
              <Select
                showSearch
                filterOption={false}
                onSearch={(v) => void loadPackages(v)}
                notFoundContent={packagesTotal > packages.length ? '套餐较多，输入名称搜索' : '暂无次卡套餐'}
                placeholder={packages.length ? `选择套餐（共 ${packagesTotal} 种，可输入名称搜索）` : '暂无次卡套餐，请先到库存管理-洗护套餐新建'}
                options={packages.map((x) => ({
                  value: x.id,
                  label: `${x.name}（${x.cardTimes ?? '?'} 次） ${yuan(x.priceCents)}`,
                }))}
              />
            </Form.Item>
            {payMethodField}
          </>
        )}
        {tab === 'refund' && (
          <Alert type="warning" showIcon message="退还该客户储值账户的剩余本金，赠送金额不退。此操作会生成退款记录进日结。" />
        )}
      </Form>
    </Modal>
  );
}
