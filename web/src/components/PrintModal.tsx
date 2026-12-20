import React from 'react';
import { Button, Modal } from 'antd';
import { PrinterOutlined } from '@ant-design/icons';
import { yuan, nowBJ, payLabel } from '../utils';
import { useApp } from '../store';
import type { LineItem } from '../types';

export interface PrintData {
  kind: 'receipt' | 'prescription';
  petName?: string;
  customerName?: string;
  phone?: string;
  speciesBreed?: string;
  petSex?: string;
  petAgeText?: string;
  weightKg?: number | null;
  vitalsText?: string;
  chiefComplaint?: string;
  diagnosis?: string;
  advice?: string;
  allergyNote?: string;
  operatorName?: string;
  visitDateText?: string;
  items: LineItem[];
  totalCents?: number;
  memberDiscountCents?: number;
  discountCents?: number;
  paidCents?: number;
  payMethod?: string;
  orderNo?: string;
}

const qtyText = (q: number) => (Number.isInteger(q) ? String(q) : String(Math.round(q * 1000) / 1000));

function Field({ label, value, wide }: { label: string; value?: string; wide?: boolean }) {
  return (
    <div className={`rx-field${wide ? ' wide' : ''}`}>
      <span className="rx-field-label">{label}</span>
      <span className="rx-value">{value || ''}</span>
    </div>
  );
}

/**
 * 打印处方/小票。
 * 处方按固定处方模板版式：抬头（诊所名+处方笺）、信息栏、诊断、Rp 药品明细、医嘱、签字栏，空项留空线。
 * 抬头/电话/地址/页脚用系统设置里的门店信息。
 */
