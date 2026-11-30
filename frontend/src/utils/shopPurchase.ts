import { get, getAuthToken, post } from '../api/client';
import { pointsPerYuan, requestErrorMessage, type RechargeOrder } from './shopPayment';

export interface ProductQuote {
  good: number;
  count: number;
  name: string;
  type: string;
  memberType: number | null;
  memberDay: number | null;
  totalScore: number;
  refundScore: number;
  missingScore: number;
  blockedReason: string;
}

export interface ShopQuotes {
  uid: number;
  score: number;
  quotes: ProductQuote[];
}

export interface PendingPurchase {
  order: RechargeOrder;
  product: ProductQuote;
  createdAt: number;
}

type TerminalResult = { status: 'completed' | 'failed' | 'cancelled' | 'unknown'; message: string };
export type PurchaseResult = TerminalResult | { status: 'pending'; message: string };
type PurchaseProgress = TerminalResult | { status: 'submitting' } | { status: 'retry'; retryAt: number };

const pendingKey = 'msl_store.pendingPurchase';
const progressPrefix = 'msl_store.purchaseProgress.';
const retentionMs = 7 * 24 * 60 * 60 * 1000;
const resultUnknown = '兑换请求已提交，暂时无法确认结果。请先核对积分账单和商品权益。';

const memoryLocks = new Map<string, Promise<unknown>>();

function withPurchaseLock<T>(key: string, task: () => Promise<T> | T): Promise<T> {
  if (typeof navigator !== 'undefined' && navigator.locks) {
    return navigator.locks.request(key, task);
  }
  const previous = memoryLocks.get(key) || Promise.resolve();
  const next = previous.then(
    () => task(),
    () => task()
  );
  memoryLocks.set(key, next);
  next.finally(() => {
    if (memoryLocks.get(key) === next) {
      memoryLocks.delete(key);
    }
  });
  return next;
}

export function yuanForPoints(points: number): string {
  return (points / pointsPerYuan).toLocaleString('zh-CN', { useGrouping: false, maximumFractionDigits: 2 });
}

export async function fetchShopQuotes(good?: number, count = 1): Promise<ShopQuotes> {
  const response = await get('/api/shop/buyQuote', good === undefined ? undefined : { good, count });
  if (!response || response.code !== 200 || !response.data) {
    throw new Error(response?.msg || '获取商品报价失败');
  }
  return response.data;
}

export function sameProduct(first: ProductQuote, second: ProductQuote): boolean {
  return (
    first.good === second.good &&
    first.count === second.count &&
    first.name === second.name &&
    first.type === second.type &&
    first.memberType === second.memberType &&
    first.memberDay === second.memberDay
  );
}

export async function redeemProduct(good: number, count: number): Promise<{ code: number; msg: string }> {
  return post('/api/shop/buy', { good, count }, { timeout: 15000 });
}

export function readPendingPurchase(): PendingPurchase | undefined {
  try {
    const stored = sessionStorage.getItem(pendingKey);
    if (!stored) return;
    const pending: PendingPurchase = JSON.parse(stored);
    if (pending.order?.id && pending.product && Date.now() - pending.createdAt < retentionMs) {
      return pending;
    }
    sessionStorage.removeItem(pendingKey);
  } catch {
    return;
  }
}

export function verifyPurchaseStorage() {
  try {
    const probeKey = `${pendingKey}.probe`;
    sessionStorage.setItem(probeKey, '1');
    sessionStorage.removeItem(probeKey);
    localStorage.setItem(probeKey, '1');
    localStorage.removeItem(probeKey);
  } catch {
    throw new Error('浏览器禁止保存订单，可以前往充值页充值后兑换。');
  }
}

export function savePendingPurchase(pending: PendingPurchase) {
  sessionStorage.setItem(pendingKey, JSON.stringify(pending));
}

export function clearPendingPurchase(pending: PendingPurchase) {
  if (readPendingPurchase()?.order.id === pending.order.id) {
    sessionStorage.removeItem(pendingKey);
  }
}

function progressKey(pending: PendingPurchase) {
  return `${progressPrefix}${pending.order.uid}.${pending.order.id}`;
}

export function readPurchaseProgress(pending: PendingPurchase): PurchaseProgress | undefined {
  const data = localStorage.getItem(progressKey(pending));
  if (data) {
    const saved: { expiresAt: number; progress: PurchaseProgress } = JSON.parse(data);
    return saved.progress;
  }
}

function savePurchaseProgress(pending: PendingPurchase, progress: PurchaseProgress) {
  localStorage.setItem(
    progressKey(pending),
    JSON.stringify({
      expiresAt: pending.createdAt + retentionMs,
      progress
    })
  );
}

