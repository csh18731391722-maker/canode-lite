import React, { useEffect, useRef, useState } from 'react';
import { Input, Spin, Tag } from 'antd';
import { SearchOutlined } from '@ant-design/icons';
import { api, asList } from '../api';
import { errMsg, yuan, KIND_LABEL } from '../utils';
import type { CatalogItem } from '../types';

interface Props {
  use: 'medical' | 'grooming' | 'retail';
  placeholder: string;
  onPick: (item: CatalogItem) => void;
  showStock?: boolean;
}

/** 按用途搜索目录（接诊只搜医疗、洗护只搜洗护、零售只搜商品） */
export default function CatalogSearch(p: Props) {
  const [q, setQ] = useState('');
  const [items, setItems] = useState<CatalogItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [open, setOpen] = useState(false);
  const [total, setTotal] = useState(0);
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => {
    window.clearTimeout(timer.current);
    if (!q.trim()) { setItems([]); setOpen(false); return; }
    timer.current = window.setTimeout(async () => {
      setLoading(true);
      try {
        const d = await api.get<{ items?: CatalogItem[]; total?: number }>(`/catalog?use=${p.use}&q=${encodeURIComponent(q.trim())}&page=1&pageSize=20`);
        setItems(asList<CatalogItem>(d));
        setTotal(d.total ?? asList<CatalogItem>(d).length);
        setError('');
        setOpen(true);
      } catch (e) {
        setError(errMsg(e));
        setOpen(true);
      } finally { setLoading(false); }
    }, 280);
    return () => window.clearTimeout(timer.current);
  }, [q, p.use]);

  return (
    <div style={{ position: 'relative' }}>
      <Input
        prefix={<SearchOutlined />}
        placeholder={p.placeholder}
        value={q}
        allowClear
        onChange={(e) => setQ(e.target.value)}
        onFocus={() => items.length && setOpen(true)}
        onBlur={() => window.setTimeout(() => setOpen(false), 180)}
      />
      {open && (
        <div style={{
          position: 'absolute', zIndex: 20, left: 0, right: 0, top: 'calc(100% + 4px)',
          background: '#fff', border: '1px solid #e3e9f2', borderRadius: 8,
          boxShadow: '0 6px 20px rgba(26,36,51,.10)', maxHeight: 320, overflow: 'auto',
        }}>
          {loading && <div style={{ padding: 14, textAlign: 'center' }}><Spin size="small" /></div>}
          {error && <div style={{ padding: 12, color: '#e5484d' }}>{error}</div>}
          {!loading && !error && items.length === 0 && (
            <div style={{ padding: 12 }} className="muted">没有匹配的条目。可到库存管理新建，或换个关键词。</div>
          )}
          {total > items.length && (
            <div style={{ padding: '8px 12px' }} className="muted small">共 {total} 条，只显示前 {items.length} 条，输入更具体的名称缩小范围。</div>
          )}
          {items.map((it) => (
            <div key={it.id} className="result-row" onMouseDown={(e) => { e.preventDefault(); p.onPick(it); setQ(''); setOpen(false); }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <b>{it.name}</b>
                <Tag style={{ marginLeft: 8 }}>{KIND_LABEL[it.kind] || it.kind}</Tag>
                {(it.kind === 'drug' || it.kind === 'product') && (
                  <span className="muted small">库存 {it.stockQty ?? 0}{it.unit || ''}</span>
                )}
                {it.kind === 'package' && <span className="muted small">{it.cardTimes ?? '?'} 次卡</span>}
              </div>
              <span className="money">{yuan(it.priceCents)}{it.unit ? <span className="muted small"> /{it.unit}</span> : null}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
