import React, { useCallback, useEffect, useState } from 'react';
import {
  Alert, Button, Checkbox, Col, DatePicker, Input, InputNumber, Modal, Row, Select, Space, Table, Tabs, Tag, message,
} from 'antd';
import { WalletOutlined, IdcardOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';
import { api, asList, resetIdemKey, stableIdemKey } from '../api';
import { errMsg, fmtTimeBJ, ORDER_STATUS, payLabel, SOURCE_LABEL, todayBJ, yuan, toCents } from '../utils';
import { useApp } from '../store';
import PaymentModal, { PaymentResult } from '../components/PaymentModal';
import MemberModal from '../components/MemberModal';
import type { Order } from '../types';

interface DailyRow { method: string; amountCents: number; count?: number }
interface RefundItem {
  orderItemId: string; name: string; unit?: string; qty: number; refundedQty: number; refundableQty: number;
  priceCents: number; amountCents: number; cardCoveredCents: number; discountShareCents: number;
  memberDiscountCents?: number; discountRate?: number | null;
  netCents: number; refundedCents: number; kind?: string | null; canRestock: boolean; redeemed: boolean;
}
interface Refundable {
  order: { id: string; source: string; status: string; customerId?: string | null; totalCents: number;
    discountCents: number; memberDiscountCents?: number; cardCoveredCents: number; paidCents: number; refundedCents: number; maxRefundCents: number };
  items: RefundItem[]; payMethods: Record<string, number>;
  cardRedemptions: { id: string; times: number; amountCents: number; refunded: boolean }[];
}
const suggestedFor = (r: RefundItem, qty: number) => {
  if (!qty || r.qty <= 0) return 0;
  return Math.max(0, Math.round((r.netCents * (r.refundedQty + qty)) / r.qty) - r.refundedCents);
};
interface HistoryRow {
  id: string; orderId: string; time: string; method: string; kind: string; amountCents: number;
  operatorName?: string; type: string; status: string;
  customer?: { name: string; phone?: string } | null; pet?: { name: string } | null;
  totalCents: number; discountCents: number; memberDiscountCents?: number; cardCoveredCents: number; paidCents: number; refundedCents: number;
  items?: { name: string; qty: number; unit?: string; amountCents: number; memberDiscountCents?: number; discountRate?: number | null }[];
}
const TYPE_LABEL: Record<string, string> = { visit: '就诊', grooming: '洗护', retail: '零售', recharge: '储值充值', card: '次卡办理', member: '会员办理' };
interface Daily {
  byMethod: DailyRow[];
  totalCents: number;
  rechargeCents: number;
  cardSaleCents: number;
  refundCents: number;
  memberDiscountCents: number;
  memberDiscountCount: number;
  raw: Record<string, unknown>;
}

function normalizeDaily(raw: Record<string, unknown>): Daily {
  const byMethod: DailyRow[] = [];
  const src = (raw.byMethod || raw.methods || raw.paymentsByMethod) as unknown;
  if (Array.isArray(src)) {
    src.forEach((r) => {
      const o = r as Record<string, unknown>;
      byMethod.push({ method: String(o.method || ''), amountCents: Number(o.amountCents ?? o.totalCents ?? 0), count: Number(o.count ?? 0) || undefined });
    });
  } else if (src && typeof src === 'object') {
    const counts = (raw.counts || {}) as Record<string, number>;
    Object.entries(src as Record<string, unknown>).forEach(([method, v]) => {
      const amount = typeof v === 'number' ? v : Number((v as Record<string, unknown>)?.amountCents ?? 0);
      byMethod.push({ method, amountCents: amount, count: counts[method] });
    });
  }
  const n = (...keys: string[]) => {
    for (const k of keys) if (typeof raw[k] === 'number') return raw[k] as number;
    return 0;
  };
  return {
    byMethod,
    totalCents: n('totalCents', 'total', 'incomeCents') || byMethod.reduce((s, r) => s + r.amountCents, 0),
    // 后端日结：member:{rechargeCents, cardCents} 嵌套
    rechargeCents: n('rechargeCents', 'storedRechargeCents', 'memberRechargeCents')
      || Number((raw.member as Record<string, unknown> | undefined)?.rechargeCents ?? 0),
    cardSaleCents: n('cardSaleCents', 'cardCents', 'memberCardCents')
      || Number((raw.member as Record<string, unknown> | undefined)?.cardCents ?? 0),
    refundCents: n('refundCents', 'refundsCents'),
    memberDiscountCents: n('memberDiscountCents'),
    memberDiscountCount: n('memberDiscountCount'),
    raw,
  };
}

/** 收银：待收列表 + 今日日结（按方式分列）+ 储值次卡办理入口 */
export default function CashierPage() {
  const { params, refreshDashboard } = useApp();
  const [orders, setOrders] = useState<Order[]>([]);
  const [daily, setDaily] = useState<Daily | null>(null);
  const [date, setDate] = useState(todayBJ());
  const [error, setError] = useState('');
  const [paying, setPaying] = useState<Order | null>(null);
  const [busy, setBusy] = useState(false);
  const [memberTab, setMemberTab] = useState<'recharge' | 'card' | null>(params.openMember || null);
  const [refundData, setRefundData] = useState<Refundable | null>(null);
  const [refundSel, setRefundSel] = useState<Record<string, { qty: number; restock: boolean }>>({});
  const [refundAmount, setRefundAmount] = useState<number>(0);
  const [refundMethod, setRefundMethod] = useState('wechat');
  const [tab, setTab] = useState('today');
  const [hist, setHist] = useState<HistoryRow[]>([]);
  const [histRange, setHistRange] = useState<[string, string]>([dayjs().subtract(6, 'day').format('YYYY-MM-DD'), todayBJ()]);
  const [histQ, setHistQ] = useState('');
  const [histMethod, setHistMethod] = useState('');
  const [histType, setHistType] = useState('');
  const [histDetail, setHistDetail] = useState<HistoryRow | null>(null);
  const [ordersPage, setOrdersPage] = useState(1);
  const [ordersTotal, setOrdersTotal] = useState(0);
  const [histPage, setHistPage] = useState(1);
  const [histTotal, setHistTotal] = useState(0);

  const load = useCallback(async (page = 1) => {
    setError('');
    const [o, d] = await Promise.allSettled([
      api.get<{ orders?: Order[]; total?: number }>(`/orders?status=unpaid,partial,held&page=${page}&pageSize=20`),
      api.get(`/cashier/daily?date=${date}`),
    ]);
    if (o.status === 'fulfilled') {
      setOrders(asList<Order>(o.value));
      setOrdersTotal(o.value.total ?? 0);
      setOrdersPage(page);
    }
    if (d.status === 'fulfilled') setDaily(normalizeDaily((d.value || {}) as Record<string, unknown>));
    if (o.status === 'rejected' && d.status === 'rejected') {
      setError(`收银数据加载失败：${errMsg(o.reason)}`);
    }
  }, [date]);

  useEffect(() => { void load(1); }, [load]);

  const loadHistory = useCallback(async (page = 1) => {
    const qs = new URLSearchParams({ from: histRange[0], to: histRange[1], page: String(page), pageSize: '20' });
    if (histQ.trim()) qs.set('q', histQ.trim());
    if (histMethod) qs.set('method', histMethod);
    if (histType) qs.set('type', histType);
    try {
      const d = await api.get<{ rows: HistoryRow[]; total?: number }>(`/cashier/history?${qs.toString()}`);
      setHist(d.rows || []);
      setHistTotal(d.total ?? 0);
      setHistPage(page);
    } catch (e) { message.error(errMsg(e)); }
  }, [histRange, histQ, histMethod, histType]);
  useEffect(() => { if (tab === 'history') void loadHistory(1); }, [tab, loadHistory]);

  const due = (o: Order) => Math.max(0, o.totalCents - (o.memberDiscountCents ?? 0) - (o.discountCents ?? 0) - (o.cardCoveredCents ?? 0) - (o.paidCents ?? 0));

  const confirmPay = async (r: PaymentResult) => {
    if (!paying) return;
    setBusy(true);
    try {
      // 稳定幂等键：同一待收单收款失败重试复用同键，响应丢失不重复收款
      const payScope = `order-pay:${paying.id}`;
      await api.post(`/orders/${paying.id}/pay`, {
        payment: { method: r.method, amountCents: r.payableCents },
        discountCents: r.discountCents,
        idempotencyKey: stableIdemKey(payScope),
      });
      resetIdemKey(payScope);
      message.success('收款成功，已进今日日结。');
      setPaying(null);
      refreshDashboard();
      await load();
    } catch (e) {
      message.error(errMsg(e));
    } finally { setBusy(false); }
  };

  const cancelOrder = (o: Order) => {
    Modal.confirm({
      title: '取消这张待收单？',
      content: `${o.petName || o.pet?.name || o.customerName || ''} ${yuan(due(o))}，取消后不再出现在待收列表。`,
      okText: '确认取消',
      cancelText: '再想想',
      onOk: async () => {
        try {
          await api.post(`/orders/${o.id}/cancel`);
          message.success('已取消。');
          refreshDashboard();
          await load();
        } catch (e) { message.error(errMsg(e)); }
      },
    });
  };

  const openRefund = async (orderId: string) => {
    try {
      const d = await api.get<Refundable>(`/orders/${orderId}/refundable`);
      setRefundData(d);
      const sel: Record<string, { qty: number; restock: boolean }> = {};
      d.items.forEach((i) => { sel[i.orderItemId] = { qty: 0, restock: i.canRestock }; });
      setRefundSel(sel);
      setRefundAmount(0);
      const methods = Object.keys(d.payMethods || {});
      setRefundMethod(methods.length === 1 ? methods[0] : 'wechat');
    } catch (e) { message.error(errMsg(e)); }
  };

  const refundSuggested = refundData
    ? refundData.items.reduce((sum, i) => sum + suggestedFor(i, refundSel[i.orderItemId]?.qty || 0), 0) : 0;
  const refundCap = refundData ? Math.min(refundSuggested, refundData.order.maxRefundCents) : 0;
  const refundCardTimes = refundData
    ? refundData.items.filter((i) => i.redeemed
        && (i.refundedQty + (refundSel[i.orderItemId]?.qty || 0)) >= i.qty - 1e-9
        && (refundSel[i.orderItemId]?.qty || 0) > 0).length : 0;

  const setRefundQty = (item: RefundItem, qty: number) => {
    const next = { ...refundSel, [item.orderItemId]: { qty, restock: refundSel[item.orderItemId]?.restock ?? item.canRestock } };
    setRefundSel(next);
    if (refundData) {
      const suggested = refundData.items.reduce((sum, i) => sum + suggestedFor(i, next[i.orderItemId]?.qty || 0), 0);
      setRefundAmount(Math.min(suggested, refundData.order.maxRefundCents) / 100);
    }
  };

  const doRefund = async () => {
    if (!refundData) return;
    const items = refundData.items
      .filter((i) => (refundSel[i.orderItemId]?.qty || 0) > 0)
      .map((i) => ({
        orderItemId: i.orderItemId,
        qty: refundSel[i.orderItemId].qty,
        restock: !!refundSel[i.orderItemId].restock,
      }));
    if (!items.length) { message.warning('先在明细里填要退的数量，只退一个商品就只填那一行。'); return; }
    if (toCents(refundAmount) > refundCap) {
      message.warning(`退款金额不能超过可退金额 ${yuan(refundCap)}。`); return;
    }
    setBusy(true);
    try {
      const r = await api.post<{ refund?: { amountCents: number; cardTimesReturned: number; restocked: { name: string; qty: number; unit?: string }[] } }>(
        `/orders/${refundData.order.id}/refund`, {
          items,
          amountCents: toCents(refundAmount),
          method: refundMethod,
          reason: '收银页退款',
          // 稳定幂等键：同一单退款失败重试复用同键，响应丢失不重复退款；
          // 成功后换新，下一笔部分退款是新会话
          idempotencyKey: stableIdemKey(`order-refund:${refundData.order.id}`),
        });
      resetIdemKey(`order-refund:${refundData.order.id}`);
      const parts = [`退款 ${yuan(r.refund?.amountCents ?? toCents(refundAmount))} 完成`];
      if (r.refund?.restocked?.length) parts.push(`已退回库存：${r.refund.restocked.map((x) => `${x.name}×${x.qty}${x.unit || ''}`).join('、')}`);
      if (r.refund?.cardTimesReturned) parts.push(`次卡退回 ${r.refund.cardTimesReturned} 次`);
      message.success(`${parts.join('，')}，已记入日结退款列。`);
      setRefundData(null);
      refreshDashboard();
      await load();
      if (tab === 'history') await loadHistory(histPage);
    } catch (e) {
      message.error(errMsg(e));
    } finally { setBusy(false); }
  };

  const methodRows = ['wechat', 'alipay', 'cash', 'stored', 'card', 'other'].map((m) => ({
    method: m,
    amountCents: daily?.byMethod.find((r) => r.method === m)?.amountCents ?? 0,
    count: daily?.byMethod.find((r) => r.method === m)?.count,
  }));

  return (
    <div>
      <Row justify="space-between" align="middle">
        <Col>
          <h1 className="page-title">收银</h1>
          <p className="page-sub">待收单在这里收款，右边是日结；以前收的钱在「历史收款」页签里查。</p>
        </Col>
        <Col>
          <Space>
            <Button size="large" icon={<WalletOutlined />} onClick={() => setMemberTab('recharge')}>办理储值</Button>
            <Button size="large" icon={<IdcardOutlined />} onClick={() => setMemberTab('card')}>办理次卡</Button>
          </Space>
        </Col>
      </Row>
      {error && <Alert type="error" showIcon message={error} style={{ marginBottom: 16 }} action={<Button onClick={() => void load(1)}>重试</Button>} />}
      <Tabs activeKey={tab} onChange={setTab} size="large" items={[
        { key: 'today', label: '待收与日结' },
        { key: 'history', label: '历史收款' },
      ]} />
      {tab === 'history' ? (
        <div className="panel">
          <Space wrap style={{ marginBottom: 12 }}>
            <DatePicker.RangePicker
              value={[dayjs(histRange[0]), dayjs(histRange[1])]} allowClear={false}
              onChange={(d) => d && d[0] && d[1] && setHistRange([d[0].format('YYYY-MM-DD'), d[1].format('YYYY-MM-DD')])}
            />
            <Input placeholder="搜客户/宠物/手机号/单号" value={histQ} allowClear style={{ width: 230 }}
              onChange={(e) => setHistQ(e.target.value)} />
            <Select value={histMethod} style={{ width: 130 }} onChange={setHistMethod}
              options={[{ value: '', label: '全部方式' }, ...['wechat', 'alipay', 'cash', 'stored', 'other'].map((m) => ({ value: m, label: payLabel(m) }))]} />
            <Select value={histType} style={{ width: 140 }} onChange={setHistType}
              options={[{ value: '', label: '全部类型' }, ...Object.entries(TYPE_LABEL).filter(([k]) => k !== 'member').map(([value, label]) => ({ value, label }))]} />
            <Button onClick={() => loadHistory(1)}>查询</Button>
            <span className="muted small">默认最近 7 天，共 {histTotal} 笔</span>
          </Space>
          <Table
            rowKey="id" dataSource={hist}
            pagination={{
              current: histPage, pageSize: 20, total: histTotal, hideOnSinglePage: true,
              showTotal: (t) => `共 ${t} 笔`, onChange: (page) => void loadHistory(page),
            }}
            locale={{ emptyText: '这个时间段没有收款记录，换个日期范围或清空筛选再查。' }}
            onRow={(r) => ({ onClick: () => setHistDetail(r), style: { cursor: 'pointer' } })}
            columns={[
              { title: '时间', width: 150, render: (_: unknown, r: HistoryRow) => <span className="num">{fmtTimeBJ(r.time)}</span> },
              {
                title: '客户 / 宠物', width: 190,
                render: (_: unknown, r: HistoryRow) => (
                  <span><b>{r.pet?.name || ''}</b> <span className="muted">{r.customer?.name || '散客'} {r.customer?.phone || ''}</span></span>
                ),
              },
              { title: '类型', width: 100, render: (_: unknown, r: HistoryRow) => <Tag>{TYPE_LABEL[r.type] || r.type}</Tag> },
              {
                title: '应收 / 优惠', width: 150, align: 'right' as const,
                render: (_: unknown, r: HistoryRow) => (
                  <span className="num">{yuan(r.totalCents - (r.memberDiscountCents ?? 0) - r.cardCoveredCents)}
                    {(r.memberDiscountCents ?? 0) > 0 && <div className="muted small">会员折扣 -{yuan(r.memberDiscountCents)}</div>}
                    {r.discountCents > 0 && <div className="muted small">优惠 -{yuan(r.discountCents)}</div>}</span>
                ),
              },
              {
                title: '实收', width: 110, align: 'right' as const,
                render: (_: unknown, r: HistoryRow) => (
                  <span className="money" style={r.kind === 'refund' ? { color: '#e5484d' } : undefined}>
                    {r.kind === 'refund' ? '-' : ''}{yuan(r.amountCents)}
                  </span>
                ),
              },
              { title: '方式', width: 90, render: (_: unknown, r: HistoryRow) => payLabel(r.method) },
              { title: '操作人', width: 100, render: (_: unknown, r: HistoryRow) => r.operatorName || '—' },
              {
                title: '状态', width: 100,
                render: (_: unknown, r: HistoryRow) => (
                  <Tag color={r.kind === 'refund' ? 'red' : ORDER_STATUS[r.status]?.color}>
                    {r.kind === 'refund' ? '退款' : ORDER_STATUS[r.status]?.text || r.status}
                  </Tag>
                ),
              },
            ]}
          />
        </div>
      ) : (
      <Row gutter={16} align="top">
        <Col xs={24} xl={15}>
          <div className="panel">
            <h2 className="section-title">待收款（{ordersTotal}）</h2>
            <Table
              rowKey="id"
              dataSource={orders}
              pagination={{
                current: ordersPage, pageSize: 20, total: ordersTotal, hideOnSinglePage: true,
                showTotal: (t) => `共 ${t} 单`, onChange: (page) => void load(page),
              }}
              locale={{ emptyText: '没有待收单。接诊/洗护/零售挂账后会出现在这里。' }}
              columns={[
                {
                  title: '来源 / 客户', width: 220,
                  render: (_: unknown, o: Order) => (
                    <div>
                      <Tag>{SOURCE_LABEL[o.source || ''] || o.source || '订单'}</Tag>
                      <b>{o.petName || o.pet?.name || ''}</b>
                      <span className="muted"> {o.customerName || o.customer?.name || ''}</span>
                      <div className="muted small">{(o.items || []).map((i) => i.name).join('、') || fmtTimeBJ(o.createdAt)}</div>
                    </div>
                  ),
                },
                {
                  title: '状态', width: 90,
                  render: (_: unknown, o: Order) => (
                    <Tag color={ORDER_STATUS[o.status]?.color}>{ORDER_STATUS[o.status]?.text || o.status}</Tag>
                  ),
                },
                {
                  title: '应收', width: 120, align: 'right' as const,
                  render: (_: unknown, o: Order) => <span className="money">{yuan(due(o))}</span>,
                },
                {
                  title: '操作', width: 190,
                  render: (_: unknown, o: Order) => (
                    <Space>
                      <Button type="primary" onClick={() => setPaying(o)}>收款</Button>
                      <Button type="link" onClick={() => openRefund(o.id)}>退款</Button>
                      <Button type="link" danger onClick={() => cancelOrder(o)}>取消</Button>
                    </Space>
                  ),
                },
              ]}
            />
          </div>
        </Col>

        <Col xs={24} xl={9}>
          <div className="panel">
            <Row justify="space-between" align="middle" style={{ marginBottom: 8 }}>
              <Col><h2 className="section-title" style={{ margin: 0 }}>日结</h2></Col>
              <Col>
                <DatePicker
                  value={dayjs(date)}
                  allowClear={false}
                  onChange={(d) => d && setDate(d.format('YYYY-MM-DD'))}
                />
              </Col>
            </Row>
            <Table
              size="small"
              rowKey="method"
              dataSource={methodRows}
              pagination={false}
              columns={[
                { title: '收款方式', render: (_: unknown, r: DailyRow) => payLabel(r.method) },
                {
                  title: '笔数', width: 70, align: 'right' as const,
                  render: (_: unknown, r: DailyRow) => <span className="num">{r.count ?? '—'}</span>,
                },
                {
                  title: '金额', width: 120, align: 'right' as const,
                  render: (_: unknown, r: DailyRow) => <span className="money">{yuan(r.amountCents)}</span>,
                },
              ]}
            />
            <div className="divider-row">
              <Row justify="space-between"><Col className="muted">储值新办</Col><Col className="money">{yuan(daily?.rechargeCents)}</Col></Row>
              <Row justify="space-between" style={{ marginTop: 6 }}><Col className="muted">次卡新办</Col><Col className="money">{yuan(daily?.cardSaleCents)}</Col></Row>
              <Row justify="space-between" style={{ marginTop: 6 }}><Col className="muted">会员折扣{daily && daily.memberDiscountCount > 0 ? `（${daily.memberDiscountCount} 单）` : ''}</Col><Col className="money">-{yuan(daily?.memberDiscountCents)}</Col></Row>
              <Row justify="space-between" style={{ marginTop: 6 }}><Col className="muted">退款</Col><Col className="money" style={{ color: '#e5484d' }}>-{yuan(daily?.refundCents)}</Col></Row>
              <Row justify="space-between" style={{ marginTop: 10 }}>
                <Col><b>当日收款合计</b></Col>
                <Col className="money-lg">{yuan(daily?.totalCents)}</Col>
              </Row>
              <div className="muted small" style={{ marginTop: 6 }}>储值消费与次卡核销不产生现金流入，已按方式单列；新办储值/次卡的钱在收款方式里。</div>
            </div>
          </div>
        </Col>
      </Row>
      )}

      <Modal open={!!histDetail} title="收款明细" onCancel={() => setHistDetail(null)} footer={null} width={560}>
        {histDetail && (
          <div>
            <p className="muted" style={{ marginTop: 0 }}>
              {fmtTimeBJ(histDetail.time)}　{TYPE_LABEL[histDetail.type] || histDetail.type}　单号 {histDetail.orderId}
            </p>
            <p>{histDetail.pet?.name || ''}　{histDetail.customer?.name || '散客'} {histDetail.customer?.phone || ''}
              　操作人 {histDetail.operatorName || '—'}</p>
            <Table size="small" rowKey={(_, i) => String(i)} dataSource={histDetail.items || []} pagination={false}
              locale={{ emptyText: '无明细' }}
              columns={[
                { title: '项目', render: (_: unknown, i: NonNullable<HistoryRow['items']>[number]) => i.name },
                { title: '数量', width: 100, render: (_: unknown, i: NonNullable<HistoryRow['items']>[number]) => `${i.qty}${i.unit || ''}` },
                { title: '金额', width: 150, align: 'right' as const, render: (_: unknown, i: NonNullable<HistoryRow['items']>[number]) => (
                  (i.memberDiscountCents ?? 0) > 0
                    ? <span><span className="muted" style={{ textDecoration: 'line-through' }}>{yuan(i.amountCents)}</span> <span className="money">{yuan(i.amountCents - (i.memberDiscountCents ?? 0))}</span></span>
                    : <span className="money">{yuan(i.amountCents)}</span>
                ) },
              ]} />
            <div className="divider-row">
              <Row justify="space-between"><Col className="muted">合计</Col><Col className="money">{yuan(histDetail.totalCents)}</Col></Row>
              {(histDetail.memberDiscountCents ?? 0) > 0 && <Row justify="space-between" style={{ marginTop: 6 }}><Col className="muted">会员折扣</Col><Col className="money">-{yuan(histDetail.memberDiscountCents)}</Col></Row>}
              {histDetail.cardCoveredCents > 0 && <Row justify="space-between" style={{ marginTop: 6 }}><Col className="muted">次卡抵扣</Col><Col className="money">-{yuan(histDetail.cardCoveredCents)}</Col></Row>}
              {histDetail.discountCents > 0 && <Row justify="space-between" style={{ marginTop: 6 }}><Col className="muted">优惠</Col><Col className="money">-{yuan(histDetail.discountCents)}</Col></Row>}
              <Row justify="space-between" style={{ marginTop: 6 }}>
                <Col><b>{histDetail.kind === 'refund' ? '退款' : '实收'}（{payLabel(histDetail.method)}）</b></Col>
                <Col className="money-lg">{yuan(histDetail.amountCents)}</Col>
              </Row>
              {histDetail.refundedCents > 0 && <div className="muted small" style={{ marginTop: 6 }}>本单已退款 {yuan(histDetail.refundedCents)}</div>}
            </div>
            {histDetail.kind === 'pay' && (histDetail.paidCents > histDetail.refundedCents || histDetail.cardCoveredCents > 0) && (
              <Button danger style={{ marginTop: 16 }} onClick={() => {
                const oid = histDetail.orderId;
                setHistDetail(null);
                void openRefund(oid);
              }}>按明细退款</Button>
            )}
          </div>
        )}
      </Modal>

      {paying && (
        <PaymentModal
          open
          title={`收款 · ${paying.petName || paying.pet?.name || paying.customerName || ''}`}
          totalCents={due(paying)}
          allowCard={false}
          storedBalanceCents={paying.customer?.storedBalanceCents ?? null}
          customerName={paying.customerName || paying.customer?.name}
          loading={busy}
          onCancel={() => setPaying(null)}
          onConfirm={confirmPay}
        />
      )}
      {memberTab && (
        <MemberModal open tab={memberTab} onCancel={() => setMemberTab(null)} onDone={load} />
      )}

      <Modal
        open={!!refundData}
        title="按明细退款"
        onCancel={() => setRefundData(null)}
        onOk={doRefund}
        okText="确认退款"
        cancelText="取消"
        confirmLoading={busy}
        width={780}
      >
        {refundData && (
          <div>
            <p className="muted" style={{ marginTop: 0 }}>
              合计 {yuan(refundData.order.totalCents)}
              {(refundData.order.memberDiscountCents ?? 0) > 0 && <>，会员折扣 {yuan(refundData.order.memberDiscountCents)}（按折后实付退）</>}
              {refundData.order.discountCents > 0 && <>，优惠 {yuan(refundData.order.discountCents)}（已按明细分摊）</>}
              {refundData.order.cardCoveredCents > 0 && <>，次卡抵扣 {yuan(refundData.order.cardCoveredCents)}</>}
              ，已付 {yuan(refundData.order.paidCents)}
              {refundData.order.refundedCents > 0 && <>，已退款 {yuan(refundData.order.refundedCents)}</>}
              。只退一个商品就只填那一行的数量，其余不动。
            </p>
            <p className="muted small">
              原支付：{Object.entries(refundData.payMethods).length
                ? Object.entries(refundData.payMethods).map(([m, v]) => `${payLabel(m)} ${yuan(v)}`).join('、')
                : '无现金支付'}
              {refundData.order.cardCoveredCents > 0 && `、次卡抵扣 ${yuan(refundData.order.cardCoveredCents)}（退满抵扣行退回次数，不退现金）`}
            </p>
            <Space style={{ marginBottom: 10 }}>
              <Button size="small" onClick={() => {
                const next: Record<string, { qty: number; restock: boolean }> = {};
                refundData.items.forEach((i) => { next[i.orderItemId] = { qty: i.refundableQty, restock: refundSel[i.orderItemId]?.restock ?? i.canRestock }; });
                setRefundSel(next);
                const suggested = refundData.items.reduce((sum, i) => sum + suggestedFor(i, i.refundableQty), 0);
                setRefundAmount(Math.min(suggested, refundData.order.maxRefundCents) / 100);
              }}>全部退</Button>
              <Button size="small" onClick={() => {
                const next: Record<string, { qty: number; restock: boolean }> = {};
                refundData.items.forEach((i) => { next[i.orderItemId] = { qty: 0, restock: refundSel[i.orderItemId]?.restock ?? i.canRestock }; });
                setRefundSel(next); setRefundAmount(0);
              }}>清空</Button>
            </Space>
            <Table
              size="small" rowKey="orderItemId" dataSource={refundData.items} pagination={false}
              columns={[
                {
                  title: '明细', width: 230,
                  render: (_: unknown, i: RefundItem) => (
                    <div>
                      <b>{i.name}</b>
                      {i.redeemed && <Tag color="purple" style={{ marginLeft: 6 }}>次卡抵扣</Tag>}
                      <div className="muted small">
                        {yuan(i.priceCents)}/{i.unit || '件'}，共 {i.qty}{i.unit || ''}
                        {i.refundedQty > 0 && `，已退 ${i.refundedQty}${i.unit || ''}`}
                        {(i.memberDiscountCents ?? 0) > 0 && `，会员${i.discountRate ? `${i.discountRate}折` : '折扣'} -${yuan(i.memberDiscountCents)}`}
                        {i.discountShareCents > 0 && `，优惠分摊 -${yuan(i.discountShareCents)}`}
                      </div>
                    </div>
                  ),
                },
                {
                  title: '退货数量', width: 150,
                  render: (_: unknown, i: RefundItem) => (
                    <span>
                      <InputNumber min={0} max={i.refundableQty} step={Number.isInteger(i.qty) ? 1 : 0.1}
                        value={refundSel[i.orderItemId]?.qty || 0} style={{ width: 84 }}
                        disabled={i.refundableQty <= 0}
                        onChange={(v) => setRefundQty(i, Math.min(v ?? 0, i.refundableQty))} />
                      <span className="muted small"> / 可退 {i.refundableQty}{i.unit || ''}</span>
                    </span>
                  ),
                },
                {
                  title: '退回库存', width: 130,
                  render: (_: unknown, i: RefundItem) => i.canRestock ? (
                    <Checkbox
                      checked={!!refundSel[i.orderItemId]?.restock}
                      onChange={(e) => setRefundSel((prev) => ({
                        ...prev,
                        [i.orderItemId]: { qty: prev[i.orderItemId]?.qty || 0, restock: e.target.checked },
                      }))}>
                      退回库存
                    </Checkbox>
                  ) : <span className="muted small">{i.kind === 'drug' || i.kind === 'product' ? '未扣库存' : '无库存'}</span>,
                },
                {
                  title: '应退', width: 110, align: 'right' as const,
                  render: (_: unknown, i: RefundItem) => (
                    <span className="money">{yuan(suggestedFor(i, refundSel[i.orderItemId]?.qty || 0))}</span>
                  ),
                },
              ]}
            />
            <Space direction="vertical" style={{ width: '100%', marginTop: 16 }} size="middle">
              <span>
                退款金额（元）
                <InputNumber min={0} max={refundCap / 100} value={refundAmount}
                  onChange={(v) => setRefundAmount(v ?? 0)} style={{ width: 160, marginLeft: 8 }} />
                <span className="muted small" style={{ marginLeft: 8 }}>
                  按所选明细自动算，可改小，不得超过可退 {yuan(refundCap)}
                  {refundCardTimes > 0 && `；另退回次卡 ${refundCardTimes} 次`}
                </span>
              </span>
              <span>退回方式
                <Select value={refundMethod} onChange={setRefundMethod} style={{ width: 200, marginLeft: 8 }}
                  options={[
                    { value: 'wechat', label: '微信' }, { value: 'alipay', label: '支付宝' },
                    { value: 'cash', label: '现金' }, { value: 'other', label: '其他' },
                    { value: 'stored', label: '退回储值余额（本金）' },
                  ]} />
                {refundMethod === 'stored' && <span className="muted small" style={{ marginLeft: 8 }}>退回该客户储值账户本金</span>}
              </span>
            </Space>
          </div>
        )}
      </Modal>
    </div>
  );
}