export default function PrintModal({ data, onClose }: { data: PrintData | null; onClose: () => void }) {
  const { org, storeName } = useApp();
  if (!data) return null;
  const isRx = data.kind === 'prescription';
  const title = isRx ? '处方笺' : '收费小票';
  const printTime = nowBJ().format('YYYY-MM-DD HH:mm');
  const orgPhone = org?.phone || '';
  const orgAddress = org?.address || '';
  const contact = [orgPhone && `电话：${orgPhone}`, orgAddress && `地址：${orgAddress}`].filter(Boolean).join('　');

  let body: React.ReactNode;
  if (isRx) {
    const header = (org?.prescriptionHeader || '').trim() || storeName;
    const showDocTitle = !header.includes('处方');
    const drugs = data.items.filter((i) => i.kind === 'drug');
    const services = data.items.filter((i) => i.kind !== 'drug');
    body = (
      <div className="rx-sheet">
        <div className="rx-org">{header}</div>
        {showDocTitle && <div className="rx-doc">处方笺</div>}
        <div className="rx-info">
          <Field label="动物主人/饲养单位" value={data.customerName} wide />
          <Field label="联系电话" value={data.phone} />
          <Field label="动物姓名" value={data.petName} />
          <Field label="动物种类" value={data.speciesBreed} />
          <Field label="动物性别" value={data.petSex} />
          <Field label="年龄" value={data.petAgeText} />
          <Field label="体重" value={data.weightKg ? `${data.weightKg} kg` : ''} />
          <Field label="开具日期" value={data.visitDateText || printTime.slice(0, 10)} />
        </div>
        <div className="rx-main">
          <div className="rx-diagnosis">
            {data.chiefComplaint && <div><b>主诉：</b>{data.chiefComplaint}</div>}
            <div style={{ marginTop: data.chiefComplaint ? 6 : 0 }}><b>诊断：</b>{data.diagnosis || ''}</div>
            {data.vitalsText && <div className="rx-vitals"><b>基础体征：</b>{data.vitalsText}</div>}
            {data.allergyNote && <div className="rx-allergy"><b>过敏提醒：</b>{data.allergyNote}</div>}
          </div>
          <div className="rx-rp">
            <div className="rx-rp-title">Rp：</div>
            {drugs.length === 0 && <div className="muted">无处方药品</div>}
            {drugs.map((it, i) => (
              <div className="rx-line" key={i}>
                <span>{i + 1}.</span>
                <span className="rx-drug">{it.name}</span>
                <span className="rx-qty">× {qtyText(it.qty)} {it.unit || ''}</span>
                <span className="rx-usage"><b>用法用量：</b>{it.doseText || ''}</span>
              </div>
            ))}
            {services.length > 0 && (
              <div className="rx-services">
                <b>处置项目：</b>
                {services.map((it) => `${it.name} × ${qtyText(it.qty)}${it.unit || ''}`).join('；')}
              </div>
            )}
            {data.advice && <div className="rx-note"><b>医嘱：</b>{data.advice}</div>}
          </div>
        </div>
        <div className="rx-sign">
          <div>执业兽医：<span>{data.operatorName || ''}</span></div>
          <div>注册号：<span></span></div>
          <div>发药/核对：<span></span></div>
        </div>
        <div className="rx-foot">
          <span>{data.orderNo ? `处方编号：${data.orderNo}` : ''}</span>
          <span>请遵医嘱用药，如有不适及时复诊</span>
          <span>打印时间：{printTime}</span>
        </div>
        {contact && <div className="rx-contact">{contact}</div>}
      </div>
    );
  } else {
    const header = (org?.receiptHeader || '').trim() || storeName;
    body = (
      <>
        <h2 style={{ textAlign: 'center', margin: '0 0 2px', fontSize: 17 }}>{header}</h2>
        <div style={{ textAlign: 'center', marginBottom: 8 }}>{title}</div>
        <div>时间：{printTime}{data.orderNo ? `　单号：${data.orderNo}` : ''}</div>
        <div>
          宠物：{data.petName || '—'}{data.speciesBreed ? `（${data.speciesBreed}）` : ''}
          {data.weightKg ? `　体重：${data.weightKg}kg` : ''}
        </div>
        <div>客户：{data.customerName || '散客'}{data.phone ? `　${data.phone}` : ''}</div>
        <table>
          <thead>
            <tr><th>项目</th><th>数量</th><th className="right">金额</th></tr>
          </thead>
          <tbody>
            {data.items.map((it, i) => (
              <tr key={i}>
                <td>{it.name}</td>
                <td>{qtyText(it.qty)}{it.unit || ''}</td>
                <td className="right">{yuan(it.amountCents ?? Math.round(it.priceCents * it.qty))}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div style={{ textAlign: 'right', marginTop: 6 }}>
          合计：{yuan(data.totalCents)}
          {!!data.memberDiscountCents && <>　会员折扣：-{yuan(data.memberDiscountCents)}</>}
          {!!data.discountCents && <>　优惠：-{yuan(data.discountCents)}</>}
        </div>
        <div style={{ textAlign: 'right' }}>
          实收：{yuan(data.paidCents ?? data.totalCents)}
          {data.payMethod ? `（${payLabel(data.payMethod)}）` : ''}
        </div>
        {data.operatorName && <div style={{ marginTop: 6 }}>操作人：{data.operatorName}</div>}
        {contact && <div className="muted" style={{ marginTop: 8, textAlign: 'center' }}>{contact}</div>}
        <div style={{ textAlign: 'center', marginTop: 6 }} className="muted">
          {(org?.printFooter || '').trim() || '谢谢惠顾，祝毛孩子健康。'}
        </div>
      </>
    );
  }

  return (
    <Modal
      open
      title={title}
      onCancel={onClose}
      width={isRx ? 820 : 460}
      footer={[
        <Button key="c" onClick={onClose}>关闭</Button>,
        <Button key="p" type="primary" icon={<PrinterOutlined />} onClick={() => window.print()}>打印</Button>,
      ]}
    >
      <div className="receipt-preview">{body}</div>
      <div className={`print-area${isRx ? ' rx' : ''}`}>{body}</div>
    </Modal>
  );
}
