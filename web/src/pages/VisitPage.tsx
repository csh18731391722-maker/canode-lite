import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert, Button, Col, Empty, Input, InputNumber, Row, Spin, Steps, Table, Tag, message,
} from 'antd';
import { DeleteOutlined, PrinterOutlined, SaveOutlined } from '@ant-design/icons';
import { api, asList, normalizeCustomer, resetIdemKey, stableIdemKey, unwrap } from '../api';
import { clearDraft, loadDraft, saveDraft } from '../drafts';
import { useRevisitRefresh } from '../hooks';
import { errMsg, fmtTimeBJ, memberDiscountOf, speciesLabel, VISIT_STATUS, vitalsHints, vitalsText, yuan, yuanNum, toCents } from '../utils';
import { useApp } from '../store';
import CatalogSearch from '../components/CatalogSearch';
import PaymentModal, { PaymentResult } from '../components/PaymentModal';
import PrintModal, { PrintData } from '../components/PrintModal';
import type { CatalogItem, Customer, LineItem, Visit } from '../types';

const STEP_OF: Record<string, number> = {
  waiting: 1, in_progress: 1, unpaid: 2, done: 3,
};

/** 未保存草稿快照：病历 + 体征 + 费用明细（含用法用量） */
interface VisitDraft {
  chief: string; diagnosis: string; advice: string;
  weight: number | null; tempC: number | null; heartRate: number | null;
  respRate: number | null; spo2: number | null; bpSys: number | null; bpDia: number | null;
  items: LineItem[];
}

const draftOfVisit = (v: Visit): VisitDraft => ({
  chief: v.chiefComplaint || '',
  diagnosis: v.diagnosis || '',
  advice: v.advice || '',
  weight: v.weightKg ?? v.pet?.weightKg ?? null,
  tempC: v.tempC ?? null, heartRate: v.heartRate ?? null, respRate: v.respRate ?? null,
  spo2: v.spo2 ?? null, bpSys: v.bpSystolic ?? null, bpDia: v.bpDiastolic ?? null,
  items: (v.items || []).map((i) => ({ ...i })),
});

