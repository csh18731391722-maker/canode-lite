import React, { useEffect, useState } from 'react';
import { Button, InputNumber, Modal, Space, Alert } from 'antd';
import {
  WechatOutlined, AlipayCircleOutlined, MoneyCollectOutlined, WalletOutlined,
  IdcardOutlined, EllipsisOutlined, PauseCircleOutlined,
} from '@ant-design/icons';
import { yuan, toCents, yuanNum } from '../utils';
import { useApp } from '../store';
import type { PayMethod } from '../types';

export interface PaymentResult {
  method: PayMethod;
  discountCents: number;
  payableCents: number;
}

interface Props {
  open: boolean;
  title: string;
  totalCents: number;
  /** 已用次卡核销抵扣的金额（分） */
  redeemedCents?: number;
  /** 会员分类折扣金额（分）：按明细类别自动打折，手动优惠在此之后再减 */
  memberDiscountCents?: number;
  /** 如「医疗 8.5折」 */
  memberRateLabel?: string;
  allowHold?: boolean;
  allowCard?: boolean;
  cardHint?: string;
  storedBalanceCents?: number | null;
  customerName?: string;
  extra?: React.ReactNode;
  loading?: boolean;
  onCancel: () => void;
  onConfirm: (r: PaymentResult) => void;
  onHold?: () => void;
}

const BLOCKS: { key: PayMethod; label: string; icon: React.ReactNode }[] = [
  { key: 'wechat', label: '微信', icon: <WechatOutlined /> },
  { key: 'alipay', label: '支付宝', icon: <AlipayCircleOutlined /> },
  { key: 'cash', label: '现金', icon: <MoneyCollectOutlined /> },
  { key: 'stored', label: '储值余额', icon: <WalletOutlined /> },
  { key: 'card', label: '次卡核销', icon: <IdcardOutlined /> },
  { key: 'other', label: '其他', icon: <EllipsisOutlined /> },
];

/** 支付层：六种方式大块 + 一个优惠框 + 先挂着。每屏一个主按钮（确认收款）。 */
export default function PaymentModal(p: Props) {
  const { org } = useApp();
  // 系统设置支付方式开关：关掉的方式不在收款弹窗出现（次卡核销不是收款方式，单独控制）
  const enabled = org?.paymentMethods?.length ? org.paymentMethods : ['wechat', 'alipay', 'cash', 'stored', 'card', 'other'];
  const blocks = BLOCKS.filter((b) => b.key === 'card' || enabled.includes(b.key));
  const firstMethod = (blocks.find((b) => b.key !== 'card')?.key || 'wechat') as PayMethod;
  const [method, setMethod] = useState<PayMethod>('wechat');
  const [discountYuan, setDiscountYuan] = useState<number>(0);

  useEffect(() => {
    if (p.open) { setMethod(firstMethod); setDiscountYuan(0); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.open]);

  const redeemed = p.redeemedCents ?? 0;
  const memberDiscount = p.memberDiscountCents ?? 0;
  const discountCents = Math.min(toCents(discountYuan), Math.max(0, p.totalCents - memberDiscount - redeemed));
  const payable = Math.max(0, p.totalCents - memberDiscount - redeemed - discountCents);
  const storedShort = method === 'stored' && p.storedBalanceCents != null && p.storedBalanceCents < payable;

  const disabled = (key: PayMethod) => {
    if (key === 'card' && !p.allowCard) return true;
    if (key === 'stored' && p.storedBalanceCents == null) return true;
    return false;
  };
  const hint = (key: PayMethod) => {
    if (key === 'card') return p.allowCard ? (p.cardHint || '结账时核销') : '无适用项目';
    if (key === 'stored') {
      if (p.storedBalanceCents == null) return '未选客户';
      return `余额 ${yuan(p.storedBalanceCents)}`;
    }
    return '';
  };

  return (
    <Modal
      open={p.open}
      title={p.title}
      onCancel={p.onCancel}
      width={560}
      footer={null}
      destroyOnClose
      maskClosable={false}
    >
      {p.customerName && <div className="muted" style={{ marginBottom: 8 }}>客户：{p.customerName}</div>}
      {memberDiscount > 0 && (
        <Alert type="info" showIcon style={{ marginBottom: 10 }}
          message={`已按会员折扣${p.memberRateLabel ? `（${p.memberRateLabel}）` : ''}自动打折，不要求本次用储值支付；手动优惠在会员折扣之后再减。`} />
      )}
      {p.extra}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', margin: '4px 0 12px' }}>
        <span className="muted">
          合计 <span className="money">{yuan(p.totalCents)}</span>
          {memberDiscount > 0 && <>　会员折扣{p.memberRateLabel ? `（${p.memberRateLabel}）` : ''} <span className="money">-{yuan(memberDiscount)}</span></>}
          {redeemed > 0 && <>　次卡抵扣 <span className="money">-{yuan(redeemed)}</span></>}
        </span>
        <Space>
          <span className="muted">优惠（元）</span>
          <InputNumber
            min={0}
            max={yuanNum(Math.max(0, p.totalCents - memberDiscount - redeemed))}
            value={discountYuan}
            onChange={(v) => setDiscountYuan(v ?? 0)}
            style={{ width: 110 }}
          />
        </Space>
      </div>

      <div className="pay-grid">
        {blocks.map((b) => (
          <div
            key={b.key}
            className={`pay-block ${method === b.key ? 'selected' : ''} ${disabled(b.key) ? 'disabled' : ''}`}
            onClick={() => !disabled(b.key) && setMethod(b.key)}
          >
            {b.icon}
            <span>{b.label}</span>
            {hint(b.key) && <span className="small muted">{hint(b.key)}</span>}
          </div>
        ))}
      </div>

      {storedShort && (
        <Alert type="warning" showIcon style={{ marginTop: 12 }}
          message={`储值余额不足（余额 ${yuan(p.storedBalanceCents)}，应收 ${yuan(payable)}）。请先在收银页办理充值，或换一种支付方式。`} />
      )}
      {payable === 0 && (
        <Alert type="success" showIcon style={{ marginTop: 12 }} message="会员折扣/次卡/优惠已抵扣全部金额，确认后直接完成结账。" />
      )}

      <div style={{ display: 'flex', alignItems: 'center', marginTop: 18, gap: 12 }}>
        <div>
          <div className="small muted">应收</div>
          <div className="money-lg">{yuan(payable)}</div>
        </div>
        <div style={{ flex: 1 }} />
        {p.allowHold && p.onHold && (
          <Button size="large" icon={<PauseCircleOutlined />} onClick={p.onHold} disabled={p.loading}>
            先挂着
          </Button>
        )}
        <Button
          type="primary"
          size="large"
          style={{ height: 52, paddingInline: 36, fontSize: 16 }}
          loading={p.loading}
          disabled={storedShort}
          onClick={() => p.onConfirm({ method, discountCents, payableCents: payable })}
        >
          确认收款
        </Button>
      </div>
    </Modal>
  );
}
