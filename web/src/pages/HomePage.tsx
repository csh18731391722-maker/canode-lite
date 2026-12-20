import React, { useCallback, useEffect, useState } from 'react';
import { Alert, Button, Col, Form, Input, Row, Select, Tag, message } from 'antd';
import {
  CheckCircleOutlined, ImportOutlined, MedicineBoxOutlined, RightOutlined, ShoppingCartOutlined,
} from '@ant-design/icons';
import { api, asList, normalizeCustomer, unwrap } from '../api';
import { errMsg, fmtTimeBJ, GROOM_STATUS, speciesLabel, todayBJ, VISIT_STATUS, yuan } from '../utils';
import { useApp } from '../store';
import PetSearch, { SearchHit } from '../components/PetSearch';
import ExcelImportModal from '../components/ExcelImportModal';
import AddPetModal from '../components/AddPetModal';
import type { Customer, GroomingOrder, Order, Pet, Visit } from '../types';

/** 挂号（工作台）：老客点宠物进接诊；新客四项建档；右侧待办 + 开业引导 */
export default function HomePage() {
  const { nav, dashboard, refreshDashboard } = useApp();
  const [waiting, setWaiting] = useState<Visit[]>([]);
  const [unpaid, setUnpaid] = useState<Order[]>([]);
  const [grooming, setGrooming] = useState<GroomingOrder[]>([]);
  const [todoTotals, setTodoTotals] = useState({ waiting: 0, unpaid: 0, grooming: 0 });
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState(false);
  const [importKind, setImportKind] = useState<'customers' | 'catalog' | null>(null);
  const [addPetFor, setAddPetFor] = useState<Customer | null>(null);
  const [form] = Form.useForm();

  const load = useCallback(async () => {
    try {
      const [v, o, g] = await Promise.allSettled([
        api.get<{ visits?: Visit[]; total?: number }>('/visits?status=waiting&page=1&pageSize=10'),
        api.get<{ orders?: Order[]; total?: number }>('/orders?status=unpaid,partial,held&page=1&pageSize=10'),
        api.get<{ grooming?: GroomingOrder[]; total?: number }>(`/grooming?date=${todayBJ()}&status=waiting,doing&page=1&pageSize=10`),
      ]);
      if (v.status === 'fulfilled') setWaiting(asList<Visit>(v.value));
      if (o.status === 'fulfilled') setUnpaid(asList<Order>(o.value));
      if (g.status === 'fulfilled') setGrooming(asList<GroomingOrder>(g.value));
      setTodoTotals({
        waiting: v.status === 'fulfilled' ? v.value.total ?? 0 : 0,
        unpaid: o.status === 'fulfilled' ? o.value.total ?? 0 : 0,
        grooming: g.status === 'fulfilled' ? g.value.total ?? 0 : 0,
      });
      if ([v, o, g].every((r) => r.status === 'rejected')) {
        setLoadError('待办数据加载失败，后端服务可能未启动。挂号搜索仍可尝试，或稍后刷新。');
      } else setLoadError('');
    } catch { /* 上面已处理 */ }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const startVisit = async (petId: string) => {
    setBusy(true);
    try {
      const visit = unwrap<Visit>(await api.post('/visits', { petId }), 'visit');
      refreshDashboard();
      nav('visit', { visitId: visit.id });
    } catch (e) {
      message.error(errMsg(e));
    } finally { setBusy(false); }
  };

  const pickOld = (h: SearchHit) => { if (h.pet.id) void startVisit(h.pet.id); };

  const createNew = async (v: { name: string; phone: string; petName: string; species: string }) => {
    setBusy(true);
    try {
      const c = normalizeCustomer<Customer & Record<string, unknown>>(await api.post('/customers', {
        name: v.name.trim(),
        phone: v.phone.trim(),
        pet: { name: v.petName.trim(), species: v.species },
      }));
      const petId = c.pets?.[0]?.id;
      if (!petId) {
        message.success('档案已建好，请在上方搜索宠物进入接诊。');
        form.resetFields();
        return;
      }
      message.success(`已为 ${v.name} 建档，正在进入接诊。`);
      form.resetFields();
      await startVisit(petId);
    } catch (e) {
      message.error(errMsg(e));
    } finally { setBusy(false); }
  };

  const presets = async () => {
    setBusy(true);
    try {
      const r = await api.post<{ created?: number }>('/catalog/presets');
      message.success(`常用项目与药品已预置${r?.created != null ? `（新建 ${r.created} 条）` : ''}，价格可在库存管理里改。`);
      refreshDashboard();
    } catch (e) {
      message.error(errMsg(e));
    } finally { setBusy(false); }
  };

  const onboarding = (dashboard.raw.onboarding || {}) as Record<string, unknown>;
  const guideDone = (key: string) => onboarding[key] === true || (key === 'presets' && onboarding.hasCatalog === true);

  return (
    <div>
      <h1 className="page-title">挂号</h1>
      <p className="page-sub">老客户搜一下，名下每只宠物各一行，点哪只接诊哪只；新宠物就地新增。新客户填四项建档进接诊。</p>
      {loadError && <Alert type="warning" showIcon message={loadError} style={{ marginBottom: 16 }} />}

      <Row gutter={16} align="top">
        <Col xs={24} xl={16}>
          <div className="panel">
            <h2 className="section-title">老客户</h2>
            <PetSearch
              large
              autoFocus
              placeholder="输入客户姓名、手机号或宠物名，点宠物进接诊"
              onPick={pickOld}
              onAddPet={(c) => setAddPetFor(c)}
              extraAction={(h) => (
                <span onClick={(e) => e.stopPropagation()} style={{ display: 'flex', gap: 4 }}>
                  <Button type="link" onClick={() => nav('grooming', { petId: h.pet.id, customerId: h.customer.id })}>洗护</Button>
                  <Button type="primary" loading={busy} onClick={() => h.pet.id && startVisit(h.pet.id)}>接诊</Button>
                </span>
              )}
            />
          </div>

          <div className="panel">
            <h2 className="section-title">新客户建档</h2>
            <Form form={form} layout="vertical" onFinish={createNew} initialValues={{ species: '犬' }}>
              <Row gutter={12}>
                <Col span={6}>
                  <Form.Item name="name" label="客户姓名" rules={[{ required: true, message: '请填客户姓名' }]}>
                    <Input size="large" placeholder="如 张三" maxLength={255} />
                  </Form.Item>
                </Col>
                <Col span={6}>
                  <Form.Item name="phone" label="手机号" rules={[
                    { required: true, message: '请填手机号' },
                    { pattern: /^1\d{10}$/, message: '手机号应为 11 位' },
                  ]}>
                    <Input size="large" placeholder="11 位手机号" maxLength={11} />
                  </Form.Item>
                </Col>
                <Col span={6}>
                  <Form.Item name="petName" label="宠物名" rules={[{ required: true, message: '请填宠物名' }]}>
                    <Input size="large" placeholder="如 豆豆" maxLength={255} />
                  </Form.Item>
                </Col>
                <Col span={6}>
                  <Form.Item name="species" label="物种" rules={[{ required: true }]}>
                    <Select size="large" options={[{ value: '犬', label: '犬' }, { value: '猫', label: '猫' }, { value: '其他', label: '其他' }]} />
                  </Form.Item>
                </Col>
              </Row>
              <Button type="primary" htmlType="submit" size="large" loading={busy} style={{ height: 48, paddingInline: 32 }}>
                建档并接诊
              </Button>
              <span className="muted" style={{ marginLeft: 12 }}>品种、体重接诊时再补，不耽误看病。</span>
            </Form>
          </div>
        </Col>

        <Col xs={24} xl={8}>
          <div className="panel">
            <h2 className="section-title">今日待办</h2>
            {waiting.length === 0 && unpaid.length === 0 && grooming.length === 0 && (
              <div className="muted">暂无待办。客人到了在左侧挂号即可。</div>
            )}
            {waiting.map((v) => (
              <div key={v.id} className="todo-row" onClick={() => nav('visit', { visitId: v.id })}>
                <Tag color={VISIT_STATUS.waiting.color}>待接诊</Tag>
                <span style={{ flex: 1 }}>{v.pet?.name || '宠物'} <span className="muted">{v.customer?.name || v.pet?.customer?.name || ''}</span></span>
                <span className="muted small">{fmtTimeBJ(v.createdAt, false)}</span>
                <RightOutlined className="muted" />
              </div>
            ))}
            {unpaid.map((o) => (
              <div key={o.id} className="todo-row" onClick={() => nav('cashier')}>
                <Tag color="gold">待收款</Tag>
                <span style={{ flex: 1 }}>{o.petName || o.pet?.name || o.customerName || o.customer?.name || '客户'}</span>
                <span className="money">{yuan(Math.max(0, o.totalCents - (o.memberDiscountCents ?? 0) - (o.discountCents ?? 0) - (o.cardCoveredCents ?? 0) - (o.paidCents ?? 0)))}</span>
                <RightOutlined className="muted" />
              </div>
            ))}
            {(todoTotals.waiting > waiting.length || todoTotals.unpaid > unpaid.length || todoTotals.grooming > grooming.length) && (
              <div className="muted small" style={{ marginBottom: 8 }}>
                待办较多，这里每类只显示前 10 条（待接诊 {todoTotals.waiting}、待收款 {todoTotals.unpaid}、洗护 {todoTotals.grooming}），
                到接诊 / 收银 / 洗护页翻页处理。
              </div>
            )}
            {grooming.map((g) => (
              <div key={g.id} className="todo-row" onClick={() => nav('grooming')}>
                <Tag color={GROOM_STATUS[g.status]?.color || 'blue'}>{GROOM_STATUS[g.status]?.text || '洗护'}</Tag>
                <span style={{ flex: 1 }}>{g.pet?.name || '宠物'} <span className="muted">{(g.items || []).map((i) => i.name).join('、')}</span></span>
                <RightOutlined className="muted" />
              </div>
            ))}
          </div>

          <div className="panel">
            <h2 className="section-title">开业准备</h2>
            <div className="check-row">
              {guideDone('presets') ? <CheckCircleOutlined style={{ color: '#1fad66', marginTop: 3 }} /> : <MedicineBoxOutlined style={{ marginTop: 3 }} />}
              <div style={{ flex: 1 }}>
                <div>预置常用项目与药品</div>
                <div className="muted small">诊查费、疫苗、常用药、洗护项目一次备齐，价格可改。</div>
              </div>
              <Button onClick={presets} loading={busy}>一键预置</Button>
            </div>
            <div className="check-row">
              <ShoppingCartOutlined style={{ marginTop: 3 }} />
              <div style={{ flex: 1 }}>
                <div>录入第一批进货</div>
                <div className="muted small">多行进货单一次录完，新品行内建档。</div>
              </div>
              <Button onClick={() => nav('inventory', { openPurchase: true })}>去进货</Button>
            </div>
            <div className="check-row">
              <ImportOutlined style={{ marginTop: 3 }} />
              <div style={{ flex: 1 }}>
                <div>Excel 导入老客户</div>
                <div className="muted small">姓名、手机号、宠物名、物种、品种五列。</div>
              </div>
              <Button onClick={() => setImportKind('customers')}>导入客户</Button>
            </div>
            <div className="check-row">
              <ImportOutlined style={{ marginTop: 3 }} />
              <div style={{ flex: 1 }}>
                <div>Excel 导入商品目录</div>
                <div className="muted small">名称、单位、售价、用途、条码、库存。</div>
              </div>
              <Button onClick={() => setImportKind('catalog')}>导入目录</Button>
            </div>
          </div>
        </Col>
      </Row>

      <AddPetModal customer={addPetFor} onCancel={() => setAddPetFor(null)}
        onDone={(pet: Pet) => { setAddPetFor(null); void startVisit(pet.id); }} />
      {importKind && (
        <ExcelImportModal
          open
          kind={importKind}
          onCancel={() => setImportKind(null)}
          onDone={() => { refreshDashboard(); void load(); }}
        />
      )}
    </div>
  );
}
