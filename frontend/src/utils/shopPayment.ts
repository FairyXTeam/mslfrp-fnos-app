import { get, post } from '../api/client';

export const pointsPerYuan = 100;

export const paymentMethods = {
  alipay: { label: '支付宝', app: '支付宝', color: '#1677FF' },
  wxpay: { label: '微信支付', app: '微信', color: '#00C250' },
  douyinpay: { label: '抖音支付', app: '抖音', color: '#FE2C55' }
} as const;

export type PaymentMethod = keyof typeof paymentMethods;

export interface RechargeOrder {
  id: string;
  uid: number;
  amount: number;
  method: PaymentMethod;
  payUrl: string;
}

export function requestErrorMessage(error: unknown, fallback: string): string {
  if (error && typeof error === 'object') {
    const err = error as { data?: { msg?: string; message?: string } | string; message?: string };
    if (err.data && typeof err.data === 'object') {
      if (err.data.msg) return err.data.msg;
      if (err.data.message) return err.data.message;
    } else if (typeof err.data === 'string' && err.data) {
      return err.data;
    }
    if (err.message) return err.message;
  }
  return fallback;
}

export function isMobilePaymentDevice(): boolean {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return false;
  return (
    /phone|pad|pod|iPhone|iPod|ios|iPad|Android|Mobile|BlackBerry|IEMobile|MQQBrowser|JUC|Fennec|wOSBrowser|BrowserNG|WebOS|Symbian|Windows Phone/i.test(
      navigator.userAgent
    ) || window.innerWidth < 768
  );
}

export async function createRechargeOrder(
  amount: number,
  method: PaymentMethod,
  uid: number
): Promise<RechargeOrder> {
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new Error('请输入正整数充值金额');
  }
  if (!uid) throw new Error('请先登录');

  const response = await post('/api/shop/pay', {
    price: amount,
    pay: method,
    device: isMobilePaymentDevice() ? 'mobile' : 'pc'
  });
  if (!response || response.code !== 200 || !response.data) {
    throw new Error(response?.msg || '创建支付订单失败');
  }
  const { out_trade_no: id, payUrl } = response.data;
  return { id, uid, amount, method, payUrl: payUrl || '' };
}

export async function checkRecharge(order: RechargeOrder): Promise<'unpaid' | 'crediting' | 'credited'> {
  const payment = await get('/api/shop/getPayResult', { order: order.id });
  if (!payment || payment.code !== 200) {
    if (payment?.msg === '订单未支付') return 'unpaid';
    throw new Error(payment?.msg || '查询支付结果失败');
  }

  const matchesOrder =
    Array.isArray(payment.data) &&
    payment.data.some(
      (entry: { uid: number; orderid: string; price: number }) =>
        Number(entry.uid) === order.uid && entry.orderid === order.id && Number(entry.price) === order.amount
    );
  if (!matchesOrder) throw new Error('支付订单与当前账户或金额不符');

  // Confirm points have landed in ledger before triggering purchase
  const ledger = await get('/api/score/usage');
  if (!ledger || ledger.code !== 200 || !Array.isArray(ledger.data)) {
    throw new Error(ledger?.msg || '查询积分到账失败');
  }
  const action = `积分充值，订单号：${order.id}`;
  return ledger.data.some(
    (entry: { uid: number; actions: string; price: number }) =>
      Number(entry.uid) === order.uid &&
      entry.actions === action &&
      Number(entry.price) === order.amount * pointsPerYuan
  )
    ? 'credited'
    : 'crediting';
}