/** 接诊一页：病历 + 医疗费用清单 + 收款，收款结清即就诊完成 */
export default function VisitPage() {
  const { params, nav, refreshDashboard, user, org } = useApp();
  const [visitId, setVisitId] = useState<string | undefined>(params.visitId);
  const [queue, setQueue] = useState<Visit[]>([]);
  const [queuePage, setQueuePage] = useState(1);
  const [queueTotal, setQueueTotal] = useState(0);
  const [visit, setVisit] = useState<Visit | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const [chief, setChief] = useState('');
  const [diagnosis, setDiagnosis] = useState('');
  const [advice, setAdvice] = useState('');
  const [weight, setWeight] = useState<number | null>(null);
  const [tempC, setTempC] = useState<number | null>(null);
  const [heartRate, setHeartRate] = useState<number | null>(null);
  const [respRate, setRespRate] = useState<number | null>(null);
  const [spo2, setSpo2] = useState<number | null>(null);
  const [bpSys, setBpSys] = useState<number | null>(null);
  const [bpDia, setBpDia] = useState<number | null>(null);
  const [items, setItems] = useState<LineItem[]>([]);
  const [payOpen, setPayOpen] = useState(false);
  const [printData, setPrintData] = useState<PrintData | null>(null);
  const [lastPay, setLastPay] = useState<{ method: string; paidCents: number; discountCents: number } | null>(null);
  // 草稿基线：服务器已保存内容快照。与基线不同才存草稿，相同（刚保存/刚打开）清草稿
  const baselineRef = useRef<string>('');
  const draftScope = { orgId: org?.id, userId: user?.id };

  useEffect(() => { setVisitId(params.visitId); }, [params.visitId]);

  const loadQueue = useCallback(async (page = 1) => {
    try {
      const d = await api.get<{ visits?: Visit[]; total?: number }>(
        `/visits?status=waiting,in_progress,unpaid&page=${page}&pageSize=20`);
      const rows = asList<Visit>(d);
      setQueue((prev) => (page === 1 ? rows : [...prev, ...rows.filter((r) => !prev.some((x) => x.id === r.id))]));
      setQueueTotal(d.total ?? rows.length);
      setQueuePage(page);
    } catch { /* 队列失败不挡主流程 */ }
  }, []);

  const applyVisit = useCallback((v: Visit) => {
    baselineRef.current = JSON.stringify(draftOfVisit(v));
    setVisit(v);
    setChief(v.chiefComplaint || '');
    setDiagnosis(v.diagnosis || '');
    setAdvice(v.advice || '');
    setWeight(v.weightKg ?? v.pet?.weightKg ?? null);
    setTempC(v.tempC ?? null); setHeartRate(v.heartRate ?? null); setRespRate(v.respRate ?? null);
    setSpo2(v.spo2 ?? null); setBpSys(v.bpSystolic ?? null); setBpDia(v.bpDiastolic ?? null);
    setItems((v.items || []).map((i) => ({ ...i })));
  }, []);

  const load = useCallback(async (id: string) => {
    setLoading(true);
    setError('');
    try {
      const v = unwrap<Visit>(await api.get(`/visits/${id}`), 'visit');
      // 就诊单里的客户不带储值，补拉客户详情显示储值余额（收款时可扣）
      const cid = v.customer?.id || v.customerId;
      if (cid && v.customer?.storedBalanceCents == null) {
        try {
          const c = normalizeCustomer<Customer & Record<string, unknown>>(await api.get(`/customers/${cid}`));
          v.customer = { ...(v.customer || c), storedBalanceCents: c.storedBalanceCents, memberDiscounts: c.memberDiscounts };
        } catch { /* 储值显示失败不挡接诊 */ }
      }
      applyVisit(v);
      // 恢复未保存草稿：刷新/重开浏览器后打开同一就诊，写一半的内容回来。
      // 就诊已收款/挂账（不可编辑）时草稿作废清掉，不覆盖服务器结果。
      const scope = { orgId: org?.id, userId: user?.id };
      const draft = loadDraft<VisitDraft>(scope, 'visit', v.id);
      if (draft) {
        if (['waiting', 'in_progress'].includes(v.status) && JSON.stringify(draft) !== baselineRef.current) {
          setChief(draft.chief || '');
          setDiagnosis(draft.diagnosis || '');
          setAdvice(draft.advice || '');
          setWeight(draft.weight ?? null); setTempC(draft.tempC ?? null);
          setHeartRate(draft.heartRate ?? null); setRespRate(draft.respRate ?? null);
          setSpo2(draft.spo2 ?? null); setBpSys(draft.bpSys ?? null); setBpDia(draft.bpDia ?? null);
          setItems(Array.isArray(draft.items) ? draft.items : []);
          message.info('已恢复未保存草稿（上次没保存的内容），确认无误后点保存病历或直接收款。');
        } else if (!['waiting', 'in_progress'].includes(v.status)) {
          clearDraft(scope, 'visit', v.id);
        }
      }
    } catch (e) {
      setError(errMsg(e));
    } finally { setLoading(false); }
  }, [applyVisit, org?.id, user?.id]);

  useEffect(() => {
    if (visitId) void load(visitId);
    else { setVisit(null); void loadQueue(); }
  }, [visitId, load, loadQueue]);

  const totalCents = useMemo(
    () => items.reduce((s, i) => s + Math.round(i.priceCents * i.qty), 0),
    [items],
  );
  const status = visit?.status || 'waiting';
  const editable = ['waiting', 'in_progress'].includes(status);
  const pet = visit?.pet;
  const customer = visit?.customer || pet?.customer;
  const storedBalance = customer?.storedBalanceCents ?? null;
  const medicalRate = customer?.memberDiscounts?.medical ?? null;
  const memberDiscountCents = useMemo(
    () => items.reduce((sum, i) => sum + memberDiscountOf(Math.round(i.priceCents * i.qty), medicalRate), 0),
    [items, medicalRate],
  );

  // 未保存内容实时存浏览器（防抖 400ms）：刷新/关浏览器不丢；与基线一致时清草稿
  useEffect(() => {
    if (!visit || !editable) return;
    const draft: VisitDraft = {
      chief, diagnosis, advice, weight, tempC, heartRate, respRate, spo2, bpSys, bpDia, items,
    };
    const t = window.setTimeout(() => {
      if (JSON.stringify(draft) === baselineRef.current) clearDraft(draftScope, 'visit', visit.id);
      else saveDraft(draftScope, 'visit', visit.id, draft);
    }, 400);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visit?.id, editable, chief, diagnosis, advice, weight, tempC, heartRate, respRate, spo2, bpSys, bpDia, items]);

  // 切回接诊页/窗口聚焦：静默刷新队列；正在编辑的就诊绝不重拉覆盖草稿，
  // 已挂账/已完成就诊重拉一次拿最新状态（别人可能已在收银台收款）
  useRevisitRefresh('visit', () => {
    void loadQueue();
    if (visitId && visit && !editable) void load(visitId);
  });

  const save = async (silent = false): Promise<boolean> => {
    if (!visit) return false;
    try {
      const v = unwrap<Visit>(await api.patch(`/visits/${visit.id}`, {
        chiefComplaint: chief,
        diagnosis,
        advice,
        weightKg: weight, tempC, heartRate, respRate, spo2, bpSystolic: bpSys, bpDiastolic: bpDia,
        items: items.map((i) => ({
          catalogItemId: i.catalogItemId,
          name: i.name,
          unit: i.unit,
          priceCents: i.priceCents,
          qty: i.qty,
          doseText: i.doseText || '',
        })),
      }), 'visit');
      if (v && v.id) {
        // 保存返回的客户不带储值、项目不带 kind，合并本地已有值，避免收款弹窗储值变「未选客户」
        const mergedItems = (v.items || []).map((it, idx) => {
          const prev = items.find((x) => x.catalogItemId && x.catalogItemId === it.catalogItemId) || items[idx];
          return prev ? { ...prev, ...it, kind: it.kind || prev.kind } : it;
        });
        applyVisit({
          ...v, items: mergedItems, pet: v.pet || visit.pet,
          customer: { ...(v.customer || visit.customer), storedBalanceCents: v.customer?.storedBalanceCents ?? visit.customer?.storedBalanceCents, memberDiscounts: v.customer?.memberDiscounts ?? visit.customer?.memberDiscounts } as Customer,
        });
      }
      clearDraft(draftScope, 'visit', visit.id);
      if (!silent) message.success('病历已保存。');
      refreshDashboard();
      return true;
    } catch (e) {
      message.error(errMsg(e));
      return false;
    }
  };

  const addItem = (cat: CatalogItem) => {
    setItems((prev) => [...prev, {
      catalogItemId: cat.id,
      name: cat.name,
      unit: cat.unit || '',
      priceCents: cat.priceCents,
      qty: 1,
      kind: cat.kind,
      doseText: '',
    }]);
  };

  const patchItem = (idx: number, patch: Partial<LineItem>) => {
    setItems((prev) => prev.map((i, n) => (n === idx ? { ...i, ...patch } : i)));
  };

  const openPay = async () => {
    if (!items.length) { message.warning('费用清单是空的，先加药品或处置项目再收款。'); return; }
    setBusy(true);
    const ok = editable ? await save(true) : true;
    setBusy(false);
    if (ok) setPayOpen(true);
  };

  const confirmPay = async (r: PaymentResult) => {
    if (!visit) return;
    setBusy(true);
    try {
      // 稳定幂等键：同一就诊收款失败重试复用同键，响应丢失也不会重复收款
      const payScope = `visit-pay:${visit.id}`;
      if (status === 'unpaid' && visit.orderId) {
        await api.post(`/orders/${visit.orderId}/pay`, {
          payment: { method: r.method, amountCents: r.payableCents },
          discountCents: r.discountCents,
          idempotencyKey: stableIdemKey(payScope),
        });
      } else {
        await api.post(`/visits/${visit.id}/checkout`, {
          discountCents: r.discountCents,
          payment: { method: r.method, amountCents: r.payableCents },
          idempotencyKey: stableIdemKey(payScope),
        });
      }
      resetIdemKey(payScope);
      clearDraft(draftScope, 'visit', visit.id);
      setLastPay({ method: r.method, paidCents: r.payableCents, discountCents: r.discountCents });
      setPayOpen(false);
      message.success('收款成功，就诊已完成，药品库存已扣减。');
      refreshDashboard();
      await load(visit.id);
    } catch (e) {
      message.error(errMsg(e));
    } finally { setBusy(false); }
  };

  const hold = async () => {
    if (!visit) return;
    setBusy(true);
    try {
      if (editable) await save(true);
      await api.post(`/visits/${visit.id}/hold`);
      clearDraft(draftScope, 'visit', visit.id);
      setPayOpen(false);
      message.success('已挂账生成待收单，可在收银页收款。');
      refreshDashboard();
      nav('cashier');
    } catch (e) {
      message.error(errMsg(e));
    } finally { setBusy(false); }
  };

  const doPrint = (kind: 'receipt' | 'prescription') => {
    const ageText = (() => {
      if (!pet?.birthDate) return '';
      const b = new Date(pet.birthDate); const now = new Date();
      if (Number.isNaN(b.getTime())) return '';
      let years = now.getFullYear() - b.getFullYear();
      let months = now.getMonth() - b.getMonth();
      if (now.getDate() < b.getDate()) months -= 1;
      if (months < 0) { years -= 1; months += 12; }
      if (years > 0) return months > 0 ? `${years}岁${months}个月` : `${years}岁`;
      return `${Math.max(0, months)}个月`;
    })();
    const dateText = visit?.createdAt ? fmtTimeBJ(visit.createdAt).slice(0, 10) : undefined;
    const shortNo = visit ? `${(dateText || '').replace(/-/g, '')}-${visit.id.slice(-6).toUpperCase()}` : undefined;
    setPrintData({
      kind,
      petName: pet?.name,
      customerName: customer?.name,
      phone: customer?.phone,
      speciesBreed: [speciesLabel(pet?.species), pet?.breed].filter(Boolean).join(' / '),
      petSex: pet?.sex || '',
      petAgeText: ageText,
      weightKg: weight,
      vitalsText: vitalsText({ tempC, heartRate, respRate, spo2, bpSystolic: bpSys, bpDiastolic: bpDia }),
      chiefComplaint: chief,
      diagnosis,
      advice,
      allergyNote: pet?.allergyNote || undefined,
      operatorName: user?.name || user?.username,
      visitDateText: dateText,
      orderNo: shortNo,
      items,
      totalCents,
      memberDiscountCents,
      discountCents: lastPay?.discountCents,
      paidCents: lastPay?.paidCents,
      payMethod: lastPay?.method,
    });
  };

  if (!visitId) {
    return (
      <div>
        <h1 className="page-title">接诊</h1>
        <p className="page-sub">选择一位待接诊或待收款的宠物，或回挂号页新挂一位。</p>
        <div className="panel">
          {queue.length === 0 ? (
            <Empty description="暂无待接诊" image={Empty.PRESENTED_IMAGE_SIMPLE}>
              <Button type="primary" onClick={() => nav('home')}>去挂号</Button>
            </Empty>
          ) : (<>
            <div className="muted small" style={{ marginBottom: 8 }}>共 {queueTotal} 位待处理，已显示 {queue.length} 位</div>
            {queue.map((v) => (
            <div key={v.id} className="todo-row" onClick={() => setVisitId(v.id)}>
              <Tag color={VISIT_STATUS[v.status]?.color}>{VISIT_STATUS[v.status]?.text || v.status}</Tag>
              <span style={{ flex: 1 }}>
                <b>{v.pet?.name || '宠物'}</b>
                <span className="muted">　{[speciesLabel(v.pet?.species), v.pet?.breed].filter(Boolean).join(' · ')}　{v.customer?.name || v.pet?.customer?.name || ''}</span>
              </span>
              <span className="muted small">{fmtTimeBJ(v.createdAt)}</span>
            </div>
            ))}
            {queue.length < queueTotal && (
              <Button block style={{ marginTop: 10 }} onClick={() => void loadQueue(queuePage + 1)}>
                加载更多（还剩 {queueTotal - queue.length} 位）
              </Button>
            )}
          </>)}
        </div>
      </div>
    );
  }

  if (loading && !visit) return <div style={{ padding: 60, textAlign: 'center' }}><Spin size="large" /></div>;
  if (error && !visit) {
    return (
      <div>
        <h1 className="page-title">接诊</h1>
        <Alert type="error" showIcon message={error} action={<Button onClick={() => load(visitId)}>重试</Button>} />
      </div>
    );
  }
  if (!visit) return null;

  return (
    <div>
      <Row justify="space-between" align="middle">
        <Col>
          <h1 className="page-title" style={{ display: 'inline' }}>接诊</h1>
          <Tag color={VISIT_STATUS[status]?.color} style={{ marginLeft: 10 }}>{VISIT_STATUS[status]?.text || status}</Tag>
        </Col>
        <Col style={{ minWidth: 420 }}>
          <Steps size="small" current={STEP_OF[status] ?? 1}
            items={[{ title: '挂号' }, { title: '接诊开方' }, { title: '收款完成' }]} />
        </Col>
      </Row>

      <div className="panel" style={{ marginTop: 14 }}>
        <Row gutter={16} align="middle">
          <Col flex="auto">
            <span style={{ fontSize: 18, fontWeight: 700 }}>{pet?.name || '宠物'}</span>
            <span className="muted">　{[speciesLabel(pet?.species), pet?.breed].filter(Boolean).join(' · ')}</span>
            <span className="muted">　客户 {customer?.name || '—'} {customer?.phone || ''}</span>
            {storedBalance != null && <span className="muted">　储值余额 <span className="money">{yuan(storedBalance)}</span></span>}
            {medicalRate != null && medicalRate < 10 && <Tag color="blue" style={{ marginLeft: 8 }}>会员折扣：医疗 {medicalRate}折</Tag>}
          </Col>
        </Row>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px 18px', alignItems: 'center', marginTop: 12 }}>
          <b>基础体征</b>
          {([
            ['体重', weight, setWeight, 'kg', 0.1, 86],
            ['体温', tempC, setTempC, '℃', 0.1, 80],
            ['心率', heartRate, setHeartRate, '次/分', 1, 80],
            ['呼吸', respRate, setRespRate, '次/分', 1, 80],
            ['血氧', spo2, setSpo2, '%', 1, 72],
          ] as [string, number | null, (v: number | null) => void, string, number, number][]).map(([label, val, setter, unit, step, w]) => (
            <span key={label}>
              <span className="muted">{label}</span>
              <InputNumber min={0} step={step} value={val ?? undefined} disabled={!editable}
                onChange={(v) => setter(v ?? null)} style={{ width: w, margin: '0 4px 0 6px' }} placeholder="可空" />
              <span className="muted small">{unit}</span>
            </span>
          ))}
          <span>
            <span className="muted">血压</span>
            <InputNumber min={0} value={bpSys ?? undefined} disabled={!editable} placeholder="收缩"
              onChange={(v) => setBpSys(v ?? null)} style={{ width: 76, margin: '0 4px 0 6px' }} />
            <span className="muted">/</span>
            <InputNumber min={0} value={bpDia ?? undefined} disabled={!editable} placeholder="舒张"
              onChange={(v) => setBpDia(v ?? null)} style={{ width: 76, margin: '0 4px' }} />
            <span className="muted small">mmHg</span>
          </span>
        </div>
        {vitalsHints({ tempC, heartRate, respRate, spo2, bpSystolic: bpSys }).map((h) => (
          <div key={h} style={{ color: '#d48806', marginTop: 6 }} className="small">提示：{h}（不影响保存收款）</div>
        ))}
        {pet?.allergyNote && (
          <Alert type="error" showIcon style={{ marginTop: 12 }} message={`过敏提醒：${pet.allergyNote}`} />
        )}
      </div>

      <div className="panel">
        <h2 className="section-title">病历</h2>
        <Row gutter={16}>
          <Col span={8}>
            <div className="muted" style={{ marginBottom: 6 }}>主诉</div>
            <Input.TextArea rows={3} value={chief} disabled={!editable} onChange={(e) => setChief(e.target.value)} placeholder="如：呕吐两天，食欲差" />
          </Col>
          <Col span={8}>
            <div className="muted" style={{ marginBottom: 6 }}>诊断</div>
            <Input.TextArea rows={3} value={diagnosis} disabled={!editable} onChange={(e) => setDiagnosis(e.target.value)} placeholder="如：急性胃肠炎" />
          </Col>
          <Col span={8}>
            <div className="muted" style={{ marginBottom: 6 }}>医嘱</div>
            <Input.TextArea rows={3} value={advice} disabled={!editable} onChange={(e) => setAdvice(e.target.value)} placeholder="如：禁食12小时，少量多次喂水" />
          </Col>
        </Row>
      </div>

      <div className="panel">
        <h2 className="section-title">费用清单 <span className="muted small">只加医疗类药品与处置；药品扣库存，处置不扣</span></h2>
        {editable && (
          <div style={{ maxWidth: 560, marginBottom: 12 }}>
            <CatalogSearch use="medical" placeholder="搜药品/处置项目（只搜医疗类），点一行加入清单" onPick={addItem} />
          </div>
        )}
        <Table
          size="middle"
          rowKey={(_, i) => String(i)}
          dataSource={items}
          pagination={false}
          locale={{ emptyText: '清单还是空的，在上方搜索加入药品或处置项目。' }}
          columns={[
            {
              title: '项目', width: 300,
              render: (_: unknown, i: LineItem, idx: number) => (
                <div>
                  <b>{i.name}</b>
                  <Tag style={{ marginLeft: 8 }}>{i.kind === 'drug' ? '药品 · 扣库存' : i.kind ? '处置 · 不扣库存' : '项目'}</Tag>
                  {(i.kind === 'drug' || i.doseText) && editable && (
                    <div style={{ display: 'flex', gap: 6, marginTop: 6, alignItems: 'center' }}>
                      <Input
                        size="small" value={i.doseText || ''} placeholder="用法用量（手填，可空），如 每次1片，一日2次，连用3天"
                        onChange={(e) => patchItem(idx, { doseText: e.target.value })}
                      />
                    </div>
                  )}
                  {!editable && i.doseText && <div className="muted small">{i.doseText}</div>}
                </div>
              ),
            },
            {
              title: '单价', width: 130,
              render: (_: unknown, i: LineItem, idx: number) => editable ? (
                <InputNumber min={0} value={yuanNum(i.priceCents)} style={{ width: 100 }}
                  onChange={(v) => patchItem(idx, { priceCents: toCents(v ?? 0) })} addonAfter="元" />
              ) : <span className="num">{yuan(i.priceCents)}</span>,
            },
            {
              title: '数量', width: 150,
              render: (_: unknown, i: LineItem, idx: number) => editable ? (
                <span>
                  <InputNumber min={0} step={0.5} value={i.qty} style={{ width: 84 }}
                    onChange={(v) => patchItem(idx, { qty: v ?? 0 })} />
                  <span className="muted" style={{ marginLeft: 4 }}>{i.unit || ''}</span>
                </span>
              ) : <span className="num">{i.qty}{i.unit || ''}</span>,
            },
            {
              title: '金额', width: 150, align: 'right' as const,
              render: (_: unknown, i: LineItem) => {
                const amt = Math.round(i.priceCents * i.qty);
                const md = memberDiscountOf(amt, medicalRate);
                return md > 0
                  ? <span><span className="muted" style={{ textDecoration: 'line-through' }}>{yuan(amt)}</span> <span className="money">{yuan(amt - md)}</span></span>
                  : <span className="money">{yuan(amt)}</span>;
              },
            },
            ...(editable ? [{
              title: '', width: 48,
              render: (_: unknown, __: LineItem, idx: number) => (
                <Button type="text" danger icon={<DeleteOutlined />}
                  onClick={() => setItems((prev) => prev.filter((_, n) => n !== idx))} />
              ),
            }] : []),
          ]}
        />
      </div>

      <div className="bottom-bar">
        <div>
          <span className="muted">合计 </span>
          <span className="money-lg">{yuan(totalCents - memberDiscountCents)}</span>
          {memberDiscountCents > 0 && <span className="muted small">　原价 {yuan(totalCents)}，会员折扣 -{yuan(memberDiscountCents)}</span>}
          <span className="muted small">　{items.length} 项</span>
        </div>
        <div style={{ flex: 1 }} />
        {editable && (
          <Button size="large" icon={<SaveOutlined />} loading={busy} onClick={() => save()}>保存病历</Button>
        )}
        {status === 'done' && (
          <>
            {org?.printReceipt !== false && (
              <Button size="large" icon={<PrinterOutlined />} onClick={() => doPrint('receipt')}>打印小票</Button>
            )}
            {org?.printPrescription !== false && (
              <Button size="large" icon={<PrinterOutlined />} onClick={() => doPrint('prescription')}>打印处方</Button>
            )}
          </>
        )}
        {status === 'done' ? (
          <Button type="primary" size="large" style={{ height: 52, paddingInline: 36, fontSize: 16 }}
            onClick={() => nav('home')}>
            完成，接下一位客人
          </Button>
        ) : (
          <Button type="primary" size="large" loading={busy} onClick={openPay}
            style={{ height: 52, paddingInline: 44, fontSize: 16 }}>
            收款 {yuan(totalCents - memberDiscountCents)}
          </Button>
        )}
      </div>

      <PaymentModal
        open={payOpen}
        title={`收款 · ${pet?.name || ''}`}
        totalCents={totalCents}
        memberDiscountCents={memberDiscountCents}
        memberRateLabel={medicalRate != null && medicalRate < 10 ? `医疗 ${medicalRate}折` : undefined}
        allowHold
        allowCard={false}
        storedBalanceCents={storedBalance}
        customerName={customer ? `${customer.name} ${customer.phone || ''}` : undefined}
        loading={busy}
        onCancel={() => setPayOpen(false)}
        onConfirm={confirmPay}
        onHold={hold}
      />
      <PrintModal data={printData} onClose={() => setPrintData(null)} />
    </div>
  );
}
