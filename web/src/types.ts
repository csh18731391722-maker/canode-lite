// 与 CONTRACT.md 对齐的类型；字段尽量宽容，后端多返回的字段不影响前端。
export interface User { id: string; username?: string; name?: string; phone?: string; role: 'admin' | 'staff' | string; enabled?: boolean; [k: string]: unknown }
export interface Organization {
  id: string; name?: string; phone?: string; address?: string;
  receiptHeader?: string; prescriptionHeader?: string; printFooter?: string;
  paymentMethods?: string[]; printReceipt?: boolean; printPrescription?: boolean;
  [k: string]: unknown;
}

export interface Pet {
  id: string; customerId?: string; name: string; species?: string; breed?: string;
  weightKg?: number | null; birthDate?: string | null; allergyNote?: string | null; sex?: string;
  customer?: Customer; [k: string]: unknown;
}
export interface MemberDiscounts { medical: number | null; grooming: number | null; retail: number | null }
export interface Customer {
  id: string; name: string; phone?: string; pets?: Pet[];
  storedBalanceCents?: number; storedPrincipalCents?: number; storedGiftCents?: number;
  memberDiscounts?: MemberDiscounts | null;
  cards?: CardAccount[]; cardRemainingTimes?: number; [k: string]: unknown;
}
export interface CardAccount {
  id: string; customerId?: string; packageItemId?: string; packageName?: string; name?: string;
  remainingTimes: number; totalTimes?: number; [k: string]: unknown;
}
export interface CatalogItem {
  id: string; name: string; kind: 'drug' | 'service' | 'package' | 'product' | string;
  unit?: string; priceCents: number; costCents?: number; stockQty?: number; barcode?: string | null;
  useMedical?: boolean; useGrooming?: boolean; useRetail?: boolean;
  cardTimes?: number | null;
  expiryDate?: string | null; lowStockThreshold?: number | null; enabled?: boolean;
  [k: string]: unknown;
}
export interface LineItem {
  id?: string; catalogItemId?: string; name: string; unit?: string;
  priceCents: number; qty: number; amountCents?: number;
  category?: string; discountRate?: number | null; memberDiscountCents?: number;
  doseText?: string; dispensed?: boolean; kind?: string;
  [k: string]: unknown;
}
export interface Visit {
  id: string; petId?: string; pet?: Pet; customer?: Customer; orderId?: string | null;
  status: string; chiefComplaint?: string; diagnosis?: string; advice?: string;
  weightKg?: number | null; tempC?: number | null; heartRate?: number | null; respRate?: number | null;
  spo2?: number | null; bpSystolic?: number | null; bpDiastolic?: number | null;
  customerId?: string; items?: LineItem[]; createdAt?: string; [k: string]: unknown;
}
export interface Order {
  id: string; source?: string; status: string; totalCents: number; discountCents?: number;
  memberDiscountCents?: number; cardCoveredCents?: number; paidCents?: number;
  customer?: Customer; pet?: Pet; customerName?: string; petName?: string;
  items?: LineItem[]; payments?: { method: string; amountCents: number }[];
  createdAt?: string; [k: string]: unknown;
}
export interface GroomingOrder {
  id: string; petId?: string; pet?: Pet; customer?: Customer; orderId?: string | null; order?: Order;
  status: string; items?: LineItem[]; createdAt?: string; [k: string]: unknown;
}
export type PayMethod = 'wechat' | 'alipay' | 'cash' | 'stored' | 'card' | 'other';
export interface Dashboard {
  waitingVisits: number; unpaidOrders: number; groomingToday: number;
  raw: Record<string, unknown>;
}