export function prunePurchaseProgress() {
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (key?.startsWith(progressPrefix)) {
        const saved = JSON.parse(localStorage.getItem(key) ?? 'null');
        if (saved?.expiresAt <= Date.now()) {
          localStorage.removeItem(key);
        }
      }
    }
  } catch {
    // Checkout validates storage before creating a new payment.
  }
}

function terminalResult(
  pending: PendingPurchase,
  status: TerminalResult['status'],
  message: string
): TerminalResult {
  const result = { status, message };
  savePurchaseProgress(pending, result);
  return result;
}

export function cancelPendingPurchase(pending: PendingPurchase): Promise<TerminalResult> {
  return withPurchaseLock(progressKey(pending), () => {
    const progress = readPurchaseProgress(pending);
    if (progress?.status === 'submitting') return { status: 'unknown', message: resultUnknown };
    if (progress && progress.status !== 'retry') return progress;
    return terminalResult(pending, 'cancelled', '已取消兑换。若订单已支付，充值积分仍将计入账户余额。');
  });
}

function shortRetryDelay(error: unknown): number | undefined {
  const err = error as { status?: number; headers?: Record<string, any>; data?: any };
  if (err?.status !== 429) return;
  const header = err.headers?.['retry-after'];
  const seconds =
    header === undefined || header === null
      ? err.data?.msg?.includes('10 秒')
        ? 10
        : NaN
      : Number(header);
  if (Number.isFinite(seconds) && seconds >= 0 && seconds <= 10) {
    return seconds * 1000 + 250;
  }
}

async function submitPaidPurchase(
  pending: PendingPurchase,
  isCurrent: () => boolean
): Promise<PurchaseResult> {
  const progress = readPurchaseProgress(pending);
  if (progress?.status === 'submitting') {
    return terminalResult(pending, 'unknown', resultUnknown);
  }
  if (progress && progress.status !== 'retry') return progress;

  if (progress?.status === 'retry') {
    const remaining = progress.retryAt - Date.now();
    if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
  }
  if (!isCurrent()) return { status: 'pending', message: '' };

  const authToken = getAuthToken();
  let latest: ShopQuotes;
  try {
    latest = await fetchShopQuotes(pending.product.good, pending.product.count);
  } catch (error) {
    const status = (error as { status?: number })?.status;
    if (status === 404) {
      return terminalResult(pending, 'failed', '商品已下架，充值积分已到账。');
    }
    return { status: 'pending', message: requestErrorMessage(error, '暂时无法查询商品报价，请重试。') };
  }
  if (!isCurrent() || !authToken || getAuthToken() !== authToken || latest.uid !== pending.order.uid) {
    return { status: 'pending', message: '请使用支付时的账户继续兑换。' };
  }

  const product = latest.quotes[0];
  if (product?.blockedReason) return terminalResult(pending, 'failed', product.blockedReason);
  if (
    !product ||
    !sameProduct(pending.product, product) ||
    product.totalScore > pending.product.totalScore ||
    product.totalScore - product.refundScore > pending.product.totalScore - pending.product.refundScore
  ) {
    return terminalResult(pending, 'failed', '商品、规格或所需积分已变化，请重新确认兑换。');
  }
  if (product.missingScore > 0) {
    return terminalResult(pending, 'failed', `账户还缺 ${product.missingScore} 积分，请重新确认兑换。`);
  }
  if (Date.now() - pending.createdAt >= retentionMs) {
    return { status: 'failed', message: '订单已超过续接期限，请在商城重新确认兑换。' };
  }

  savePurchaseProgress(pending, { status: 'submitting' });
  try {
    const result = await redeemProduct(product.good, product.count);
    if (result.code === 200) return terminalResult(pending, 'completed', result.msg || '兑换成功！');
    if (result.code >= 500) return terminalResult(pending, 'unknown', resultUnknown);
    return terminalResult(pending, 'failed', result.msg || '兑换失败');
  } catch (error) {
    const delay = progress?.status === 'retry' ? undefined : shortRetryDelay(error);
    if (delay !== undefined) {
      savePurchaseProgress(pending, { status: 'retry', retryAt: Date.now() + delay });
      return { status: 'pending', message: '' };
    }
    const status = (error as { status?: number })?.status;
    if (status && status >= 400 && status < 500) {
      return terminalResult(pending, 'failed', requestErrorMessage(error, '兑换失败'));
    }
    return terminalResult(pending, 'unknown', resultUnknown);
  }
}

export async function finishPaidPurchase(
  pending: PendingPurchase,
  isCurrent: () => boolean
): Promise<PurchaseResult> {
  const submit = () =>
    withPurchaseLock(progressKey(pending), () => submitPaidPurchase(pending, isCurrent));
  const result = await submit();
  if (
    result.status === 'pending' &&
    !result.message &&
    isCurrent() &&
    readPurchaseProgress(pending)?.status === 'retry'
  ) {
    return submit();
  }
  return result;
}
