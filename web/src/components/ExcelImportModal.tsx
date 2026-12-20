import React, { useState } from 'react';
import { Alert, Button, Modal, Table, Upload, message } from 'antd';
import { DownloadOutlined, InboxOutlined } from '@ant-design/icons';
import * as XLSX from 'xlsx';
import { api } from '../api';
import { errMsg } from '../utils';

interface Props {
  open: boolean;
  kind: 'customers' | 'catalog';
  onCancel: () => void;
  onDone?: () => void;
}

const SPECS = {
  customers: {
    title: 'Excel 导入老客户',
    endpoint: '/import/customers',
    templateName: '老客户导入模板.xlsx',
    headers: ['客户姓名', '手机号', '宠物名', '物种', '品种'],
    sample: ['张三', '13800000000', '豆豆', '犬', '柯基'],
    map: (r: Record<string, unknown>) => ({
      name: str(r['客户姓名'] ?? r.name),
      phone: str(r['手机号'] ?? r.phone),
      petName: str(r['宠物名'] ?? r.petName),
      species: str(r['物种'] ?? r.species),
      breed: str(r['品种'] ?? r.breed),
    }),
    columns: [
      { title: '客户姓名', dataIndex: 'name' }, { title: '手机号', dataIndex: 'phone' },
      { title: '宠物名', dataIndex: 'petName' }, { title: '物种', dataIndex: 'species' },
      { title: '品种', dataIndex: 'breed' },
    ],
  },
  catalog: {
    title: 'Excel 导入商品/项目目录',
    endpoint: '/import/catalog',
    templateName: '目录导入模板.xlsx',
    headers: ['名称', '单位', '售价(元)', '用途', '条码', '库存数量'],
    sample: ['猫粮 2kg', '袋', 128, '商品', '690000000001', 20],
    map: (r: Record<string, unknown>) => ({
      name: str(r['名称'] ?? r.name),
      unit: str(r['单位'] ?? r.unit),
      priceYuan: Number(r['售价(元)'] ?? r['售价'] ?? r.priceYuan ?? 0),
      use: str(r['用途'] ?? r.use) || 'retail',
      barcode: str(r['条码'] ?? r.barcode),
      stockQty: Number(r['库存数量'] ?? r.stockQty ?? 0),
    }),
    columns: [
      { title: '名称', dataIndex: 'name' }, { title: '单位', dataIndex: 'unit' },
      { title: '售价(元)', dataIndex: 'priceYuan' }, { title: '用途', dataIndex: 'use' },
      { title: '条码', dataIndex: 'barcode' }, { title: '库存', dataIndex: 'stockQty' },
    ],
  },
};
const str = (v: unknown) => (v == null ? '' : String(v).trim());

interface ImportResult { created?: number; skipped?: number; errors?: { row?: number; message?: string }[] | string[] }

export default function ExcelImportModal(p: Props) {
  const spec = SPECS[p.kind];
  const [rows, setRows] = useState<Record<string, unknown>[]>([]);
  const [fileName, setFileName] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ImportResult | null>(null);

  const reset = () => { setRows([]); setFileName(''); setResult(null); };

  const parseFile = async (file: File) => {
    try {
      const buf = await file.arrayBuffer();
      const wb = XLSX.read(buf, { type: 'array' });
      const ws = wb.Sheets[wb.SheetNames[0]];
      const json = XLSX.utils.sheet_to_json<Record<string, unknown>>(ws, { defval: '' });
      const mapped = json
        .map((r) => (spec.map as (x: Record<string, unknown>) => Record<string, unknown>)(r))
        .filter((r) => Object.values(r).some((v) => v !== '' && v !== 0));
      if (!mapped.length) { message.warning('文件里没有读到数据行，请按模板填写（第一行是表头）。'); return; }
      setRows(mapped as Record<string, unknown>[]);
      setFileName(file.name);
      setResult(null);
    } catch {
      message.error('文件解析失败，请确认是 .xlsx / .xls / .csv 文件。');
    }
  };

  const downloadTemplate = () => {
    const ws = XLSX.utils.aoa_to_sheet([spec.headers, spec.sample]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, '导入');
    XLSX.writeFile(wb, spec.templateName);
  };

  const submit = async () => {
    setBusy(true);
    try {
      const r = await api.post<ImportResult>(spec.endpoint, { rows });
      setResult(r || {});
      message.success(`导入完成：新建 ${r?.created ?? 0} 条，跳过 ${r?.skipped ?? 0} 条。`);
      p.onDone?.();
    } catch (e) {
      message.error(errMsg(e));
    } finally { setBusy(false); }
  };

  return (
    <Modal
      open={p.open}
      title={spec.title}
      width={720}
      onCancel={() => { reset(); p.onCancel(); }}
      footer={[
        <Button key="tpl" icon={<DownloadOutlined />} onClick={downloadTemplate}>下载模板</Button>,
        <Button key="cancel" onClick={() => { reset(); p.onCancel(); }}>关闭</Button>,
        <Button key="ok" type="primary" disabled={!rows.length} loading={busy} onClick={submit}>
          导入 {rows.length ? `${rows.length} 行` : ''}
        </Button>,
      ]}
      destroyOnClose
    >
      <p className="muted" style={{ marginTop: 0 }}>
        表头须与模板一致：{spec.headers.join('、')}。
        {p.kind === 'catalog' && '用途填医疗 / 洗护 / 商品，多用途用逗号分隔，如「医疗,商品」。'}
        {p.kind === 'customers' && '物种填犬 / 猫 / 其他。手机号相同的客户会跳过，结果在下方逐行显示。'}
      </p>
      <Upload.Dragger
        accept=".xlsx,.xls,.csv"
        showUploadList={false}
        beforeUpload={(f) => { void parseFile(f as File); return false; }}
      >
        <p className="ant-upload-drag-icon"><InboxOutlined /></p>
        <p>点击或拖拽 Excel 文件到这里</p>
        {fileName && <p className="muted">{fileName}，共 {rows.length} 行</p>}
      </Upload.Dragger>

      {rows.length > 0 && (
        <Table
          size="small"
          style={{ marginTop: 14 }}
          rowKey={(_, i) => String(i)}
          columns={spec.columns}
          dataSource={rows.slice(0, 8)}
          pagination={false}
          footer={() => rows.length > 8 ? `仅预览前 8 行，共 ${rows.length} 行` : undefined}
        />
      )}
      {result && (
        <div style={{ marginTop: 14 }}>
          <Alert
            type={(result.errors?.length ?? 0) ? 'warning' : 'success'}
            showIcon
            message={`新建 ${result.created ?? 0} 条，跳过 ${result.skipped ?? 0} 条${result.errors?.length ? `，${result.errors.length} 行有问题` : ''}`}
          />
          {!!result.errors?.length && (
            <ul style={{ margin: '10px 0 0', paddingLeft: 18, color: '#e5484d', maxHeight: 180, overflow: 'auto' }}>
              {result.errors.map((e, i) => (
                <li key={i}>{typeof e === 'string' ? e : `第 ${e.row ?? i + 2} 行：${e.message || '导入失败'}`}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </Modal>
  );
}
