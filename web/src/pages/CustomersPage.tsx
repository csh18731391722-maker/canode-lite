import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert, Button, Col, Form, Input, InputNumber, Modal, Pagination, Row, Select, Space, Spin, Table, Tag, Timeline, message,
} from 'antd';
import { PlusOutlined, SearchOutlined } from '@ant-design/icons';
import { api, asList, normalizeCustomer, unwrap } from '../api';
import { errMsg, fmtTimeBJ, ORDER_STATUS, rateText, SOURCE_LABEL, speciesLabel, vitalsText, yuan } from '../utils';
import { useApp } from '../store';
import MemberModal from '../components/MemberModal';
import type { Customer, Pet } from '../types';

interface HistoryRow {
  id: string;
  petId?: string;
  petName?: string;
  vitals?: string;
  time?: string;
  source: string;
  title: string;
  amountCents?: number;
  status?: string;
}

function parseHistory(detail: Record<string, unknown>): HistoryRow[] {
  const rows: HistoryRow[] = [];
  const push = (arr: unknown, source: string, titleFn: (r: Record<string, unknown>) => string) => {
    asList<Record<string, unknown>>(arr).forEach((r) => {
      rows.push({
        id: String(r.id || Math.random()),
        time: (r.createdAt as string) || (r.date as string),
        source: (r.source as string) || source,
        title: titleFn(r),
        amountCents: typeof r.totalCents === 'number' ? r.totalCents : undefined,
        status: r.status as string,
      });
    });
  };
  if (Array.isArray(detail.history)) {
    // 后端历史混排：[{type:'visit'|'order'|'grooming', at, data:{...实体}}]
    (detail.history as Record<string, unknown>[]).forEach((h) => {
      const d = (h.data && typeof h.data === 'object' ? h.data : h) as Record<string, unknown>;
      const type = String(h.type || d.source || 'visit');
      const items = (d.items as { name: string }[] | undefined)?.map((i) => i.name).join('、');
      const title = type === 'visit'
        ? String(d.diagnosis || d.chiefComplaint || items || '就诊单')
        : type === 'grooming'
          ? (items || '洗护单')
          : (items || ({ visit: '收费', grooming: '收费', retail: '收费', member: '办理' } as Record<string, string>)[String(d.source || '')] || '订单');
      rows.push({
        petId: (d.petId as string) || undefined,
        vitals: type === 'visit' ? vitalsText(d as never) : '',
        id: String(d.id || h.id || Math.random()),
        time: (h.at as string) || (d.createdAt as string),
        source: type === 'order' ? String(d.source || 'retail') : type,
        title,
        amountCents: typeof d.totalCents === 'number' ? d.totalCents : undefined,
        status: d.status as string,
      });
    });
  } else {
    push(detail.orders, 'retail', (r) => ((r.items as { name: string }[]) || []).map((i) => i.name).join('、') || '订单');
    push(detail.visits, 'visit', (r) => String(r.diagnosis || r.chiefComplaint || '就诊'));
    push(detail.groomingOrders || detail.grooming, 'grooming', (r) => ((r.items as { name: string }[]) || []).map((i) => i.name).join('、') || '洗护');
  }
  return rows.sort((a, b) => String(b.time || '').localeCompare(String(a.time || '')));
}

