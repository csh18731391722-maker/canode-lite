import React, { useEffect, useRef, useState } from 'react';
import { Input, Spin, Empty, Button } from 'antd';
import { PlusOutlined } from '@ant-design/icons';
import { SearchOutlined } from '@ant-design/icons';
import { api, asList } from '../api';
import { errMsg, speciesLabel } from '../utils';
import type { Customer, Pet } from '../types';

export interface SearchHit { pet: Pet; customer: Customer }

/** /search 返回结构宽容解析：可能是宠物行、客户行（含 pets）或 {customers,pets} */
export function parseSearch(data: unknown): SearchHit[] {
  const hits: SearchHit[] = [];
  const pushPet = (pet: Pet, customer?: Customer) => {
    const c = customer || pet.customer || ({ id: pet.customerId || '', name: (pet as Record<string, unknown>).customerName as string || '', phone: (pet as Record<string, unknown>).customerPhone as string } as Customer);
    hits.push({ pet, customer: c });
  };
  const walk = (rows: unknown[]) => {
    for (const r of rows) {
      const row = r as Record<string, unknown>;
      if (row.type === 'pet' && row.petId) {
        // 后端 /search 宠物行：{type:'pet', petId, customerId, name, species, breed, ownerName, ownerPhone}
        pushPet(
          { id: String(row.petId), customerId: String(row.customerId || ''), name: String(row.name || ''), species: row.species as string, breed: row.breed as string },
          { id: String(row.customerId || ''), name: String(row.ownerName || ''), phone: row.ownerPhone as string } as Customer,
        );
      } else if (row.type === 'customer' && row.customerId) {
        // 后端 /search 客户行带名下宠物，直接展开成可点行；无宠物才显示占位行
        const c = { id: String(row.customerId), name: String(row.name || ''), phone: row.phone as string } as Customer;
        const pets = Array.isArray(row.pets) ? (row.pets as Pet[]) : [];
        if (pets.length) pets.forEach((pet) => pushPet(pet, c));
        else hits.push({ pet: { id: '', name: '（未登记宠物）' }, customer: c });
      } else if (Array.isArray(row.pets)) {
        const c = row as unknown as Customer;
        if (c.pets!.length) c.pets!.forEach((pet) => pushPet(pet, c));
        else hits.push({ pet: { id: '', name: '（未登记宠物）' }, customer: c });
      } else if (row.pet && typeof row.pet === 'object') {
        pushPet(row.pet as Pet, row.customer as Customer);
      } else if (row.species !== undefined || row.customerId !== undefined || row.breed !== undefined) {
        pushPet(row as unknown as Pet);
      }
    }
  };
  if (Array.isArray(data)) walk(data);
  else if (data && typeof data === 'object') {
    const o = data as Record<string, unknown>;
    if (Array.isArray(o.pets) || Array.isArray(o.customers)) {
      walk((o.customers as unknown[]) || []);
      // pets 已随客户出现时避免重复：只补客户列表里没有的
      const seen = new Set(hits.map((h) => h.pet.id));
      ((o.pets as Pet[]) || []).forEach((pet) => { if (!seen.has(pet.id)) pushPet(pet); });
    } else walk(asList(data));
  }
  return hits;
}

interface Props {
  placeholder?: string;
  autoFocus?: boolean;
  large?: boolean;
  onPick: (hit: SearchHit) => void;
  extraAction?: (hit: SearchHit) => React.ReactNode;
  /** 多宠家庭：搜到客户后就地给该客户新增一只宠物 */
  onAddPet?: (customer: Customer) => void;
  emptyText?: string;
}

/** 客户/宠物合并搜索：输姓名、手机号或宠物名，点宠物行即选中 */
export default function PetSearch(p: Props) {
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [searched, setSearched] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => {
    window.clearTimeout(timer.current);
    if (!q.trim()) { setHits([]); setSearched(false); setError(''); setTruncated(false); return; }
    timer.current = window.setTimeout(async () => {
      setLoading(true);
      try {
        const data = await api.get<{ results?: unknown[]; truncated?: boolean }>(`/search?q=${encodeURIComponent(q.trim())}`);
        // 后端客户行已带名下宠物，展开去重后直接可点，不再逐个补拉详情
        const seen = new Set<string>();
        const found = parseSearch(data).filter((h) => {
          const key = h.pet.id ? `pet:${h.pet.id}` : `cust:${h.customer.id}`;
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
        setHits(found);
        setTruncated(!!data.truncated);
        setError('');
      } catch (e) {
        setHits([]);
        setTruncated(false);
        setError(errMsg(e));
      } finally {
        setLoading(false);
        setSearched(true);
      }
    }, 300);
    return () => window.clearTimeout(timer.current);
  }, [q]);

  return (
    <div>
      <Input
        size={p.large ? 'large' : 'middle'}
        style={p.large ? { height: 52, fontSize: 16 } : undefined}
        prefix={<SearchOutlined />}
        placeholder={p.placeholder || '输入客户姓名、手机号或宠物名'}
        value={q}
        autoFocus={p.autoFocus}
        allowClear
        onChange={(e) => setQ(e.target.value)}
      />
      {loading && <div style={{ padding: 16, textAlign: 'center' }}><Spin /></div>}
      {error && <div style={{ color: '#e5484d', padding: '10px 2px' }}>{error}</div>}
      {!loading && searched && hits.length === 0 && !error && (
        <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={p.emptyText || '没有找到这位客户，可在下方新建档案'} style={{ margin: '12px 0' }} />
      )}
      {hits.length > 0 && (
        <div style={{ border: '1px solid #e3e9f2', borderRadius: 8, marginTop: 10, overflow: 'hidden' }}>
          {hits.map((h, i) => (<React.Fragment key={`frag-${h.pet.id}-${h.customer.id}-${i}`}>
            <div className="result-row" onClick={() => h.pet.id && p.onPick(h)}>
              <div className="pet-avatar">{(h.pet.name || '宠').slice(0, 1)}</div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div>
                  <b>{h.pet.name}</b>
                  <span className="muted">　{[speciesLabel(h.pet.species), h.pet.breed].filter(Boolean).join(' · ') || '—'}
                    {h.pet.weightKg ? ` · ${h.pet.weightKg}kg` : ''}</span>
                  {h.pet.allergyNote && <span style={{ color: '#e5484d' }}>　过敏：{h.pet.allergyNote}</span>}
                </div>
                <div className="muted small">{h.customer.name}　{h.customer.phone || ''}</div>
              </div>
              {p.extraAction ? p.extraAction(h) : <Button type="link">选择</Button>}
            </div>
            {p.onAddPet && h.customer.id && (i === hits.length - 1 || hits[i + 1].customer.id !== h.customer.id) && (
              <div className="result-row" style={{ background: '#f7fafd' }}
                onClick={() => p.onAddPet?.(h.customer)}>
                <div className="pet-avatar" style={{ background: '#e9f1fd', color: '#0b63e5' }}><PlusOutlined /></div>
                <div style={{ flex: 1 }}>
                  <b style={{ color: '#0b63e5' }}>给 {h.customer.name} 新增一只宠物</b>
                  <div className="muted small">家里还有别的宠物没登记，点这里就地添加</div>
                </div>
              </div>
            )}
            </React.Fragment>))}
        </div>
      )}
      {truncated && hits.length > 0 && (
        <div className="muted small" style={{ marginTop: 6 }}>结果较多，只显示前一部分，输入更完整的姓名、手机号或宠物名缩小范围。</div>
      )}
    </div>
  );
}
