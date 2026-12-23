import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert, Button, Col, Input, InputNumber, Pagination, Row, Space, Table, Tag, message,
} from 'antd';
import { BarcodeOutlined, DeleteOutlined, PauseCircleOutlined } from '@ant-design/icons';
import { api, asList, normalizeCustomer, resetIdemKey, stableIdemKey, unwrap, ApiError } from '../api';
import { clearDraft, loadDraft, saveDraft } from '../drafts';
import { useRevisitRefresh } from '../hooks';
import { errMsg, memberDiscountOf, yuan, yuanNum, toCents } from '../utils';
import { useApp } from '../store';
import CatalogSearch from '../components/CatalogSearch';
import PetSearch, { SearchHit } from '../components/PetSearch';
import PaymentModal, { PaymentResult } from '../components/PaymentModal';
import type { CatalogItem, Customer, LineItem, Order } from '../types';

/** 零售：扫码聚焦只匹配商品；非商品明确提示；购物车 + 挂单 */
interface RetailDraft {
  cart: LineItem[];
  customer: Customer | null;
  resumedHeldId: string | null;
}

export default function RetailPage() {
  const { refreshDashboard, user, org } = useApp();
  const draftScope = { orgId: org?.id, userId: user?.id };
  const [cart, setCart] = useState<LineItem[]>([]);
  const [scan, setScan] = useState('');
  const [scanWarn, setScanWarn] = useState('');
  const [products, setProducts] = useState<CatalogItem[]>([]);
  const [held, setHeld] = useState<Order[]>([]);
  const [customer, setCustomer] = useState<Customer | null>(null);
  const [payOpen, setPayOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [resumedHeldId, setResumedHeldId] = useState<string | null>(null);
  const [productsPage, setProductsPage] = useState(1);
  const [productsTotal, setProductsTotal] = useState(0);
  const [heldPage, setHeldPage] = useState(1);
  const [heldTotal, setHeldTotal] = useState(0);
  const scanRef = useRef<HTMLInputElement>(null);

  const focusScan = () => window.setTimeout(() => scanRef.current?.focus(), 60);

  const loadProducts = useCallback(async (page = 1) => {
    try {
      const p = await api.get<{ items?: CatalogItem[]; total?: number }>(`/catalog?use=retail&page=${page}&pageSize=20`);
      setProducts(asList<CatalogItem>(p));
      setProductsTotal(p.total ?? 0);
      setProductsPage(page);
    } catch { /* 商品列表失败不挡扫码 */ }
  }, []);

  const loadHeld = useCallback(async (page = 1) => {
    try {
      const h = await api.get<{ orders?: Order[]; total?: number }>(`/orders?status=held&source=retail&page=${page}&pageSize=20`);
      setHeld(asList<Order>(h));
      setHeldTotal(h.total ?? 0);
      setHeldPage(page);
    } catch { /* 挂单失败不挡零售 */ }
  }, []);

  const load = useCallback(async () => {
    await Promise.all([loadProducts(productsPage), loadHeld(heldPage)]);
  }, [loadProducts, loadHeld, productsPage, heldPage]);

  useEffect(() => { void loadProducts(1); void loadHeld(1); focusScan(); }, [loadProducts, loadHeld]); // eslint-disable-line react-hooks/exhaustive-deps

  // 购物车草稿：刷新/重开浏览器后恢复（按组织+账号存一份）；结账/挂单成功后购物车清空即清草稿
  const draftRestoredRef = useRef(false);
  useEffect(() => {
    if (draftRestoredRef.current || !org?.id || !user?.id) return;
    draftRestoredRef.current = true;
    const draft = loadDraft<RetailDraft>({ orgId: org.id, userId: user.id }, 'retail-cart');
    if (draft && Array.isArray(draft.cart) && draft.cart.length) {
      setCart(draft.cart);
      setResumedHeldId(draft.resumedHeldId || null);
      if (draft.customer?.id) {
        setCustomer(draft.customer);
        // 储值/折扣可能已变，静默重拉客户最新数据
        api.get(`/customers/${draft.customer.id}`)
          .then((c) => setCustomer(normalizeCustomer<Customer & Record<string, unknown>>(c)))
          .catch(() => { /* 用草稿里的客户信息结账 */ });
      }
      message.info('已恢复未结账的购物车草稿。');
    }
  }, [org?.id, user?.id]);

  useEffect(() => {
    if (!draftRestoredRef.current) return;
    const t = window.setTimeout(() => {
      if (!cart.length && !customer) clearDraft(draftScope, 'retail-cart');
      else saveDraft(draftScope, 'retail-cart', undefined, { cart, customer, resumedHeldId } satisfies RetailDraft);
    }, 400);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cart, customer, resumedHeldId]);

  // 切回零售页/窗口聚焦：静默刷新商品库存与挂单列表，购物车原样保留
  useRevisitRefresh('retail', () => { void load(); });

  const totalCents = useMemo(() => cart.reduce((s, i) => s + Math.round(i.priceCents * i.qty), 0), [cart]);
  const retailRate = customer?.memberDiscounts?.retail ?? null;
  const memberDiscountCents = useMemo(
    () => cart.reduce((sum, i) => sum + memberDiscountOf(Math.round(i.priceCents * i.qty), retailRate), 0),
    [cart, retailRate],
  );

  const addToCart = (cat: CatalogItem) => {
    setScanWarn('');
    setCart((prev) => {
      const idx = prev.findIndex((i) => i.catalogItemId === cat.id);
      if (idx >= 0) return prev.map((i, n) => (n === idx ? { ...i, qty: i.qty + 1 } : i));
      return [...prev, {
        catalogItemId: cat.id, name: cat.name, unit: cat.unit || '',
        priceCents: cat.priceCents, qty: 1, kind: cat.kind,
      }];
    });
    message.success(`已加入：${cat.name}`);
    focusScan();
  };

  const doScan = async () => {
    const code = scan.trim();
    if (!code) return;
    setScan('');
    try {
      const item = unwrap<CatalogItem>(await api.get(`/catalog/barcode/${encodeURIComponent(code)}?use=retail`), 'item');
      addToCart(item);
    } catch (e) {
      if (e instanceof ApiError && (e.status === 422 || e.status === 404)) {
        // 非零售条目：后端返回明确提示（含其用途），原样展示，不进购物车
        setScanWarn(errMsg(e));
      } else {
        setScanWarn(errMsg(e));
      }
      focusScan();
    }
  };

  const hold = async () => {
    if (!cart.length) { message.warning('购物车是空的。'); return; }
    setBusy(true);
    try {
      await api.post('/retail/hold', {
        customerId: customer?.id,
        items: cart.map((i) => ({ catalogItemId: i.catalogItemId, name: i.name, unit: i.unit, priceCents: i.priceCents, qty: i.qty })),
      });
      message.success('已挂单，客人回来点右侧挂单继续结账。');
      setCart([]);
      setCustomer(null);
      setResumedHeldId(null);
      await load();
      focusScan();
    } catch (e) {
      message.error(errMsg(e));
    } finally { setBusy(false); }
  };

  const resume = async (o: Order) => {
    let items = o.items || [];
    if (!items.length) {
      try {
        const d = unwrap<Order>(await api.get(`/orders/${o.id}`), 'order');
        items = d.items || [];
      } catch { /* 取不到明细时保持空购物车 */ }
    }
    setCart(items.map((i) => ({ ...i })));
    setResumedHeldId(o.id);
    const heldCustomerId = (o as { customerId?: string }).customerId || o.customer?.id;
    if (heldCustomerId) {
      try {
        setCustomer(normalizeCustomer<Customer & Record<string, unknown>>(await api.get(`/customers/${heldCustomerId}`)));
      } catch { /* 客户取回失败按散客结账 */ }
    }
    message.info('挂单已取回购物车，收款后原挂单自动取消。');
    focusScan();
  };

  const confirmPay = async (r: PaymentResult) => {
    setBusy(true);
    try {
      await api.post('/retail/checkout', {
        customerId: customer?.id,
        items: cart.map((i) => ({ catalogItemId: i.catalogItemId, name: i.name, unit: i.unit, priceCents: i.priceCents, qty: i.qty })),
        discountCents: r.discountCents,
        payment: { method: r.method, amountCents: r.payableCents },
        // 稳定幂等键：结账失败重试复用同键，响应丢失不重复扣库存/收款
        idempotencyKey: stableIdemKey('retail-checkout'),
      });
      resetIdemKey('retail-checkout');
      clearDraft(draftScope, 'retail-cart');
      if (resumedHeldId) {
        await api.post(`/orders/${resumedHeldId}/cancel`).catch(() => undefined);
      }
      message.success('零售收款成功，库存已扣减。');
      setPayOpen(false);
      setCart([]);
      setCustomer(null);
      setResumedHeldId(null);
      refreshDashboard();
      await load();
      focusScan();
    } catch (e) {
      message.error(errMsg(e));
    } finally { setBusy(false); }
  };

  const pickCustomer = async (h: SearchHit) => {
    setCustomer(h.customer);
    if (h.customer.id) {
      try {
        const c = normalizeCustomer<Customer & Record<string, unknown>>(await api.get(`/customers/${h.customer.id}`));
        setCustomer(c);
      } catch { /* 用搜索结果即可 */ }
    }
  };

  return (
    <div>
      <h1 className="page-title">零售</h1>
      <p className="page-sub">扫码只匹配商品类；扫到药品/洗护项目会提示去对应模块开单，不进购物车。</p>

      <Row gutter={16} align="top">
        <Col xs={24} xl={14}>
          <div className="panel">
            <Input
              ref={scanRef as never}
              size="large"
              style={{ height: 52, fontSize: 16 }}
              prefix={<BarcodeOutlined />}
              placeholder="扫码枪扫条码，或输入条码后回车"
              value={scan}
              autoFocus
              onChange={(e) => setScan(e.target.value)}
              onPressEnter={doScan}
            />
            {scanWarn && (
              <Alert type="warning" showIcon closable style={{ marginTop: 12 }}
                message={scanWarn} onClose={() => setScanWarn('')} />
            )}
            <div style={{ marginTop: 14, maxWidth: 520 }}>
              <CatalogSearch use="retail" placeholder="没条码时搜商品名（只搜商品类）" onPick={addToCart} />
            </div>
            <div className="divider-row">
              <div className="muted" style={{ marginBottom: 8 }}>常用商品（点一行加入购物车，共 {productsTotal} 种）</div>
              {products.length === 0 && <div className="muted">暂无商品。到库存管理-商品新建，或用开业预置/Excel 导入。</div>}
              <div style={{ maxHeight: 420, overflow: 'auto' }}>
                {products.map((p) => {
                  const low = (p.stockQty ?? 0) <= (p.lowStockThreshold ?? 5);
                  return (
                    <div key={p.id} className="result-row" onClick={() => addToCart(p)}>
                      <div style={{ flex: 1 }}>
                        <b>{p.name}</b>
                        <span className="muted small">　库存 {p.stockQty ?? 0}{p.unit || ''}</span>
                        {low && <Tag color="orange" style={{ marginLeft: 8 }}>库存偏低</Tag>}
                        {(p.stockQty ?? 0) <= 0 && <Tag color="red">已售完</Tag>}
                      </div>
                      <span className="money">{yuan(p.priceCents)}</span>
                    </div>
                  );
                })}
              </div>
              {productsTotal > 20 && (
                <Pagination size="small" current={productsPage} pageSize={20} total={productsTotal}
                  showTotal={(t) => `共 ${t} 种`} onChange={(page) => void loadProducts(page)}
                  style={{ marginTop: 10 }} />
              )}
            </div>
          </div>

          {heldTotal > 0 && (
            <div className="panel">
              <h2 className="section-title">挂单（{heldTotal}）</h2>
              {held.map((o) => (
                <div key={o.id} className="todo-row" onClick={() => void resume(o)}>
                  <Tag>挂单</Tag>
                  <span style={{ flex: 1 }}>{(o.items || []).map((i) => `${i.name}×${i.qty}`).join('、') || '商品'}</span>
                  <span className="money">{yuan(o.totalCents - (o.memberDiscountCents ?? 0))}</span>
                  <Button type="link" size="small">取回结账</Button>
                </div>
              ))}
              {heldTotal > 20 && (
                <Pagination size="small" current={heldPage} pageSize={20} total={heldTotal}
                  showTotal={(t) => `共 ${t} 单`} onChange={(page) => void loadHeld(page)}
                  style={{ marginTop: 10 }} />
              )}
            </div>
          )}
        </Col>

        <Col xs={24} xl={10}>
          <div className="panel">
            <h2 className="section-title">购物车</h2>
            <Table
              size="small"
              rowKey={(_, i) => String(i)}
              dataSource={cart}
              pagination={false}
              locale={{ emptyText: '扫码或点左侧商品加入购物车。' }}
              columns={[
                { title: '商品', render: (_: unknown, i: LineItem) => <b>{i.name}</b> },
                {
                  title: '单价', width: 104,
                  render: (_: unknown, i: LineItem, idx: number) => (
                    <InputNumber size="small" min={0} value={yuanNum(i.priceCents)} style={{ width: 88 }}
                      onChange={(v) => setCart((prev) => prev.map((x, n) => n === idx ? { ...x, priceCents: toCents(v ?? 0) } : x))} />
                  ),
                },
                {
                  title: '数量', width: 96,
                  render: (_: unknown, i: LineItem, idx: number) => (
                    <InputNumber size="small" min={1} value={i.qty} style={{ width: 72 }}
                      onChange={(v) => setCart((prev) => prev.map((x, n) => n === idx ? { ...x, qty: v ?? 1 } : x))} />
                  ),
                },
                {
                  title: '金额', width: 140, align: 'right' as const,
                  render: (_: unknown, i: LineItem) => {
                    const amt = Math.round(i.priceCents * i.qty);
                    const md = memberDiscountOf(amt, retailRate);
                    return md > 0
                      ? <span><span className="muted" style={{ textDecoration: 'line-through' }}>{yuan(amt)}</span> <span className="money">{yuan(amt - md)}</span></span>
                      : <span className="money">{yuan(amt)}</span>;
                  },
                },
                {
                  title: '', width: 40,
                  render: (_: unknown, __: LineItem, idx: number) => (
                    <Button type="text" size="small" danger icon={<DeleteOutlined />}
                      onClick={() => setCart((prev) => prev.filter((_, n) => n !== idx))} />
                  ),
                },
              ]}
            />
            <div className="divider-row">
              {customer ? (
                <Alert type="info" showIcon={false}
                  message={<span>客户：<b>{customer.name}</b> {customer.phone || ''}
                    {customer.storedBalanceCents != null && <>　储值余额 {yuan(customer.storedBalanceCents)}</>}
                    {retailRate != null && retailRate < 10 && <Tag color="blue" style={{ marginLeft: 8 }}>会员折扣：零售 {retailRate}折</Tag>}
                    <Button type="link" size="small" onClick={() => setCustomer(null)}>改为散客</Button></span>} />
              ) : (
                <>
                  <div className="muted" style={{ marginBottom: 8 }}>散客不用选客户（无会员折扣）；要扣储值或享会员折扣时在这里选，不用重开单。</div>
                  <PetSearch onPick={pickCustomer} placeholder="选客户（扣储值/会员折扣时需要）" />
                </>
              )}
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginTop: 16 }}>
              <div>
                <div className="small muted">合计{memberDiscountCents > 0 && <>（原价 {yuan(totalCents)}，会员折扣 -{yuan(memberDiscountCents)}）</>}</div>
                <div className="money-lg">{yuan(totalCents - memberDiscountCents)}</div>
              </div>
              <div style={{ flex: 1 }} />
              <Button size="large" icon={<PauseCircleOutlined />} loading={busy} onClick={hold}>挂单</Button>
              <Button
                type="primary" size="large" style={{ height: 52, paddingInline: 40, fontSize: 16 }}
                disabled={!cart.length}
                onClick={() => setPayOpen(true)}
              >
                收款
              </Button>
            </div>
          </div>
        </Col>
      </Row>

      <PaymentModal
        open={payOpen}
        title="零售收款"
        totalCents={totalCents}
        memberDiscountCents={memberDiscountCents}
        memberRateLabel={retailRate != null && retailRate < 10 ? `零售 ${retailRate}折` : undefined}
        allowCard={false}
        storedBalanceCents={customer?.storedBalanceCents ?? null}
        customerName={customer ? `${customer.name} ${customer.phone || ''}` : '散客'}
        loading={busy}
        onCancel={() => setPayOpen(false)}
        onConfirm={confirmPay}
      />
    </div>
  );
}
