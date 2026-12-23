import React, { useCallback, useEffect, useState } from 'react';
import {
  Alert, AutoComplete, Button, Checkbox, Col, DatePicker, Form, Input, InputNumber, Modal, Row, Select, Space, Table, Tabs, Tag, message,
} from 'antd';
import { DeleteOutlined, ImportOutlined, PlusOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';
import { api, asList, resetIdemKey, stableIdemKey } from '../api';
import { errMsg, fmtTimeBJ, KIND_LABEL, todayBJ, useLabel, yuan, yuanNum, toCents } from '../utils';
import { useApp } from '../store';
import ExcelImportModal from '../components/ExcelImportModal';
import type { CatalogItem } from '../types';

type UseKey = 'retail' | 'grooming' | 'medical';
const TAB_OF: Record<UseKey, { label: string; newButtons: { kind: string; label: string }[] }> = {
  retail: { label: '商品', newButtons: [{ kind: 'product', label: '新建商品' }] },
  grooming: {
    label: '洗护套餐',
    newButtons: [{ kind: 'service', label: '新建单次项目' }, { kind: 'package', label: '新建次卡套餐' }],
  },
  medical: {
    label: '医疗',
    newButtons: [{ kind: 'drug', label: '新建药品' }, { kind: 'service', label: '新建处置项目' }],
  },
};

interface PurchaseRow {
  key: number;
  catalogItemId?: string;
  name: string;
  isNew: boolean;
  unit: string;
  priceYuan: number;
  use: UseKey;
  qty: number;
  costYuan: number;
  expiryDate?: string;
}

const REASON_LABEL: Record<string, string> = {
  purchase: '进货', retail: '零售销售', dispense: '就诊扣减', grooming: '洗护消耗',
  refund_restock: '退货回库', adjust: '盘点调整', seed: '期初',
};
interface MovementRow {
  id: string; time: string; itemName: string; unit?: string; deltaQty: number;
  reason: string; refId?: string | null; note?: string; operatorName?: string; balanceAfter: number;
}

let rowSeq = 1;
const emptyRow = (): PurchaseRow => ({
  key: rowSeq++, name: '', isNew: true, unit: '', priceYuan: 0, use: 'retail', qty: 1, costYuan: 0,
});

/** 库存：三类用途页签（条目可多用途）+ 多行进货行内建品 + Excel 导入 + 低库存/近效期提醒 */
export default function InventoryPage() {
  const { params } = useApp();
  const [tab, setTab] = useState<UseKey>((params.inventoryTab as UseKey) || 'retail');
  const [items, setItems] = useState<CatalogItem[]>([]);
  const [itemsTotal, setItemsTotal] = useState(0);
  const [itemsPage, setItemsPage] = useState(1);
  const [catalogQ, setCatalogQ] = useState('');
  const [lowAlerts, setLowAlerts] = useState<{ total: number; rows: CatalogItem[] }>({ total: 0, rows: [] });
  const [purchaseOptions, setPurchaseOptions] = useState<CatalogItem[]>([]);
  const [purchases, setPurchases] = useState<Record<string, unknown>[]>([]);
  const [purchaseTotal, setPurchaseTotal] = useState(0);
  const [purchasePage, setPurchasePage] = useState(1);
  const [purchaseRange, setPurchaseRange] = useState<[string, string] | null>(null);
  const [movements, setMovements] = useState<MovementRow[]>([]);
  const [movementTotal, setMovementTotal] = useState(0);
  const [movementPage, setMovementPage] = useState(1);
  const [movementQ, setMovementQ] = useState('');
  const [movementReason, setMovementReason] = useState('');
  const [movementRange, setMovementRange] = useState<[string, string]>([dayjs().subtract(29, 'day').format('YYYY-MM-DD'), todayBJ()]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [editItem, setEditItem] = useState<CatalogItem | null>(null);
  const [newKind, setNewKind] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [purchaseOpen, setPurchaseOpen] = useState(!!params.openPurchase);
  const [rows, setRows] = useState<PurchaseRow[]>([emptyRow(), emptyRow(), emptyRow()]);
  const [supplier, setSupplier] = useState('');
  const [adjustItem, setAdjustItem] = useState<CatalogItem | null>(null);
  const [form] = Form.useForm();
  const [adjustForm] = Form.useForm();

  const loadTab = useCallback(async (use: UseKey, page = 1, q = '') => {
    try {
      const qs = new URLSearchParams({ use, page: String(page), pageSize: '20' });
      if (q.trim()) qs.set('q', q.trim());
      const d = await api.get<{ items?: CatalogItem[]; total?: number }>(`/catalog?${qs.toString()}`);
      setItems(asList<CatalogItem>(d));
      setItemsTotal(d.total ?? 0);
      setItemsPage(page);
      setError('');
    } catch (e) {
      setError(errMsg(e));
      setItems([]);
    }
  }, []);

  const loadAlerts = useCallback(async () => {
    try {
      const d = await api.get<{ lowTotal?: number; low?: CatalogItem[] }>('/catalog/alerts');
      setLowAlerts({ total: d.lowTotal ?? 0, rows: d.low || [] });
    } catch { setLowAlerts({ total: 0, rows: [] }); }
  }, []);

  const loadPurchasesFirst = useCallback(async () => {
    try {
      const p = await api.get<{ purchases: Record<string, unknown>[]; total: number }>('/purchases?page=1&pageSize=10');
      setPurchases(p.purchases || []);
      setPurchaseTotal(p.total || 0);
      setPurchasePage(1);
    } catch { setPurchases([]); }
  }, []);

  useEffect(() => { void loadTab(tab, 1, catalogQ); }, [tab]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { void loadAlerts(); void loadPurchasesFirst(); }, [loadAlerts, loadPurchasesFirst]);
  useEffect(() => {
    const t = window.setTimeout(() => void loadTab(tab, 1, catalogQ), 320);
    return () => window.clearTimeout(t);
  }, [catalogQ]); // eslint-disable-line react-hooks/exhaustive-deps

  const reload = async () => { await Promise.all([loadTab(tab, itemsPage, catalogQ), loadAlerts(), loadPurchasesFirst()]); };

  const loadPurchases = useCallback(async (page: number, range: [string, string] | null) => {
    const qs = new URLSearchParams({ page: String(page), pageSize: '10' });
    if (range) { qs.set('from', range[0]); qs.set('to', range[1]); }
    try {
      const p = await api.get<{ purchases: Record<string, unknown>[]; total: number }>(`/purchases?${qs.toString()}`);
      setPurchases(p.purchases || []);
      setPurchaseTotal(p.total || 0);
      setPurchasePage(page);
    } catch (e) { message.error(errMsg(e)); }
  }, []);

  const loadMovements = useCallback(async (page: number) => {
    const qs = new URLSearchParams({
      page: String(page), pageSize: '20', from: movementRange[0], to: movementRange[1],
    });
    if (movementQ.trim()) qs.set('q', movementQ.trim());
    if (movementReason) qs.set('reason', movementReason);
    try {
      const d = await api.get<{ rows: MovementRow[]; total: number }>(`/stock/movements?${qs.toString()}`);
      setMovements(d.rows || []);
      setMovementTotal(d.total || 0);
      setMovementPage(page);
    } catch (e) { message.error(errMsg(e)); }
  }, [movementRange, movementQ, movementReason]);
  useEffect(() => { void loadMovements(1); }, [loadMovements]);

  const alerts = { low: lowAlerts.rows, lowTotal: lowAlerts.total, soon: [] as CatalogItem[] };

  const openNew = (kind: string) => {
    setNewKind(kind);
    setEditItem(null);
    form.resetFields();
    form.setFieldsValue({
      kind,
      unit: kind === 'service' || kind === 'package' ? '次' : '',
      uses: [tab === 'retail' ? 'useRetail' : tab === 'grooming' ? 'useGrooming' : 'useMedical'],
      cardTimes: kind === 'package' ? 10 : undefined,
    });
  };

  const openEdit = (item: CatalogItem) => {
    setEditItem(item);
    setNewKind(null);
    form.setFieldsValue({
      name: item.name,
      kind: item.kind,
      unit: item.unit,
      priceYuan: yuanNum(item.priceCents),
      barcode: item.barcode || '',
      stockQty: item.stockQty ?? 0,
      uses: [
        item.useMedical && 'useMedical',
        item.useGrooming && 'useGrooming',
        item.useRetail && 'useRetail',
      ].filter(Boolean),
      cardTimes: item.cardTimes ?? undefined,
      lowStockThreshold: item.lowStockThreshold ?? 5,
    });
  };

  const saveItem = async (v: Record<string, unknown>) => {
    const uses = (v.uses as string[]) || [];
    if (!uses.length) { message.warning('至少勾选一个用途（医疗/洗护/商品，可多选）。'); return; }
    const payload = {
      name: String(v.name).trim(),
      kind: v.kind,
      unit: v.unit || '',
      priceCents: toCents(Number(v.priceYuan || 0)),
      barcode: (v.barcode as string) || null,
      useMedical: uses.includes('useMedical'),
      useGrooming: uses.includes('useGrooming'),
      useRetail: uses.includes('useRetail'),
      cardTimes: v.cardTimes ? Number(v.cardTimes) : null,
      lowStockThreshold: v.lowStockThreshold != null ? Number(v.lowStockThreshold) : null,
      ...(editItem ? {} : { stockQty: Number(v.stockQty || 0) }),
    };
    setBusy(true);
    try {
      if (editItem) await api.patch(`/catalog/${editItem.id}`, payload);
      else await api.post('/catalog', payload);
      message.success(editItem ? '已保存。' : '已新建。');
      setEditItem(null);
      setNewKind(null);
      await reload();
    } catch (e) {
      message.error(errMsg(e));
    } finally { setBusy(false); }
  };

  const submitPurchase = async () => {
    const valid = rows.filter((r) => r.name.trim() && r.qty > 0);
    if (!valid.length) { message.warning('进货单至少填一行（名称和数量）。'); return; }
    setBusy(true);
    try {
      await api.post('/purchases', {
        supplier: supplier.trim() || undefined,
        items: valid.map((r) => ({
          ...(r.catalogItemId && !r.isNew
            ? { catalogItemId: r.catalogItemId }
            : {
              newItem: {
                name: r.name.trim(),
                unit: r.unit,
                priceCents: toCents(r.priceYuan),
                kind: r.use === 'medical' ? 'drug' : 'product',
                useMedical: r.use === 'medical',
                useGrooming: r.use === 'grooming',
                useRetail: r.use === 'retail',
              },
            }),
          qty: r.qty,
          costCents: toCents(r.costYuan),
          expiryDate: r.expiryDate || undefined,
        })),
        // 稳定幂等键：进货过账失败重试复用同键，响应丢失不重复加库存
        idempotencyKey: stableIdemKey('purchases'),
      });
      resetIdemKey('purchases');
      message.success(`进货单已过账，${valid.length} 个品种已加库存。`);
      setPurchaseOpen(false);
      setRows([emptyRow(), emptyRow(), emptyRow()]);
      setSupplier('');
      await reload();
    } catch (e) {
      message.error(errMsg(e));
    } finally { setBusy(false); }
  };

  const searchPurchaseOptions = async (name: string) => {
    if (!name.trim()) { setPurchaseOptions([]); return; }
    try {
      const d = await api.get<{ items?: CatalogItem[] }>(
        `/catalog?q=${encodeURIComponent(name.trim())}&page=1&pageSize=20`);
      setPurchaseOptions(asList<CatalogItem>(d));
    } catch { setPurchaseOptions([]); }
  };

  const pickPurchaseItem = (row: PurchaseRow, name: string): PurchaseRow => {
    const found = purchaseOptions.find((i) => i.name === name.trim());
    if (found) {
      return {
        ...row, name: found.name, catalogItemId: found.id, isNew: false,
        unit: found.unit || row.unit, priceYuan: yuanNum(found.priceCents),
        use: found.useMedical ? 'medical' : found.useGrooming ? 'grooming' : 'retail',
      };
    }
    return { ...row, name, catalogItemId: undefined, isNew: true };
  };

  const doAdjust = async (v: { newQty: number; reason: string }) => {
    if (!adjustItem) return;
    setBusy(true);
    try {
      await api.post('/stock/adjust', { catalogItemId: adjustItem.id, newQty: v.newQty, reason: v.reason || '盘点调整' });
      message.success('库存已调整。');
      setAdjustItem(null);
      await reload();
    } catch (e) {
      message.error(errMsg(e));
    } finally { setBusy(false); }
  };

  const presets = async () => {
    setBusy(true);
    try {
      const r = await api.post<{ created?: number }>('/catalog/presets');
      message.success(`常用项目与药品已预置${r?.created != null ? `（新建 ${r.created} 条）` : ''}。`);
      await reload();
    } catch (e) {
      message.error(errMsg(e));
    } finally { setBusy(false); }
  };

  const stockCell = (i: CatalogItem) => {
    if (i.kind === 'service' || i.kind === 'package') return <span className="muted">不扣库存</span>;
    const low = (i.stockQty ?? 0) <= (i.lowStockThreshold ?? 5);
    return (
      <span className="num" style={low ? { color: '#fa8c16', fontWeight: 700 } : undefined}>
        {i.stockQty ?? 0}{i.unit || ''}{low ? '（偏低）' : ''}
      </span>
    );
  };

  return (
    <div>
      <Row justify="space-between" align="middle">
        <Col>
          <h1 className="page-title">库存管理</h1>
          <p className="page-sub">一份库存三类用途：商品 / 洗护套餐 / 医疗。条目可多用途，如驱虫滴剂既接诊用也零售。</p>
        </Col>
        <Col>
          <Space>
            <Button onClick={presets} loading={busy}>预置常用项目</Button>
            <Button icon={<ImportOutlined />} onClick={() => setImportOpen(true)}>Excel 导入目录</Button>
            <Button type="primary" size="large" onClick={() => setPurchaseOpen(true)}>录入进货</Button>
          </Space>
        </Col>
      </Row>

      {(alerts.lowTotal > 0 || alerts.soon.length > 0) && (
        <Alert
          type="warning" showIcon style={{ marginBottom: 16 }}
          message={[
            alerts.low.length ? `低库存 ${alerts.lowTotal} 项：${alerts.low.map((i) => `${i.name}（${useLabel(i)}，剩 ${i.stockQty ?? 0}）`).join('、')}${alerts.lowTotal > alerts.low.length ? ' 等' : ''}` : '',
            alerts.soon.length ? `近效期 ${alerts.soon.length} 项：${alerts.soon.slice(0, 6).map((i) => `${i.name}（${dayjs(i.expiryDate).format('YYYY-MM-DD')}）`).join('、')}` : '',
          ].filter(Boolean).join('；')}
        />
      )}
      {error && <Alert type="error" showIcon message={`目录加载失败：${error}`} style={{ marginBottom: 16 }} action={<Button onClick={reload}>重试</Button>} />}

      <div className="panel">
        <Tabs
          activeKey={tab}
          onChange={(k) => setTab(k as UseKey)}
          items={(Object.keys(TAB_OF) as UseKey[]).map((k) => ({ key: k, label: TAB_OF[k].label }))}
          tabBarExtraContent={
            <Space>
              {TAB_OF[tab].newButtons.map((b) => (
                <Button key={b.kind} icon={<PlusOutlined />} onClick={() => openNew(b.kind)}>{b.label}</Button>
              ))}
            </Space>
          }
        />
        <Input
          placeholder={`搜${TAB_OF[tab].label}名称或条码`}
          value={catalogQ} allowClear style={{ width: 320, marginBottom: 12 }}
          onChange={(e) => setCatalogQ(e.target.value)}
        />
        <span className="muted small" style={{ marginLeft: 10 }}>共 {itemsTotal} 条</span>
        <Table
          rowKey="id"
          dataSource={items}
          pagination={{
            current: itemsPage, pageSize: 20, total: itemsTotal, hideOnSinglePage: true,
            showTotal: (t) => `共 ${t} 条`, onChange: (page) => void loadTab(tab, page, catalogQ),
          }}
          locale={{ emptyText: `暂无${TAB_OF[tab].label}条目，点右上角新建，或用预置/Excel 导入。` }}
          columns={[
            {
              title: '名称', width: 280,
              render: (_: unknown, i: CatalogItem) => (
                <div>
                  <b>{i.name}</b>
                  <Tag style={{ marginLeft: 8 }}>{KIND_LABEL[i.kind] || i.kind}</Tag>
                  {i.kind === 'package' && <span className="muted small">{i.cardTimes ?? '?'} 次</span>}
                  {i.barcode && <div className="muted small">条码 {i.barcode}</div>}
                </div>
              ),
            },
            {
              title: '用途', width: 150,
              render: (_: unknown, i: CatalogItem) => useLabel(i),
            },
            {
              title: '售价', width: 120, align: 'right' as const,
              render: (_: unknown, i: CatalogItem) => <span className="money">{yuan(i.priceCents)}{i.unit ? <span className="muted small"> /{i.unit}</span> : null}</span>,
            },
            { title: '库存', width: 140, render: (_: unknown, i: CatalogItem) => stockCell(i) },
            {
              title: '操作', width: 150,
              render: (_: unknown, i: CatalogItem) => (
                <Space>
                  <Button type="link" size="small" onClick={() => openEdit(i)}>编辑</Button>
                  {(i.kind === 'drug' || i.kind === 'product') && (
                    <Button type="link" size="small" onClick={() => {
                      setAdjustItem(i);
                      adjustForm.setFieldsValue({ newQty: i.stockQty ?? 0, reason: '盘点调整' });
                    }}>盘点</Button>
                  )}
                </Space>
              ),
            },
          ]}
        />
      </div>

      <div className="panel">
        <Row justify="space-between" align="middle" style={{ marginBottom: 10 }}>
          <Col><h2 className="section-title" style={{ margin: 0 }}>进货记录</h2></Col>
          <Col>
            <Space>
              <DatePicker.RangePicker
                value={purchaseRange ? [dayjs(purchaseRange[0]), dayjs(purchaseRange[1])] : null}
                onChange={(d) => {
                  const range: [string, string] | null = d && d[0] && d[1]
                    ? [d[0].format('YYYY-MM-DD'), d[1].format('YYYY-MM-DD')] : null;
                  setPurchaseRange(range);
                  void loadPurchases(1, range);
                }}
              />
              <span className="muted small">共 {purchaseTotal} 单</span>
            </Space>
          </Col>
        </Row>
        <Table
          size="small"
          rowKey={(r) => String(r.id)}
          dataSource={purchases}
          locale={{ emptyText: '这个时间段没有进货记录。' }}
          pagination={{
            current: purchasePage, pageSize: 10, total: purchaseTotal, hideOnSinglePage: true,
            onChange: (page) => void loadPurchases(page, purchaseRange),
          }}
          columns={[
            { title: '时间', width: 160, render: (_: unknown, r: Record<string, unknown>) => fmtTimeBJ(r.createdAt as string) },
            { title: '供应商', width: 200, render: (_: unknown, r: Record<string, unknown>) => (r.supplier as string) || '—' },
            {
              title: '明细',
              render: (_: unknown, r: Record<string, unknown>) => {
                const its = (r.items as { name?: string; qty?: number }[]) || [];
                return its.map((i) => `${i.name || '条目'}×${i.qty ?? ''}`).join('、') || `${its.length} 行`;
              },
            },
            {
              title: '进货成本', width: 120, align: 'right' as const,
              render: (_: unknown, r: Record<string, unknown>) => <span className="money">{yuan(r.totalCostCents as number)}</span>,
            },
          ]}
        />
      </div>

      <div className="panel">
        <h2 className="section-title">库存流水</h2>
        <Space wrap style={{ marginBottom: 12 }}>
          <Input placeholder="搜商品名/条码" value={movementQ} allowClear style={{ width: 200 }}
            onChange={(e) => setMovementQ(e.target.value)} onPressEnter={() => loadMovements(1)} />
          <Select value={movementReason} style={{ width: 150 }} onChange={setMovementReason}
            options={[{ value: '', label: '全部类型' },
              ...Object.entries(REASON_LABEL).map(([value, label]) => ({ value, label }))]} />
          <DatePicker.RangePicker
            value={[dayjs(movementRange[0]), dayjs(movementRange[1])]} allowClear={false}
            onChange={(d) => d && d[0] && d[1] && setMovementRange([d[0].format('YYYY-MM-DD'), d[1].format('YYYY-MM-DD')])}
          />
          <Button onClick={() => loadMovements(1)}>查询</Button>
          <span className="muted small">默认最近 30 天，共 {movementTotal} 条，只读查询不改库存</span>
        </Space>
        <Table
          size="small" rowKey="id" dataSource={movements}
          scroll={{ x: 1170 }}
          locale={{ emptyText: '这个条件下没有库存流水，换个日期或清空筛选再查。' }}
          pagination={{
            current: movementPage, pageSize: 20, total: movementTotal, hideOnSinglePage: true,
            onChange: (page) => void loadMovements(page),
          }}
          columns={[
            { title: '时间', width: 150, render: (_: unknown, r: MovementRow) => <span className="num">{fmtTimeBJ(r.time)}</span> },
            { title: '商品', width: 220, render: (_: unknown, r: MovementRow) => <b>{r.itemName}</b> },
            { title: '类型', width: 100, render: (_: unknown, r: MovementRow) => <Tag>{REASON_LABEL[r.reason] || r.reason}</Tag> },
            {
              title: '变动数量', width: 110, align: 'right' as const,
              render: (_: unknown, r: MovementRow) => (
                <span className="num" style={{ color: r.deltaQty >= 0 ? '#389e0d' : '#e5484d', fontWeight: 600 }}>
                  {r.deltaQty >= 0 ? '+' : ''}{r.deltaQty}{r.unit || ''}
                </span>
              ),
            },
            {
              title: '变动后库存', width: 120, align: 'right' as const,
              render: (_: unknown, r: MovementRow) => <span className="num">{r.balanceAfter}{r.unit || ''}</span>,
            },
            { title: '关联单号', width: 190, render: (_: unknown, r: MovementRow) => <span className="muted small">{r.refId || '—'}</span> },
            { title: '操作人', width: 100, render: (_: unknown, r: MovementRow) => r.operatorName || '—' },
            { title: '备注', width: 180, render: (_: unknown, r: MovementRow) => <span className="muted small">{r.note || ''}</span> },
          ]}
        />
      </div>

      {/* 新建/编辑条目 */}
      <Modal
        open={!!editItem || !!newKind}
        title={editItem ? `编辑：${editItem.name}` : TAB_OF[tab].newButtons.find((b) => b.kind === newKind)?.label || '新建条目'}
        onCancel={() => { setEditItem(null); setNewKind(null); }}
        footer={null}
        destroyOnClose
        width={560}
      >
        <Form form={form} layout="vertical" onFinish={saveItem}>
          <Row gutter={12}>
            <Col span={14}>
              <Form.Item name="name" label="名称" rules={[{ required: true, message: '请填名称' }]}>
                <Input placeholder="如 阿莫西林克拉维酸钾片" maxLength={500} showCount />
              </Form.Item>
            </Col>
            <Col span={10}>
              <Form.Item name="kind" label="类型">
                <Select options={Object.entries(KIND_LABEL).map(([value, label]) => ({ value, label }))} />
              </Form.Item>
            </Col>
          </Row>
          <Row gutter={12}>
            <Col span={8}>
              <Form.Item name="priceYuan" label="售价（元）" rules={[{ required: true, message: '请填售价' }]}>
                <InputNumber min={0} style={{ width: '100%' }} />
              </Form.Item>
            </Col>
            <Col span={8}>
              <Form.Item name="unit" label="单位">
                <Input placeholder="片 / 盒 / 次 / 袋" maxLength={50} />
              </Form.Item>
            </Col>
            <Col span={8}>
              {!editItem && (
                <Form.Item name="stockQty" label="初始库存">
                  <InputNumber min={0} style={{ width: '100%' }} />
                </Form.Item>
              )}
              {editItem && (
                <Form.Item name="lowStockThreshold" label="低库存提醒线">
                  <InputNumber min={0} style={{ width: '100%' }} />
                </Form.Item>
              )}
            </Col>
          </Row>
          <Form.Item name="uses" label="用途（可多选，一份库存多处调用）" rules={[{ required: true, message: '至少选一个用途' }]}>
            <Checkbox.Group options={[
              { label: '医疗（接诊开方）', value: 'useMedical' },
              { label: '洗护（洗护开单）', value: 'useGrooming' },
              { label: '商品（零售扫码）', value: 'useRetail' },
            ]} />
          </Form.Item>
          <Row gutter={12}>
            <Col span={12}>
              <Form.Item name="barcode" label="条码（零售扫码用，可不填）">
                <Input placeholder="扫码枪扫入或手填" maxLength={100} />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="cardTimes" label="次卡次数（次卡套餐填）">
                <InputNumber min={1} style={{ width: '100%' }} placeholder="如 10" />
              </Form.Item>
            </Col>
          </Row>
          <Button type="primary" htmlType="submit" block size="large" loading={busy}>
            {editItem ? '保存修改' : '新建'}
          </Button>
        </Form>
      </Modal>

      {/* 多行进货 */}
      <Modal
        open={purchaseOpen}
        title="录入进货（多行一张单，新品行内建档）"
        onCancel={() => setPurchaseOpen(false)}
        width={980}
        destroyOnClose
        footer={[
          <Button key="c" onClick={() => setPurchaseOpen(false)}>取消</Button>,
          <Button key="ok" type="primary" size="large" loading={busy} onClick={submitPurchase}>整单过账入库</Button>,
        ]}
      >
        <Row gutter={12} style={{ marginBottom: 12 }}>
          <Col span={8}>
            <Input placeholder="供应商（可不填）" maxLength={500} value={supplier} onChange={(e) => setSupplier(e.target.value)} />
          </Col>
          <Col>
            <span className="muted">输入名称搜索并点选已有条目入已有库存；新名称行内建品。洗护套餐不进货、不扣库存。</span>
          </Col>
        </Row>
        <Table
          size="small"
          rowKey="key"
          dataSource={rows}
          pagination={false}
          columns={[
            {
              title: '名称', width: 220,
              render: (_: unknown, r: PurchaseRow) => (
                <span>
                  <AutoComplete
                    value={r.name} placeholder="商品/药品名（输入搜索已有条目）" maxLength={500}
                    options={purchaseOptions.map((i) => ({ value: i.name, label: `${i.name}（库存 ${i.stockQty ?? 0}${i.unit || ''}）` }))}
                    onSearch={(v) => void searchPurchaseOptions(v)}
                    onSelect={(v) => setRows((prev) => prev.map((x) => x.key === r.key ? pickPurchaseItem(x, v) : x))}
                    onChange={(v) => setRows((prev) => prev.map((x) => x.key === r.key
                      ? { ...x, name: v, catalogItemId: undefined, isNew: true } : x))}
                    style={{ width: '100%' }}
                  />
                  {r.name && <Tag color={r.isNew ? 'blue' : 'green'} style={{ marginTop: 4 }}>{r.isNew ? '新品建档' : '已有条目'}</Tag>}
                </span>
              ),
            },
            {
              title: '类别', width: 110,
              render: (_: unknown, r: PurchaseRow) => (
                <Select value={r.use} style={{ width: 100 }} disabled={!r.isNew}
                  onChange={(v) => setRows((prev) => prev.map((x) => x.key === r.key ? { ...x, use: v } : x))}
                  options={[{ value: 'retail', label: '商品' }, { value: 'medical', label: '医疗' }, { value: 'grooming', label: '洗护' }]} />
              ),
            },
            {
              title: '单位', width: 84,
              render: (_: unknown, r: PurchaseRow) => (
                <Input value={r.unit} placeholder="盒" maxLength={50}
                  onChange={(e) => setRows((prev) => prev.map((x) => x.key === r.key ? { ...x, unit: e.target.value } : x))} />
              ),
            },
            {
              title: '售价(元)', width: 104,
              render: (_: unknown, r: PurchaseRow) => (
                <InputNumber min={0} value={r.priceYuan} style={{ width: 92 }}
                  onChange={(v) => setRows((prev) => prev.map((x) => x.key === r.key ? { ...x, priceYuan: v ?? 0 } : x))} />
              ),
            },
            {
              title: '进价(元)', width: 104,
              render: (_: unknown, r: PurchaseRow) => (
                <InputNumber min={0} value={r.costYuan} style={{ width: 92 }}
                  onChange={(v) => setRows((prev) => prev.map((x) => x.key === r.key ? { ...x, costYuan: v ?? 0 } : x))} />
              ),
            },
            {
              title: '数量', width: 92,
              render: (_: unknown, r: PurchaseRow) => (
                <InputNumber min={0} value={r.qty} style={{ width: 80 }}
                  onChange={(v) => setRows((prev) => prev.map((x) => x.key === r.key ? { ...x, qty: v ?? 0 } : x))} />
              ),
            },
            {
              title: '效期', width: 140,
              render: (_: unknown, r: PurchaseRow) => (
                <DatePicker style={{ width: 128 }} placeholder="可选"
                  onChange={(d) => setRows((prev) => prev.map((x) => x.key === r.key ? { ...x, expiryDate: d?.format('YYYY-MM-DD') } : x))} />
              ),
            },
            {
              title: '', width: 44,
              render: (_: unknown, r: PurchaseRow) => (
                <Button type="text" danger icon={<DeleteOutlined />}
                  onClick={() => setRows((prev) => prev.filter((x) => x.key !== r.key))} />
              ),
            },
          ]}
        />
        <Button icon={<PlusOutlined />} style={{ marginTop: 12 }}
          onClick={() => setRows((prev) => [...prev, emptyRow()])}>
          加一行
        </Button>
        <span className="muted" style={{ marginLeft: 12 }}>
          本单进货成本合计 <span className="money">{yuan(rows.reduce((s, r) => s + toCents(r.costYuan) * r.qty, 0))}</span>
        </span>
      </Modal>

      {/* 盘点调整 */}
      <Modal open={!!adjustItem} title={`盘点调整：${adjustItem?.name || ''}`}
        onCancel={() => setAdjustItem(null)} footer={null} destroyOnClose>
        <Form form={adjustForm} layout="vertical" onFinish={doAdjust}>
          <Form.Item name="newQty" label={`实际库存数量（当前 ${adjustItem?.stockQty ?? 0}${adjustItem?.unit || ''}）`}
            rules={[{ required: true, message: '请填实际数量' }]}>
            <InputNumber min={0} style={{ width: '100%' }} />
          </Form.Item>
          <Form.Item name="reason" label="原因">
            <Input placeholder="如 月末盘点" />
          </Form.Item>
          <Button type="primary" htmlType="submit" block size="large" loading={busy}>确认调整</Button>
        </Form>
      </Modal>

      {importOpen && (
        <ExcelImportModal open kind="catalog" onCancel={() => setImportOpen(false)} onDone={reload} />
      )}
    </div>
  );
}