/** 客户管理：搜索 + 列表 + 右侧详情（宠物/储值/次卡/历史混排）+ 直达按钮 */
export default function CustomersPage() {
  const { nav, params } = useApp();
  const [q, setQ] = useState('');
  const [list, setList] = useState<Customer[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(params.customerId || null);
  const [detail, setDetail] = useState<(Customer & Record<string, unknown>) | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [newOpen, setNewOpen] = useState(false);
  const [petOpen, setPetOpen] = useState(false);
  const [editPet, setEditPet] = useState<Pet | null>(null);
  const [memberTab, setMemberTab] = useState<'recharge' | 'card' | null>(null);
  const [historyPetId, setHistoryPetId] = useState<string>('all');
  const [showEdit, setShowEdit] = useState(false);
  const [listPage, setListPage] = useState(1);
  const [listTotal, setListTotal] = useState(0);
  const [histPage, setHistPage] = useState(1);
  const [histTotal, setHistTotal] = useState(0);
  const [histLoading, setHistLoading] = useState(false);
  const [histFlash, setHistFlash] = useState(false);
  const historyRef = useRef<HTMLDivElement>(null);
  const loadedIdRef = useRef<string | null>(null);
  const flashTimerRef = useRef<number | undefined>(undefined);
  const [discountForm] = Form.useForm();
  const [form] = Form.useForm();
  const [petForm] = Form.useForm();
  const [editForm] = Form.useForm();

  const loadList = useCallback(async (keyword = '', page = 1) => {
    try {
      const qs = new URLSearchParams({ page: String(page), pageSize: '20' });
      if (keyword) qs.set('q', keyword);
      const d = await api.get<{ customers?: Customer[]; total?: number }>(`/customers?${qs.toString()}`);
      // 列表接口已带宠物/储值/次卡剩余，不再逐个补拉详情
      setList(asList<Customer>(d));
      setListTotal(d.total ?? 0);
      setListPage(page);
      setError('');
    } catch (e) {
      setError(errMsg(e));
    }
  }, []);

  const scrollToHistory = useCallback(() => {
    // 等筛选结果渲染完再滚，避免滚到旧高度的位置；高亮一闪让用户确认到了历史区
    window.setTimeout(() => {
      historyRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      setHistFlash(true);
      window.clearTimeout(flashTimerRef.current);
      flashTimerRef.current = window.setTimeout(() => setHistFlash(false), 1600);
    }, 60);
  }, []);

  const loadDetail = useCallback(async (id: string, page = 1, petId = 'all', opts?: { scrollToHistory?: boolean }) => {
    // 同一客户刷新（看历史/翻页/保存后）不整块卸载详情，否则页面高度塌陷、
    // 滚动位置丢失，用户看不出点击生效；只有切换客户才显示整块 loading
    const switching = loadedIdRef.current !== id;
    if (switching) setLoading(true); else setHistLoading(true);
    try {
      const qs = new URLSearchParams({ historyPage: String(page), historyPageSize: '20' });
      if (petId !== 'all') qs.set('petId', petId);
      const d = normalizeCustomer<Customer & Record<string, unknown>>(await api.get(`/customers/${id}?${qs.toString()}`));
      loadedIdRef.current = id;
      setDetail(d);
      discountForm.setFieldsValue({
        medicalDiscountRate: d.memberDiscounts?.medical ?? undefined,
        groomingDiscountRate: d.memberDiscounts?.grooming ?? undefined,
        retailDiscountRate: d.memberDiscounts?.retail ?? undefined,
      });
      setHistPage(page);
      setHistTotal(Number(d.historyTotal ?? 0));
      editForm.setFieldsValue({ name: d.name, phone: d.phone });
      if (opts?.scrollToHistory) scrollToHistory();
    } catch (e) {
      message.error(errMsg(e));
    } finally { setLoading(false); setHistLoading(false); }
  }, [editForm, discountForm, scrollToHistory]);

  const viewPetHistory = (pet: Pet) => {
    if (!detail) return;
    setHistoryPetId(pet.id);
    void loadDetail(detail.id, 1, pet.id, { scrollToHistory: true });
  };

  useEffect(() => { void loadList(); }, [loadList]);
  useEffect(() => { if (selectedId) { setHistoryPetId('all'); void loadDetail(selectedId, 1, 'all'); } }, [selectedId, loadDetail]);

  useEffect(() => {
    const t = window.setTimeout(() => void loadList(q.trim(), 1), 320);
    return () => window.clearTimeout(t);
  }, [q, loadList]);

  const createCustomer = async (v: { name: string; phone: string; petName: string; species: string }) => {
    setBusy(true);
    try {
      const c = normalizeCustomer<Customer & Record<string, unknown>>(await api.post('/customers', {
        name: v.name.trim(), phone: v.phone.trim(),
        pet: { name: v.petName.trim(), species: v.species },
      }));
      message.success('客户档案已建好。');
      setNewOpen(false);
      form.resetFields();
      await loadList(q.trim());
      if (c.id) setSelectedId(c.id);
    } catch (e) {
      message.error(errMsg(e));
    } finally { setBusy(false); }
  };

  const saveCustomer = async (v: { name: string; phone: string }) => {
    if (!detail) return;
    setBusy(true);
    try {
      await api.patch(`/customers/${detail.id}`, { name: v.name.trim(), phone: v.phone.trim() });
      message.success('客户信息已保存。');
      await Promise.all([loadList(q.trim()), loadDetail(detail.id, histPage, historyPetId)]);
    } catch (e) {
      message.error(errMsg(e));
    } finally { setBusy(false); }
  };

  const saveDiscounts = async (v: Record<string, unknown>) => {
    if (!detail) return;
    setBusy(true);
    try {
      await api.post('/member/discounts', {
        customerId: detail.id,
        medicalDiscountRate: (v.medicalDiscountRate as number | undefined) ?? null,
        groomingDiscountRate: (v.groomingDiscountRate as number | undefined) ?? null,
        retailDiscountRate: (v.retailDiscountRate as number | undefined) ?? null,
      });
      message.success('会员折扣已保存，收款时按项目分类自动打折。');
      await loadDetail(detail.id, histPage, historyPetId);
    } catch (e) {
      message.error(errMsg(e));
    } finally { setBusy(false); }
  };

  const savePet = async (v: Record<string, unknown>) => {
    if (!detail) return;
    setBusy(true);
    try {
      const payload = {
        name: String(v.name).trim(),
        species: v.species,
        breed: (v.breed as string) || '',
        weightKg: v.weightKg ? Number(v.weightKg) : null,
        allergyNote: (v.allergyNote as string) || '',
      };
      if (editPet) await api.patch(`/pets/${editPet.id}`, payload);
      else await api.post(`/customers/${detail.id}/pets`, payload);
      message.success(editPet ? '宠物档案已保存。' : '宠物已添加。');
      setPetOpen(false);
      setEditPet(null);
      petForm.resetFields();
      await loadDetail(detail.id, histPage, historyPetId);
    } catch (e) {
      message.error(errMsg(e));
    } finally { setBusy(false); }
  };

  const startVisit = async (pet: Pet) => {
    setBusy(true);
    try {
      const v = unwrap<{ id: string }>(await api.post('/visits', { petId: pet.id }), 'visit');
      nav('visit', { visitId: v.id });
    } catch (e) {
      message.error(errMsg(e));
    } finally { setBusy(false); }
  };

  const history = detail ? parseHistory(detail) : [];
  const totalSpent = (detail?.totalSpentCents as number | undefined)
    ?? history.filter((h) => h.status === 'paid').reduce((s, h) => s + (h.amountCents ?? 0), 0);

  return (
    <div>
      <Row justify="space-between" align="middle">
        <Col>
          <h1 className="page-title">客户管理</h1>
          <p className="page-sub">查档案、储值次卡与历史记录；点客户右侧同屏看详情。</p>
        </Col>
        <Col>
          <Button type="primary" size="large" icon={<PlusOutlined />} onClick={() => setNewOpen(true)}>新建客户</Button>
        </Col>
      </Row>
      {error && <Alert type="error" showIcon message={`客户列表加载失败：${error}`} style={{ marginBottom: 16 }} action={<Button onClick={() => loadList(q)}>重试</Button>} />}

      <Row gutter={16} align="top">
        <Col xs={24} xl={13}>
          <div className="panel">
            <Input
              size="large"
              prefix={<SearchOutlined />}
              placeholder="搜客户姓名、手机号或宠物名"
              value={q}
              allowClear
              onChange={(e) => setQ(e.target.value)}
              style={{ marginBottom: 12 }}
            />
            <Table
              rowKey="id"
              dataSource={list}
              pagination={{
                current: listPage, pageSize: 20, total: listTotal, hideOnSinglePage: true,
                showTotal: (t) => `共 ${t} 位客户`,
                onChange: (page) => void loadList(q.trim(), page),
              }}
              locale={{ emptyText: '暂无客户。在挂号页建档，或点右上角新建客户。' }}
              onRow={(r) => ({
                onClick: () => setSelectedId(r.id),
                style: { cursor: 'pointer', background: r.id === selectedId ? '#e9f1fd' : undefined },
              })}
              columns={[
                {
                  title: '客户', width: 170,
                  render: (_: unknown, c: Customer) => (
                    <div><b>{c.name}</b><div className="muted small num">{c.phone || '—'}</div></div>
                  ),
                },
                {
                  title: '宠物',
                  render: (_: unknown, c: Customer) => (c.pets || []).map((p) => p.name).join('、') || '—',
                },
                {
                  title: '储值余额', width: 110, align: 'right' as const,
                  render: (_: unknown, c: Customer) => <span className="money">{yuan(c.storedBalanceCents)}</span>,
                },
                {
                  title: '次卡剩余', width: 100, align: 'right' as const,
                  render: (_: unknown, c: Customer) => (
                    <span className="num">{c.cardRemainingTimes ?? (c.cards || []).reduce((s, x) => s + (x.remainingTimes || 0), 0)} 次</span>
                  ),
                },
              ]}
            />
          </div>
        </Col>

        <Col xs={24} xl={11}>
          <div className="panel">
            {!detail && !loading && <div className="muted">点左侧一位客户，这里显示宠物、储值次卡与历史记录。</div>}
            {loading && !detail && <div style={{ textAlign: 'center', padding: 40 }}><Spin /></div>}
            {detail && (
              <>
                <div className="cust-head">
                  <span className="cust-head-name">{detail.name}</span>
                  <span className="cust-head-meta num">{detail.phone || ''}</span>
                  <span className="cust-head-meta">累计消费 <span className="money">{yuan(totalSpent)}</span></span>
                  <span className="cust-head-actions">
                    {(detail.pets || []).length === 1 && (
                      <>
                        <Button type="primary" loading={busy} onClick={() => startVisit(detail.pets![0])}>
                          挂号接诊（{detail.pets![0].name}）
                        </Button>
                        <Button onClick={() => nav('grooming', { petId: detail.pets![0].id, customerId: detail.id })}>
                          洗护开单（{detail.pets![0].name}）
                        </Button>
                      </>
                    )}
                    <Button onClick={() => setMemberTab('recharge')}>充值 / 办卡</Button>
                    <Button type="link" onClick={() => setShowEdit((v) => !v)}>{showEdit ? '收起编辑' : '编辑资料'}</Button>
                  </span>
                </div>
                {(detail.pets || []).length > 1 && (
                  <div className="muted small" style={{ marginTop: 6 }}>
                    名下 {(detail.pets || []).length} 只宠物，在下方宠物卡片点「接诊 / 洗护」选具体哪只。
                  </div>
                )}
                {showEdit && (
                  <Form form={editForm} layout="inline" onFinish={saveCustomer} className="cust-edit-row">
                    <Form.Item name="name" label="姓名" rules={[{ required: true }]}>
                      <Input style={{ width: 130 }} />
                    </Form.Item>
                    <Form.Item name="phone" label="手机号" rules={[{ pattern: /^1\d{10}$/, message: '11 位手机号' }]}>
                      <Input style={{ width: 150 }} maxLength={11} />
                    </Form.Item>
                    <Button type="primary" htmlType="submit" loading={busy}>保存资料</Button>
                  </Form>
                )}

                <div className="divider-row">
                  <div className="cust-section-head">
                    <b>宠物（{(detail.pets || []).length} 只）</b>
                    <Button type="primary" size="small" icon={<PlusOutlined />}
                      onClick={() => { setEditPet(null); petForm.resetFields(); petForm.setFieldsValue({ species: '犬' }); setPetOpen(true); }}>
                      新增宠物</Button>
                  </div>
                  {(detail.pets || []).length === 0 && <div className="muted" style={{ marginTop: 8 }}>尚未登记宠物。</div>}
                  {(detail.pets || []).map((p) => (
                    <div key={p.id} className="cust-pet-card">
                      <div className="pet-avatar" style={{ width: 34, height: 34, fontSize: 15 }}>{p.name.slice(0, 1)}</div>
                      <div className="cust-pet-info">
                        <b>{p.name}</b>
                        <span className="muted">　{[speciesLabel(p.species), p.breed].filter(Boolean).join(' · ')}
                          {p.weightKg ? ` · ${p.weightKg}kg` : ''}</span>
                        {p.allergyNote && <div style={{ color: '#e5484d' }} className="small">过敏：{p.allergyNote}</div>}
                      </div>
                      <span className="cust-pet-actions">
                        <Button type="primary" size="small" onClick={() => startVisit(p)}>接诊</Button>
                        <Button size="small" onClick={() => nav('grooming', { petId: p.id, customerId: detail.id })}>洗护</Button>
                        <Button type="link" size="small" aria-pressed={historyPetId === p.id}
                          style={historyPetId === p.id
                            ? { fontWeight: 700, background: '#e9f1fd', borderRadius: 6 }
                            : undefined}
                          onClick={() => viewPetHistory(p)}>看历史</Button>
                        <Button type="link" size="small" onClick={() => {
                          setEditPet(p);
                          petForm.setFieldsValue({
                            name: p.name, species: speciesLabel(p.species) || '犬', breed: p.breed,
                            weightKg: p.weightKg ?? undefined, allergyNote: p.allergyNote || '',
                          });
                          setPetOpen(true);
                        }}>编辑</Button>
                      </span>
                    </div>
                  ))}
                </div>

                <div className="divider-row">
                  <b>储值与次卡</b>
                  <div className="muted small" style={{ marginTop: 2 }}>储值归客户、名下宠物共享；次卡客户通用，名下宠物都可核销</div>
                  <div className="cust-stat-grid">
                    <div className="cust-stat">
                      <div className="cust-stat-label">储值余额</div>
                      <div className="money-lg">{yuan(detail.storedBalanceCents)}</div>
                      {(detail.storedPrincipalCents != null || detail.storedGiftCents != null) && (
                        <div className="muted small">本金 {yuan(detail.storedPrincipalCents)} · 赠金 {yuan(detail.storedGiftCents)}</div>
                      )}
                    </div>
                    <div className="cust-stat">
                      <div className="cust-stat-label">次卡（客户通用）</div>
                      {(detail.cards || []).length === 0 && <div className="muted">无次卡</div>}
                      {(detail.cards || []).map((c) => (
                        <div key={c.id}>{c.packageName || c.name || '次卡'}：剩 <b className="num">{c.remainingTimes}</b> 次</div>
                      ))}
                    </div>
                  </div>
                  <div className="cust-rate-tags">
                    <Tag color={detail.memberDiscounts?.medical ? 'blue' : 'default'}>医疗 {rateText(detail.memberDiscounts?.medical)}</Tag>
                    <Tag color={detail.memberDiscounts?.grooming ? 'blue' : 'default'}>洗护 {rateText(detail.memberDiscounts?.grooming)}</Tag>
                    <Tag color={detail.memberDiscounts?.retail ? 'blue' : 'default'}>零售 {rateText(detail.memberDiscounts?.retail)}</Tag>
                    <span className="muted small">收款自动打折，不要求用储值支付</span>
                  </div>
                  <Form form={discountForm} onFinish={saveDiscounts}>
                    <div className="cust-discount-row">
                      {([['medicalDiscountRate', '医疗'], ['groomingDiscountRate', '洗护'], ['retailDiscountRate', '零售']] as const).map(([name, label]) => (
                        <span key={name} className="cust-discount-item">
                          <span>{label}</span>
                          <Form.Item name={name} noStyle
                            rules={[{ type: 'number', min: 0.1, max: 100, message: '填 9.5 或 95 都表示 9.5 折' }]}>
                            <InputNumber min={0} max={100} step={0.1} style={{ width: 100 }} placeholder="无折扣" addonAfter="折" />
                          </Form.Item>
                        </span>
                      ))}
                      <Button type="primary" htmlType="submit" loading={busy}>保存折扣</Button>
                    </div>
                  </Form>
                  <div className="muted small" style={{ marginTop: 6 }}>
                    填 9.5 或 95 都表示 9.5 折，85 表示 8.5 折；10/100 或留空为无折扣，保存后上方标签与输入框回显现行折数。
                  </div>
                </div>

                <div ref={historyRef} className={`divider-row cust-history${histFlash ? ' cust-history-flash' : ''}`}>
                  <Row justify="space-between" align="middle">
                    <Col>
                      <b>历史记录</b>
                      <span className="muted small">　共 {histTotal} 条
                        {historyPetId !== 'all' && `（只看 ${(detail.pets || []).find((p) => p.id === historyPetId)?.name || ''}）`}
                      </span>
                    </Col>
                    <Col>
                      <Select size="small" value={historyPetId} style={{ width: 170 }}
                        onChange={(v) => { setHistoryPetId(v); if (detail) void loadDetail(detail.id, 1, v); }}
                        options={[{ value: 'all', label: '全部宠物' }, ...(detail.pets || []).map((p) => ({ value: p.id, label: `只看 ${p.name}` }))]} />
                    </Col>
                  </Row>
                  <Spin spinning={histLoading}>
                  {history.length === 0 && (
                    <div className="muted" style={{ marginTop: 8 }}>
                      {historyPetId !== 'all'
                        ? `${(detail.pets || []).find((p) => p.id === historyPetId)?.name || '该宠物'}暂无就诊/洗护/零售记录。`
                        : '暂无就诊/洗护/零售记录。'}
                    </div>
                  )}
                  {history.length > 0 && (
                    <Timeline
                      style={{ marginTop: 14 }}
                      items={history.map((h) => ({
                        children: (
                          <span>
                            <Tag>{SOURCE_LABEL[h.source] || h.source}</Tag>
                            {h.petId && (detail.pets || []).find((p) => p.id === h.petId) && (
                              <b>{(detail.pets || []).find((p) => p.id === h.petId)?.name}　</b>
                            )}
                            {h.title}
                            {h.vitals && <div className="muted small">基础体征：{h.vitals}</div>}
                            {h.amountCents != null && <span className="money">　{yuan(h.amountCents)}</span>}
                            {h.status && ORDER_STATUS[h.status] && (
                              <Tag color={ORDER_STATUS[h.status].color} style={{ marginLeft: 6 }}>{ORDER_STATUS[h.status].text}</Tag>
                            )}
                            <div className="muted small">{fmtTimeBJ(h.time)}</div>
                          </span>
                        ),
                      }))}
                    />
                  )}
                  {histTotal > 20 && (
                    <Pagination size="small" current={histPage} pageSize={20} total={histTotal}
                      showTotal={(t) => `共 ${t} 条历史`}
                      onChange={(page) => detail && void loadDetail(detail.id, page, historyPetId)}
                      style={{ marginTop: 8 }} />
                  )}
                  </Spin>
                </div>
              </>
            )}
          </div>
        </Col>
      </Row>

      <Modal open={newOpen} title="新建客户" onCancel={() => setNewOpen(false)} footer={null} destroyOnClose>
        <Form form={form} layout="vertical" onFinish={createCustomer} initialValues={{ species: '犬' }}>
          <Row gutter={12}>
            <Col span={12}>
              <Form.Item name="name" label="客户姓名" rules={[{ required: true, message: '请填客户姓名' }]}>
                <Input placeholder="如 张三" maxLength={255} />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="phone" label="手机号" rules={[{ required: true }, { pattern: /^1\d{10}$/, message: '11 位手机号' }]}>
                <Input placeholder="11 位手机号" maxLength={11} />
              </Form.Item>
            </Col>
          </Row>
          <Row gutter={12}>
            <Col span={12}>
              <Form.Item name="petName" label="宠物名" rules={[{ required: true, message: '请填宠物名' }]}>
                <Input placeholder="如 豆豆" maxLength={255} />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="species" label="物种">
                <Select options={[{ value: '犬', label: '犬' }, { value: '猫', label: '猫' }, { value: '其他', label: '其他' }]} />
              </Form.Item>
            </Col>
          </Row>
          <Button type="primary" htmlType="submit" block size="large" loading={busy}>建档</Button>
        </Form>
      </Modal>

      <Modal open={petOpen} title={editPet ? `编辑宠物：${editPet.name}` : '添加宠物'}
        onCancel={() => { setPetOpen(false); setEditPet(null); }} footer={null} destroyOnClose>
        <Form form={petForm} layout="vertical" onFinish={savePet}>
          <Row gutter={12}>
            <Col span={12}>
              <Form.Item name="name" label="宠物名" rules={[{ required: true }]}>
                <Input />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="species" label="物种">
                <Select options={[{ value: '犬', label: '犬' }, { value: '猫', label: '猫' }, { value: '其他', label: '其他' }]} />
              </Form.Item>
            </Col>
          </Row>
          <Row gutter={12}>
            <Col span={12}>
              <Form.Item name="breed" label="品种">
                <Input placeholder="如 柯基" maxLength={255} />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="weightKg" label="体重（kg）">
                <InputNumber min={0} step={0.1} style={{ width: '100%' }} />
              </Form.Item>
            </Col>
          </Row>
          <Form.Item name="allergyNote" label="过敏提醒（接诊时红字显示）">
            <Input placeholder="如 青霉素过敏" />
          </Form.Item>
          <Button type="primary" htmlType="submit" block size="large" loading={busy}>保存</Button>
        </Form>
      </Modal>

      {memberTab && detail && (
        <MemberModal
          open tab={memberTab} customer={detail}
          onCancel={() => setMemberTab(null)}
          onDone={() => { void loadDetail(detail.id, histPage, historyPetId); void loadList(q.trim()); }}
        />
      )}
    </div>
  );
}
