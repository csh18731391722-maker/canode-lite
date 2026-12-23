import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert, Button, Checkbox, Col, Form, Input, InputNumber, Modal, Row, Select, Space, Table, Tag, message,
} from 'antd';
import { DeleteOutlined, PlusOutlined } from '@ant-design/icons';
import { api, asList, normalizeCustomer, resetIdemKey, stableIdemKey, unwrap } from '../api';
import { useRevisitRefresh } from '../hooks';
import { errMsg, fmtTimeBJ, GROOM_STATUS, memberDiscountOf, ORDER_STATUS, speciesLabel, todayBJ, yuan, yuanNum, toCents } from '../utils';
import { useApp } from '../store';
import PetSearch, { SearchHit } from '../components/PetSearch';
import CatalogSearch from '../components/CatalogSearch';
import PaymentModal, { PaymentResult } from '../components/PaymentModal';
import AddPetModal from '../components/AddPetModal';
import type { CardAccount, CatalogItem, Customer, GroomingOrder, LineItem, Pet } from '../types';

/** 洗护：选宠物 -> 多项目一单 -> 收款（次卡结账核销）；今日列表含收费状态 */
export default function GroomingPage() {
  const { params, refreshDashboard } = useApp();
  const [pet, setPet] = useState<Pet | null>(null);
  const [customer, setCustomer] = useState<Customer | null>(null);
  const [items, setItems] = useState<LineItem[]>([]);
  const [today, setToday] = useState<GroomingOrder[]>([]);
  const [todayPage, setTodayPage] = useState(1);
  const [todayTotal, setTodayTotal] = useState(0);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [payOpen, setPayOpen] = useState(false);
  const [payTarget, setPayTarget] = useState<GroomingOrder | null>(null);
  const [cards, setCards] = useState<CardAccount[]>([]);
  const [redeem, setRedeem] = useState<Record<number, string>>({}); // itemIndex -> cardAccountId
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [addPetFor, setAddPetFor] = useState<Customer | null>(null);
  const [quickForm] = Form.useForm();
  const [newForm] = Form.useForm();

  const loadToday = useCallback(async (page = 1, silent = false) => {
    try {
      const d = await api.get<{ grooming?: GroomingOrder[]; total?: number }>(
        `/grooming?date=${todayBJ()}&page=${page}&pageSize=20`);
      setToday(asList<GroomingOrder>(d));
      setTodayTotal(d.total ?? 0);
      setTodayPage(page);
      setError('');
    } catch (e) {
      if (!silent) setError(errMsg(e));
    }
  }, []);

  useEffect(() => { void loadToday(); }, [loadToday]);

  // 切回洗护页/窗口聚焦：静默刷新今日列表，正在开的洗护单（宠物/项目/核销）原样保留
  useRevisitRefresh('grooming', () => { void loadToday(todayPage, true); });

  // 从挂号/客户页直达带 petId 时，尝试补全宠物信息
  useEffect(() => {
    if (params.petId && params.customerId) {
      api.get(`/customers/${params.customerId}`)
        .then((raw) => {
          const c = normalizeCustomer<Customer & Record<string, unknown>>(raw);
          setCustomer(c);
          setPet(c.pets?.find((x) => x.id === params.petId) || c.pets?.[0] || null);
          setCards(c.cards || []);
        })
        .catch(() => { /* 搜一次即可 */ });
    }
  }, [params.petId, params.customerId]);

  const pick = async (h: SearchHit) => {
    setPet(h.pet);
    setCustomer(h.customer);
    setRedeem({});
    if (h.customer.id) {
      try {
        const c = normalizeCustomer<Customer & Record<string, unknown>>(await api.get(`/customers/${h.customer.id}`));
        setCustomer(c);
        setCards(c.cards || []);
      } catch { setCards(h.customer.cards || []); }
    }
  };

  const totalCents = useMemo(() => items.reduce((s, i) => s + Math.round(i.priceCents * i.qty), 0), [items]);
  const redeemCents = useMemo(
    () => Object.keys(redeem).reduce((s, k) => s + Math.round((items[Number(k)]?.priceCents ?? 0) * (items[Number(k)]?.qty ?? 1)), 0),
    [redeem, items],
  );
  const groomingRate = customer?.memberDiscounts?.grooming ?? null;
  // 次卡抵扣行不参与会员折扣
  const memberDiscountCents = useMemo(
    () => items.reduce((sum, i, idx) => sum + (redeem[idx] !== undefined ? 0
      : memberDiscountOf(Math.round(i.priceCents * i.qty), groomingRate)), 0),
    [items, redeem, groomingRate],
  );

  const addItem = (cat: CatalogItem) => {
    if (cat.kind === 'package') {
      message.info('次卡套餐是售卡用的，请到收银页「办理次卡」；洗护结账时核销已有次卡。');
      return;
    }
    setItems((prev) => [...prev, {
      catalogItemId: cat.id, name: cat.name, unit: cat.unit || '次',
      priceCents: cat.priceCents, qty: 1, kind: cat.kind,
    }]);
  };

  const createOrder = async (): Promise<GroomingOrder> => {
    if (!pet) throw new Error('请先选宠物。');
    if (!items.length) throw new Error('请先加洗护项目。');
    return unwrap<GroomingOrder>(await api.post('/grooming', {
      petId: pet.id,
      items: items.map((i) => ({ catalogItemId: i.catalogItemId, name: i.name, unit: i.unit, priceCents: i.priceCents, qty: i.qty })),
    }), 'grooming');
  };

  const washFirst = async () => {
    setBusy(true);
    try {
      await createOrder();
      message.success('已开洗护单（先洗后收），洗完在右侧列表点收款。');
      setItems([]);
      setRedeem({});
      refreshDashboard();
      await loadToday();
    } catch (e) {
      message.error(errMsg(e));
    } finally { setBusy(false); }
  };

  const openPayNew = () => {
    if (!pet) { message.warning('请先选宠物。'); return; }
    if (!items.length) { message.warning('请先加洗护项目。'); return; }
    setPayTarget(null);
    setPayOpen(true);
  };

  const openPayExisting = async (g: GroomingOrder) => {
    setPayTarget(g);
    setItems((g.items || []).map((i) => ({ ...i })));
    setPet(g.pet || null);
    setCustomer(g.customer || g.pet?.customer || null);
    setRedeem({});
    const cid = g.customer?.id || g.pet?.customerId || g.pet?.customer?.id;
    if (cid) {
      try {
        const c = normalizeCustomer<Customer & Record<string, unknown>>(await api.get(`/customers/${cid}`));
        setCustomer(c);
        setCards(c.cards || []);
      } catch { setCards([]); }
    }
    setPayOpen(true);
  };

  const confirmPay = async (r: PaymentResult) => {
    setBusy(true);
    try {
      const order = payTarget || (await createOrder());
      // 结账失败重试时复用已建的洗护单，不再重复建单产生孤儿单
      if (!payTarget) setPayTarget(order);
      const cardRedemptions = Object.entries(redeem).map(([idx, cardAccountId]) => ({
        cardAccountId,
        // 后端按洗护单项目 id 核销（不是目录 id）；新单用建单返回的 items 对位
        itemId: order.items?.[Number(idx)]?.id || items[Number(idx)]?.id,
        visitItemIndex: Number(idx),
      }));
      // 稳定幂等键：同一洗护单结账失败重试复用同键（新单建单后 scope 仍按宠物，
      // 不随 payTarget 变化换键），响应丢失不重复收款/核销
      const payScope = payTarget ? `grooming-pay:${payTarget.id}` : `grooming-pay:new:${pet?.id || ''}`;
      await api.post(`/grooming/${order.id}/checkout`, {
        discountCents: r.discountCents,
        payment: { method: r.method, amountCents: r.payableCents },
        cardRedemptions,
        idempotencyKey: stableIdemKey(payScope),
      });
      resetIdemKey(payScope);
      message.success('洗护收款成功。');
      // 核销后刷新客户次卡剩余，避免左侧仍显示旧次数
      const cid = customer?.id || order.customerId;
      if (cid) {
        try {
          const c = normalizeCustomer<Customer & Record<string, unknown>>(await api.get(`/customers/${cid}`));
          setCustomer(c);
          setCards(c.cards || []);
        } catch { /* 刷新失败不挡收款结果 */ }
      }
      setPayOpen(false);
      setItems([]);
      setRedeem({});
      setPayTarget(null);
      refreshDashboard();
      await loadToday();
    } catch (e) {
      message.error(errMsg(e));
    } finally { setBusy(false); }
  };

  const changeStatus = async (g: GroomingOrder, status: string) => {
    try {
      await api.patch(`/grooming/${g.id}`, { status });
      await loadToday();
      refreshDashboard();
    } catch (e) {
      message.error(errMsg(e));
    }
  };

  const quickCreate = async (v: { name: string; phone: string; petName: string }) => {
    setBusy(true);
    try {
      const c = normalizeCustomer<Customer & Record<string, unknown>>(await api.post('/customers', {
        name: v.name.trim(), phone: v.phone.trim(), pet: { name: v.petName.trim(), species: '犬' },
      }));
      if (c.pets?.[0]) await pick({ pet: c.pets[0], customer: c });
      message.success('已建档并选中宠物。');
      quickForm.resetFields();
    } catch (e) {
      message.error(errMsg(e));
    } finally { setBusy(false); }
  };

  const createProject = async (v: { name: string; price: number }) => {
    setBusy(true);
    try {
      const cat = unwrap<CatalogItem>(await api.post('/catalog', {
        name: v.name.trim(), kind: 'service', unit: '次',
        priceCents: toCents(v.price), useGrooming: true, useMedical: false, useRetail: false,
      }), 'item');
      addItem(cat);
      setNewProjectOpen(false);
      newForm.resetFields();
      message.success('新项目已建并加入本单。');
    } catch (e) {
      message.error(errMsg(e));
    } finally { setBusy(false); }
  };

  const chargeTag = (g: GroomingOrder) => {
    const st = g.order?.status || (g.orderId ? 'unpaid' : null);
    if (!st) return <Tag color="orange">未收费</Tag>;
    return <Tag color={ORDER_STATUS[st]?.color}>{ORDER_STATUS[st]?.text || st}</Tag>;
  };

  const redeemExtra = cards.length > 0 && items.length > 0 ? (
    <div style={{ marginBottom: 12 }}>
      <div className="muted" style={{ marginBottom: 6 }}>
        次卡核销（客户通用，名下宠物都可用；{customer?.name} 持有：{cards.map((c) => `${c.packageName || c.name || '次卡'} 剩 ${c.remainingTimes} 次`).join('；')}）
      </div>
      {items.map((i, idx) => (
        <div key={idx} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '4px 0' }}>
          <Checkbox
            checked={!!redeem[idx]}
            onChange={(e) => setRedeem((r) => {
              const next = { ...r };
              if (e.target.checked) next[idx] = cards.find((c) => c.remainingTimes > 0)?.id || '';
              else delete next[idx];
              return next;
            })}
          >
            {i.name} {yuan(Math.round(i.priceCents * i.qty))}
          </Checkbox>
          {redeem[idx] !== undefined && (
            <Select
              size="small" style={{ width: 220 }} value={redeem[idx] || undefined} placeholder="选哪张次卡"
              onChange={(v) => setRedeem((r) => ({ ...r, [idx]: v }))}
              options={cards.map((c) => ({
                value: c.id,
                label: `${c.packageName || c.name || '次卡'}（剩 ${c.remainingTimes} 次）`,
                disabled: c.remainingTimes <= 0,
              }))}
            />
          )}
        </div>
      ))}
    </div>
  ) : undefined;

  return (
    <div>
      <h1 className="page-title">洗护</h1>
      <p className="page-sub">选宠物，多项目一单；次卡在结账时核销，不用先开待收单。</p>
      {error && <Alert type="warning" showIcon message={`今日洗护列表加载失败：${error}`} style={{ marginBottom: 16 }} />}

      <Row gutter={16} align="top">
        <Col xs={24} xl={14}>
          <div className="panel">
            <h2 className="section-title">1. 选宠物</h2>
            {pet ? (
              <Alert
                type="info" showIcon={false}
                message={<span><b>{pet.name}</b>　{[speciesLabel(pet.species), pet.breed].filter(Boolean).join(' · ')}
                  <span className="muted">　{customer?.name} {customer?.phone || ''}</span>
                  {cards.length > 0 && <span className="muted">　次卡：{cards.map((c) => `剩 ${c.remainingTimes} 次`).join('、')}</span>}
                  {groomingRate != null && groomingRate < 10 && <Tag color="blue" style={{ marginLeft: 8 }}>会员折扣：洗护 {groomingRate}折</Tag>}
                  <Button type="link" size="small" onClick={() => { setPet(null); setCustomer(null); setCards([]); }}>换一只</Button>
                  {customer && <Button type="link" size="small" onClick={() => setAddPetFor(customer)}>新增宠物</Button>}
                  {(customer?.pets || []).filter((x) => x.id !== pet.id).map((x) => (
                    <Button key={x.id} type="link" size="small" onClick={() => customer && pick({ pet: x, customer })}>改洗{x.name}</Button>
                  ))}</span>}
              />
            ) : (
              <>
                <PetSearch onPick={pick} onAddPet={(c) => setAddPetFor(c)} placeholder="搜客户姓名、手机号或宠物名，名下宠物逐只选" />
                <div className="divider-row">
                  <div className="muted" style={{ marginBottom: 8 }}>新客人快速建档（手机号 + 宠物名）：</div>
                  <Form form={quickForm} layout="inline" onFinish={quickCreate}>
                    <Form.Item name="name" rules={[{ required: true, message: '客户姓名' }]}>
                      <Input placeholder="客户姓名" style={{ width: 120 }} maxLength={255} />
                    </Form.Item>
                    <Form.Item name="phone" rules={[{ required: true, message: '手机号' }, { pattern: /^1\d{10}$/, message: '11 位手机号' }]}>
                      <Input placeholder="手机号" style={{ width: 140 }} maxLength={11} />
                    </Form.Item>
                    <Form.Item name="petName" rules={[{ required: true, message: '宠物名' }]}>
                      <Input placeholder="宠物名" style={{ width: 120 }} maxLength={255} />
                    </Form.Item>
                    <Button htmlType="submit" loading={busy}>建档并选中</Button>
                  </Form>
                </div>
              </>
            )}
          </div>

          <div className="panel">
            <h2 className="section-title">2. 选项目 <span className="muted small">只从洗护套餐类里选，可多选一单</span></h2>
            <Row gutter={8}>
              <Col flex="auto">
                <CatalogSearch use="grooming" placeholder="搜洗护项目（只搜洗护类），点一行加入" onPick={addItem} />
              </Col>
              <Col>
                <Button icon={<PlusOutlined />} onClick={() => setNewProjectOpen(true)}>新项目就地建</Button>
              </Col>
            </Row>
            <Table
              style={{ marginTop: 12 }}
              size="middle"
              rowKey={(_, i) => String(i)}
              dataSource={items}
              pagination={false}
              locale={{ emptyText: '还没有项目，在上方搜索加入，如洗澡、剪毛、药浴。' }}
              columns={[
                { title: '项目', render: (_: unknown, i: LineItem) => <b>{i.name}</b> },
                {
                  title: '价格（元）', width: 140,
                  render: (_: unknown, i: LineItem, idx: number) => (
                    <InputNumber min={0} value={yuanNum(i.priceCents)} style={{ width: 110 }}
                      onChange={(v) => setItems((prev) => prev.map((x, n) => n === idx ? { ...x, priceCents: toCents(v ?? 0) } : x))} />
                  ),
                },
                {
                  title: '数量', width: 110,
                  render: (_: unknown, i: LineItem, idx: number) => (
                    <InputNumber min={1} value={i.qty} style={{ width: 80 }}
                      onChange={(v) => setItems((prev) => prev.map((x, n) => n === idx ? { ...x, qty: v ?? 1 } : x))} />
                  ),
                },
                {
                  title: '金额', width: 150, align: 'right' as const,
                  render: (_: unknown, i: LineItem, idx: number) => {
                    const amt = Math.round(i.priceCents * i.qty);
                    const md = redeem[idx] !== undefined ? 0 : memberDiscountOf(amt, groomingRate);
                    return md > 0
                      ? <span><span className="muted" style={{ textDecoration: 'line-through' }}>{yuan(amt)}</span> <span className="money">{yuan(amt - md)}</span></span>
                      : <span className="money">{yuan(amt)}</span>;
                  },
                },
                {
                  title: '', width: 48,
                  render: (_: unknown, __: LineItem, idx: number) => (
                    <Button type="text" danger icon={<DeleteOutlined />}
                      onClick={() => setItems((prev) => prev.filter((_, n) => n !== idx))} />
                  ),
                },
              ]}
            />
            <div className="bottom-bar" style={{ marginTop: 12 }}>
              <span className="muted">合计</span>
              <span className="money-lg">{yuan(totalCents - memberDiscountCents)}</span>
              {memberDiscountCents > 0 && <span className="muted small">原价 {yuan(totalCents)}，会员折扣 -{yuan(memberDiscountCents)}（次卡抵扣行不打折）</span>}
              <div style={{ flex: 1 }} />
              <Button size="large" loading={busy} onClick={washFirst}>先洗后收</Button>
              <Button type="primary" size="large" style={{ height: 52, paddingInline: 40, fontSize: 16 }} onClick={openPayNew}>
                收款
              </Button>
            </div>
          </div>
        </Col>

        <Col xs={24} xl={10}>
          <div className="panel">
            <h2 className="section-title">今日洗护（{todayTotal}）</h2>
            <Table
              size="small"
              rowKey="id"
              dataSource={today}
              pagination={{
                current: todayPage, pageSize: 20, total: todayTotal, hideOnSinglePage: true,
                showTotal: (t) => `共 ${t} 单`, onChange: (page) => void loadToday(page),
              }}
              locale={{ emptyText: '今天还没有洗护单。' }}
              columns={[
                {
                  title: '宠物 / 项目',
                  render: (_: unknown, g: GroomingOrder) => (
                    <div>
                      <b>{g.pet?.name || '宠物'}</b>
                      <span className="muted"> {g.customer?.name || g.pet?.customer?.name || ''}</span>
                      <div className="muted small">
                        {(g.items || []).map((i) => i.name).join('、')} · {fmtTimeBJ(g.createdAt, false)}
                      </div>
                    </div>
                  ),
                },
                {
                  title: '状态', width: 150,
                  render: (_: unknown, g: GroomingOrder) => (
                    <Space direction="vertical" size={4}>
                      <Select
                        size="small" value={g.status} style={{ width: 96 }}
                        onChange={(v) => changeStatus(g, v)}
                        options={Object.entries(GROOM_STATUS).filter(([k]) => k !== 'cancelled')
                          .map(([value, s]) => ({ value, label: s.text }))}
                      />
                      {chargeTag(g)}
                    </Space>
                  ),
                },
                {
                  title: '操作', width: 84,
                  render: (_: unknown, g: GroomingOrder) => {
                    const st = g.order?.status;
                    if (st === 'paid') return <span className="muted small">已收款</span>;
                    return <Button type="primary" size="small" onClick={() => openPayExisting(g)}>收款</Button>;
                  },
                },
              ]}
            />
          </div>
        </Col>
      </Row>

      <PaymentModal
        open={payOpen}
        title={`洗护收款 · ${pet?.name || ''}`}
        totalCents={totalCents}
        memberDiscountCents={memberDiscountCents}
        memberRateLabel={groomingRate != null && groomingRate < 10 ? `洗护 ${groomingRate}折` : undefined}
        redeemedCents={redeemCents}
        allowCard={cards.some((c) => c.remainingTimes > 0)}
        cardHint={cards.length ? '上方勾选核销项目' : undefined}
        storedBalanceCents={customer?.storedBalanceCents ?? null}
        customerName={customer ? `${customer.name} ${customer.phone || ''}` : undefined}
        extra={redeemExtra}
        loading={busy}
        onCancel={() => setPayOpen(false)}
        onConfirm={confirmPay}
      />

      <AddPetModal customer={addPetFor} onCancel={() => setAddPetFor(null)}
        onDone={(newPet, c) => { setAddPetFor(null); void pick({ pet: newPet, customer: c }); }} />
      <Modal open={newProjectOpen} title="新建洗护项目" onCancel={() => setNewProjectOpen(false)} footer={null} destroyOnClose>
        <Form form={newForm} layout="vertical" onFinish={createProject}>
          <Form.Item name="name" label="项目名称" rules={[{ required: true, message: '请填项目名称' }]}>
            <Input placeholder="如 药浴" autoFocus maxLength={500} />
          </Form.Item>
          <Form.Item name="price" label="价格（元）" rules={[{ required: true, message: '请填价格' }]}>
            <InputNumber min={0} style={{ width: '100%' }} />
          </Form.Item>
          <Button type="primary" htmlType="submit" block size="large" loading={busy}>建好并加入本单</Button>
        </Form>
      </Modal>
    </div>
  );
}
