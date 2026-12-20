import React, { useState } from 'react';
import { Button, Col, Form, Input, InputNumber, Modal, Row, Select, message } from 'antd';
import { api, unwrap } from '../api';
import { errMsg } from '../utils';
import type { Customer, Pet } from '../types';

/** 给已有客户就地新增一只宠物（多宠家庭），建好回调新宠物 */
export default function AddPetModal(p: {
  customer: Customer | null;
  onCancel: () => void;
  onDone: (pet: Pet, customer: Customer) => void;
}) {
  const [form] = Form.useForm();
  const [busy, setBusy] = useState(false);
  const submit = async (v: Record<string, unknown>) => {
    if (!p.customer) return;
    setBusy(true);
    try {
      const pet = unwrap<Pet>(await api.post(`/customers/${p.customer.id}/pets`, {
        name: String(v.name).trim(), species: v.species, breed: (v.breed as string) || '',
        weightKg: v.weightKg ? Number(v.weightKg) : null,
      }), 'pet');
      message.success(`已给 ${p.customer.name} 添加宠物「${pet.name}」。`);
      form.resetFields();
      p.onDone(pet, p.customer);
    } catch (e) {
      message.error(errMsg(e));
    } finally { setBusy(false); }
  };
  return (
    <Modal open={!!p.customer} title={p.customer ? `给 ${p.customer.name} 新增宠物` : '新增宠物'}
      onCancel={p.onCancel} footer={null} destroyOnClose>
      <Form form={form} layout="vertical" onFinish={submit} initialValues={{ species: '犬' }}>
        <Row gutter={12}>
          <Col span={12}>
            <Form.Item name="name" label="宠物名" rules={[{ required: true, message: '请填宠物名' }]}>
              <Input placeholder="如 团团" autoFocus />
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
            <Form.Item name="breed" label="品种"><Input placeholder="如 英短" /></Form.Item>
          </Col>
          <Col span={12}>
            <Form.Item name="weightKg" label="体重（kg）">
              <InputNumber min={0} step={0.1} style={{ width: '100%' }} />
            </Form.Item>
          </Col>
        </Row>
        <Button type="primary" htmlType="submit" block size="large" loading={busy}>添加并选中这只宠物</Button>
      </Form>
    </Modal>
  );
}
