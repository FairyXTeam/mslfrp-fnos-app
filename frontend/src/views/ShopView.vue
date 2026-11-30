<script setup lang="ts">
import { computed, onActivated, onDeactivated, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue';
import { get, getAuthToken, post } from '../api/client';
import { useAppStore } from '../stores/app';
import { confirmModal } from '../utils/confirm';
import { toast } from '../utils/toast';
import BaseModal from '../components/common/BaseModal.vue';
import PaymentMethodPicker from '../components/shop/PaymentMethodPicker.vue';
import RechargeCheckoutModal from '../components/shop/RechargeCheckoutModal.vue';
import {
  createRechargeOrder,
  isMobilePaymentDevice,
  pointsPerYuan,
  requestErrorMessage,
  type PaymentMethod,
  type RechargeOrder
} from '../utils/shopPayment';
import {
  cancelPendingPurchase,
  clearPendingPurchase,
  fetchShopQuotes,
  finishPaidPurchase,
  prunePurchaseProgress,
  readPendingPurchase,
  readPurchaseProgress,
  redeemProduct,
  sameProduct,
  savePendingPurchase,
  verifyPurchaseStorage,
  yuanForPoints,
  type PendingPurchase,
  type ProductQuote,
  type PurchaseResult,
  type ShopQuotes
} from '../utils/shopPurchase';
import {
  CreditCardIcon,
  ExclamationTriangleIcon,
  InformationCircleIcon,
  SparklesIcon,
  TicketIcon
} from '@heroicons/vue/24/outline';

const appStore = useAppStore();

// Sub tabs: 'services' | 'recharge'
const subTab = ref<'services' | 'recharge'>('services');

// --- 1. Services / Goods State ---
interface GoodItem {
  id: number;
  name: string;
  price: number;
  originPrice?: number;
  description: string;
  type: string;
  memberDay?: number;
}

interface PurchaseOption {
  label: string;
  value: number;
  displayInfo: string;
  description?: string;
}

const goods = ref<GoodItem[]>([]);
const loading = ref(false);
const accountScore = ref<number>();
const accountUid = ref<number>();
const catalogQuotes = shallowRef(new Map<number, ProductQuote>());

// Direct Purchase / Upgrade Quote Dialog
const buyDialogVisible = ref(false);
const selectedGood = ref<GoodItem | null>(null);
const selectedCount = ref(1);
const quote = shallowRef<ProductQuote>();
const quoteLoading = ref(false);
const quoteError = ref('');
const paying = ref(false);

// Checkout & Settlement States
const payMethod = ref<PaymentMethod>('alipay');
const checkout = shallowRef<PendingPurchase>();
const settlement = shallowRef<PendingPurchase>();
const settlementVisible = ref(false);
const settling = ref(false);
const settlementResult = shallowRef<PurchaseResult>();

// --- 2. Standalone Recharge & CDK State ---
const exchangeCode = ref('');
const selectedAmount = ref<number>(10);
const customAmount = ref<number | null>(null);
const presetAmounts = [5, 10, 20, 50, 100];
const exchanging = ref(false);
const rechargePaying = ref(false);
const standaloneOrder = shallowRef<RechargeOrder>();

const isMobile = ref(isMobilePaymentDevice());
let quoteRequest = 0;
let pageActive = false;

const rechargeYuan = computed(() => (quote.value ? Math.ceil(quote.value.missingScore / pointsPerYuan) : 0));
const extraPoints = computed(() => rechargeYuan.value * pointsPerYuan - (quote.value?.missingScore ?? 0));
const rechargeTabAmount = computed(() => {
  const custom = customAmount.value !== null && customAmount.value !== undefined ? Number(customAmount.value) : 0;
  return custom > 0 ? custom : selectedAmount.value;
});
const displayScore = computed(() => accountScore.value ?? appStore.userInfo.score);

const currentOptions = computed<PurchaseOption[]>(() => {
  const item = selectedGood.value;
  if (!item || !hasOptions(item)) return [];

  if (item.type === 'frp') {
    return [
      { label: '1个月', value: 1, displayInfo: '30 天' },
      { label: '1季度', value: 3, displayInfo: '90 天' },
      { label: '半年', value: 6, displayInfo: '180 天' },
      { label: '1年', value: 12, displayInfo: '360 天' }
    ];
  }

  return [
    { label: '1个', value: 1, displayInfo: '+1 隧道' },
    { label: '2个', value: 2, displayInfo: '+2 隧道' },
    { label: '3个', value: 3, displayInfo: '+3 隧道' }
  ];
});

function hasOptions(item: GoodItem) {
  return (item.type === 'frp' && item.memberDay === 30) || (item.type === 'frp_extra_tunnels' && item.memberDay === 1);
}

function applyAccount(data: ShopQuotes) {
  accountScore.value = data.score;
  accountUid.value = data.uid;
}

function canRedeemCard(item: GoodItem) {
  const itemQuote = catalogQuotes.value.get(item.id);
  const needed = itemQuote && !itemQuote.blockedReason ? itemQuote.totalScore - itemQuote.refundScore : item.price;
  return needed <= displayScore.value;
}

async function fetchGoods() {
  try {
    const res = await get('/api/shop/getGoods');
    if (res && res.code === 200 && Array.isArray(res.data)) {
      goods.value = res.data.filter((item: GoodItem) => item.type !== 'ai_tokens');
    } else {
      toast.error(res?.msg || '获取增值服务列表失败');
    }
  } catch (err: any) {
    toast.error(err.message || '获取增值服务列表失败');
  }
}

async function refreshCatalogQuotes() {
  try {
    const data = await fetchShopQuotes();
    if (!pageActive) return;
    applyAccount(data);
    catalogQuotes.value = new Map(data.quotes.map((item) => [item.good, item]));
  } catch {
    // Non-blocking: card pricing still falls back to item.price if quote fails
  }
}

async function refreshBalance() {
  await Promise.allSettled([refreshCatalogQuotes(), appStore.fetchUserInfo()]);
}

async function recoverPendingPurchase() {
  const pending = readPendingPurchase();
  if (!pending) return;

  let uid = accountUid.value ?? (appStore.isLoggedIn ? appStore.userInfo.uid : undefined);
  if (!uid) {
    await appStore.fetchUserInfo().catch(() => {});
    uid = appStore.isLoggedIn ? appStore.userInfo.uid : undefined;
  }
  if (!pageActive || pending.order.uid !== uid) return;

  try {
    const progress = readPurchaseProgress(pending);
    if (progress && progress.status !== 'retry' && progress.status !== 'submitting') {
      showSettlement(pending, progress);
    } else if (!checkout.value && !settlementVisible.value) {
      checkout.value = pending;
    }
  } catch {
    toast.warning('暂时无法恢复待完成订单，请检查浏览器存储设置');
  }
}

async function initShopData() {
  prunePurchaseProgress();
  loading.value = goods.value.length === 0;
  await Promise.allSettled([fetchGoods(), refreshCatalogQuotes()]);
  if (!pageActive) return;
  loading.value = false;
  await recoverPendingPurchase();
}

onMounted(async () => {
  pageActive = true;
  isMobile.value = isMobilePaymentDevice();
  await initShopData();
});

onActivated(async () => {
  pageActive = true;
  isMobile.value = isMobilePaymentDevice();
  await initShopData();
});

onDeactivated(() => {
  pageActive = false;
  quoteRequest++;
});

onUnmounted(() => {
  pageActive = false;
  quoteRequest++;
});

watch(
  () => appStore.isLoggedIn,
  (loggedIn) => {
    if (loggedIn && pageActive) {
      void initShopData();
    }
  }
);

function handleBuyClick(good: GoodItem) {
  if (good.price === 0 || paying.value || checkout.value || settlementVisible.value) return;
  selectedGood.value = good;
  selectedCount.value = 1;
  buyDialogVisible.value = true;
}

async function loadQuote() {
  const item = selectedGood.value;
  if (!item || !buyDialogVisible.value) return;
  const request = ++quoteRequest;
  quoteLoading.value = true;
  quoteError.value = '';
  quote.value = undefined;

  try {
    const data = await fetchShopQuotes(item.id, selectedCount.value);
    if (request !== quoteRequest) return;
    applyAccount(data);
    quote.value = data.quotes[0];
    if (!quote.value) quoteError.value = '商品当前不可兑换';
  } catch (error) {
    if (request === quoteRequest) {
      quoteError.value = requestErrorMessage(error, '获取商品报价失败');
    }
  } finally {
    if (request === quoteRequest) {
      quoteLoading.value = false;
    }
  }
}

watch([selectedGood, selectedCount, buyDialogVisible], () => {
  if (buyDialogVisible.value) void loadQuote();
  else quoteRequest++;
});

async function ensureMobileWechatAllowed(): Promise<boolean> {
  isMobile.value = isMobilePaymentDevice();
  if (!isMobile.value || payMethod.value !== 'wxpay') return true;

  const confirmed = await confirmModal({
    title: '微信支付提示',
    message:
      '移动端暂不支持直接拉起微信支付，请前往 PC 端客户端或 MSL 用户中心 (user.mslmc.net) 使用微信支付充值，或改用支付宝 / 抖音支付。',
    confirmText: '前往 MSL 用户中心',
    cancelText: '改用支付宝支付',
    type: 'warning'
  });

  if (confirmed) {
    window.open('https://user.mslmc.net/user/shop', '_blank');
  } else {
    payMethod.value = 'alipay';
  }
  return false;
}

async function confirmPurchase() {
  const displayed = quote.value;
  if (paying.value || quoteLoading.value || !displayed || displayed.blockedReason) return;

  if (rechargeYuan.value > 0 && !(await ensureMobileWechatAllowed())) {
    return;
  }

  paying.value = true;
  const uid = accountUid.value;
  const authToken = getAuthToken();

  try {
    const latest = await fetchShopQuotes(displayed.good, displayed.count);
    if (!pageActive || !buyDialogVisible.value) return;
    if (!authToken || authToken !== getAuthToken() || latest.uid !== uid) {
      throw new Error('账户状态已变化，请重新打开购买弹窗');
    }

    const current = latest.quotes[0];
    applyAccount(latest);
    quote.value = current;
    if (!current || current.blockedReason) return;

    if (
      !sameProduct(displayed, current) ||
      displayed.totalScore !== current.totalScore ||
      displayed.refundScore !== current.refundScore ||
      displayed.missingScore !== current.missingScore
    ) {
      toast.info('报价已更新，请确认新的兑换条件');
      return;
    }

    if (current.missingScore === 0) {
      const result = await redeemProduct(current.good, current.count);
      if (result.code !== 200) throw new Error(result.msg || '兑换失败');
      buyDialogVisible.value = false;
      toast.success(result.msg || '兑换成功！');
      await refreshBalance();
      return;
    }

    verifyPurchaseStorage();
    const previous = readPendingPurchase();
    if (previous?.order.uid === latest.uid) {
      buyDialogVisible.value = false;
      checkout.value = previous;
      return;
    }

    const order = await createRechargeOrder(rechargeYuan.value, payMethod.value, latest.uid);
    const pending: PendingPurchase = { order, product: current, createdAt: Date.now() };
    savePendingPurchase(pending);
    buyDialogVisible.value = false;
    checkout.value = pending;
  } catch (error) {
    toast.error(requestErrorMessage(error, '提交订单失败'));
  } finally {
    paying.value = false;
  }
}

function showSettlement(pending: PendingPurchase, result?: PurchaseResult) {
  settlement.value = pending;
  settlementResult.value = result;
  settlementVisible.value = true;
  if (result && result.status !== 'pending') {
    clearPendingPurchase(pending);
  }
}

async function settlePurchase() {
  const pending = settlement.value;
  if (!pending || settling.value) return;
  settling.value = true;
  settlementResult.value = undefined;
  try {
    const result = await finishPaidPurchase(pending, () => pageActive && settlement.value === pending);
    if (!pageActive) return;
    showSettlement(pending, result);
    void refreshBalance();
  } catch {
    if (pageActive) {
      showSettlement(pending, { status: 'pending', message: '暂时无法确认兑换状态，请重试查询。' });
    }
  } finally {
    settling.value = false;
  }
}

function onCheckoutCredited() {
  const pending = checkout.value;
  if (!pending) return;
  checkout.value = undefined;
  showSettlement(pending);
  void settlePurchase();
}

async function cancelPurchase(pending: PendingPurchase) {
  try {
    if (checkout.value === pending) checkout.value = undefined;
    const result = await cancelPendingPurchase(pending);
    if (!pageActive) return;
    clearPendingPurchase(pending);
    if (result.status === 'cancelled') {
      settlementVisible.value = false;
      toast.info(result.message);
    } else {
      showSettlement(pending, result);
    }
    void refreshBalance();
  } catch {
    toast.error('暂时无法更新订单状态，请回到商城后重试');
    if (pageActive && !settlementVisible.value) checkout.value = pending;
  }
}

// --- Recharge & CDK Actions ---
async function handleExchange() {
  const code = exchangeCode.value.trim();
  if (!code) {
    toast.warning('请输入卡密兑换码');
    return;
  }

  exchanging.value = true;
  try {
    const res = await post('/api/shop/exchange', { code });
    if (res && res.code === 200) {
      toast.success(res.msg || '卡密兑换成功！');
      exchangeCode.value = '';
      await refreshBalance();
    } else {
      toast.error(res?.msg || '兑换失败，卡密无效或已被使用');
    }
  } catch (err: any) {
    toast.error(err.message || '网络请求错误');
  } finally {
    exchanging.value = false;
  }
}

async function handlePay() {
  if (rechargePaying.value || standaloneOrder.value) return;
  const amount = rechargeTabAmount.value;
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    toast.warning('请输入正整数充值金额');
    return;
  }

  if (!(await ensureMobileWechatAllowed())) {
    return;
  }

  rechargePaying.value = true;
  try {
    if (!appStore.userInfo.uid) await appStore.fetchUserInfo();
    standaloneOrder.value = await createRechargeOrder(amount, payMethod.value, appStore.userInfo.uid);
  } catch (error) {
    toast.error(requestErrorMessage(error, '发起充值订单失败'));
  } finally {
    rechargePaying.value = false;
  }
}

async function onStandaloneCredited() {
  standaloneOrder.value = undefined;
  toast.success('支付成功，积分已实时到账！');
  await refreshBalance();
}
</script>

<template>
  <div class="flex flex-col h-full overflow-y-auto p-2 sm:p-3 md:p-4">
    <!-- Header Card -->
    <div
      class="shrink-0 p-4 sm:p-5 bg-white dark:bg-zinc-900 rounded-2xl border border-zinc-200/80 dark:border-zinc-800 shadow-2xs mb-4 sm:mb-5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
    >
      <div class="flex-1 min-w-0">
        <h1 class="text-base sm:text-lg font-bold text-zinc-900 dark:text-white tracking-tight m-0">增值服务</h1>
        <p class="text-xs text-zinc-500 dark:text-zinc-400 mt-1 m-0 leading-relaxed">
          升级服务特权、扩增隧道上限及在线账户充值，支持差价自动折算与补差一键购买。
        </p>
      </div>

      <div
        class="flex items-center self-start sm:self-auto gap-2 px-3.5 py-1.5 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200/60 dark:border-amber-900/40 text-amber-900 dark:text-amber-300 text-xs shrink-0 whitespace-nowrap"
      >
        <span>当前余额:</span>
        <span class="font-bold text-sm font-mono">{{ displayScore }}</span>
        <span class="text-xs opacity-75">积分</span>
        <button
          v-if="subTab !== 'recharge'"
          @click="subTab = 'recharge'"
          class="ml-1 px-2.5 py-1 rounded-lg bg-amber-500 hover:bg-amber-600 text-white font-semibold text-[11px] border-0 cursor-pointer shadow-xs transition-colors"
        >
          充值
        </button>
      </div>
    </div>

    <!-- Segmented Control -->
    <div class="flex items-center p-1 bg-zinc-100 dark:bg-zinc-800/80 rounded-xl mb-5 w-full sm:max-w-xs shrink-0">
      <button
        type="button"
        @click="subTab = 'services'"
        :class="[
          'flex-1 py-1.5 px-3 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 transition-all border-0 cursor-pointer',
          subTab === 'services'
            ? 'bg-white dark:bg-zinc-700 text-blue-600 dark:text-blue-400 shadow-xs'
            : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-200 bg-transparent'
        ]"
      >
        <SparklesIcon class="w-4 h-4" />
        <span>服务项目</span>
      </button>

      <button
        type="button"
        @click="subTab = 'recharge'"
        :class="[
          'flex-1 py-1.5 px-3 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 transition-all border-0 cursor-pointer',
          subTab === 'recharge'
            ? 'bg-white dark:bg-zinc-700 text-amber-600 dark:text-amber-400 shadow-xs'
            : 'text-zinc-600 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-200 bg-transparent'
        ]"
      >
        <CreditCardIcon class="w-4 h-4" />
        <span>充值与卡密</span>
      </button>
    </div>

    <!-- ======================================= -->
    <!-- TAB 1: Services & Goods Cards -->
    <!-- ======================================= -->
    <div v-if="subTab === 'services'" class="flex-1 flex flex-col gap-5 pb-12">
      <!-- Rules Notice Card -->
      <div
        class="bg-white dark:bg-zinc-900 rounded-2xl border border-blue-200/70 dark:border-blue-500/25 overflow-hidden shadow-2xs"
      >
        <div
          class="bg-blue-50/70 dark:bg-blue-500/10 px-4 py-2.5 border-b border-blue-100/80 dark:border-blue-500/20 flex items-center gap-2 text-blue-700 dark:text-blue-400 font-bold text-xs"
        >
          <InformationCircleIcon class="w-4 h-4 shrink-0" />
          <span>兑换须知与升级规则</span>
        </div>
        <div class="p-3.5 sm:px-4 flex flex-col gap-1.5 text-xs text-zinc-600 dark:text-zinc-400 leading-relaxed">
          <div class="flex items-start gap-2">
            <span class="w-1.5 h-1.5 rounded-full bg-zinc-400 dark:bg-zinc-600 mt-1.5 shrink-0"></span>
            <span>虚拟商品兑换后，积分不支持自动退还；积分不足时可直接补差价付款兑换。</span>
          </div>
          <div class="flex items-start gap-2">
            <span class="w-1.5 h-1.5 rounded-full bg-blue-500 mt-1.5 shrink-0"></span>
            <span>
              <strong class="text-zinc-800 dark:text-zinc-200">支持差价折算：</strong>
              升级高级会员时，系统将按当前会员组的日均价格自动折算退还剩余时长对应积分。
            </span>
          </div>
        </div>
      </div>

      <div v-if="loading && goods.length === 0" class="flex flex-col items-center justify-center py-20 gap-3">
        <div
          class="w-8 h-8 border-3 border-zinc-200 dark:border-zinc-700 border-t-blue-600 rounded-full animate-spin"
        ></div>
        <span class="text-xs text-zinc-400">正在拉取增值服务...</span>
      </div>

      <div v-else-if="goods.length === 0" class="flex flex-col items-center justify-center py-20 text-zinc-400 text-xs">
        暂无可兑换的增值服务
      </div>

      <div v-else class="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-5">
        <div
          v-for="item in goods"
          :key="item.id"
          class="bg-white dark:bg-zinc-900 rounded-2xl border border-zinc-200/80 dark:border-zinc-800 p-5 shadow-sm hover:shadow-md transition-all flex flex-col justify-between"
        >
          <div class="flex flex-col gap-3">
            <div class="flex items-start justify-between gap-2">
              <div class="flex flex-col min-w-0">
                <span class="font-bold text-base text-zinc-900 dark:text-white truncate">{{ item.name }}</span>
                <span class="text-xs text-zinc-400 mt-0.5">编号: #{{ item.id }}</span>
              </div>
              <div class="flex flex-col items-end shrink-0">
                <span
                  v-if="item.price === 0"
                  class="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-50 text-emerald-600 dark:bg-emerald-500/10 dark:text-emerald-400 border border-emerald-200 dark:border-emerald-800/40"
                >
                  完全免费
                </span>
                <span
                  v-else-if="item.originPrice && item.originPrice > item.price"
                  class="px-2 py-0.5 rounded text-[10px] font-bold bg-rose-50 text-rose-600 dark:bg-rose-500/10 dark:text-rose-400 border border-rose-200 dark:border-rose-800/40"
                >
                  限时特惠 {{ Math.round((1 - item.price / item.originPrice) * 100) }}% OFF
                </span>
                <div class="flex items-baseline gap-1 mt-1">
                  <span
                    v-if="item.originPrice && item.originPrice > item.price"
                    class="text-xs text-zinc-400 dark:text-zinc-500 line-through font-mono"
                  >
                    {{ item.originPrice }}
                  </span>
                  <span
                    :class="[
                      'text-lg font-black font-mono',
                      item.price !== 0 && !canRedeemCard(item)
                        ? 'text-rose-600 dark:text-rose-400'
                        : 'text-blue-600 dark:text-blue-400'
                    ]"
                  >
                    {{ item.price }}
                  </span>
                  <span class="text-xs text-zinc-400">积分</span>
                  <span
                    v-if="item.price > 0"
                    class="ml-1 px-1.5 py-0.5 rounded bg-blue-50 dark:bg-blue-500/15 text-blue-600 dark:text-blue-300 border border-blue-200/60 dark:border-blue-500/25 text-[10px] font-mono font-semibold"
                  >
                    ¥{{ yuanForPoints(item.price) }}
                  </span>
                </div>
              </div>
            </div>

            <p
              class="text-xs text-zinc-600 dark:text-zinc-300 leading-relaxed bg-zinc-50 dark:bg-zinc-800/40 p-3 rounded-xl border border-zinc-100 dark:border-zinc-800 m-0"
              v-html="item.description.replace(/\n/g, '<br>')"
            ></p>
          </div>

          <button
            v-if="item.price === 0"
            disabled
            class="mt-4 w-full py-2.5 rounded-xl bg-zinc-100 dark:bg-zinc-800 text-zinc-400 dark:text-zinc-500 text-xs font-semibold cursor-not-allowed border border-zinc-200/60 dark:border-zinc-700/50 shadow-none text-center"
          >
            无需兑换
          </button>
          <button
            v-else
            @click="handleBuyClick(item)"
            class="mt-4 w-full py-2.5 rounded-xl text-xs font-semibold border-0 shadow-sm transition-all text-center bg-blue-600 hover:bg-blue-700 active:scale-[0.99] text-white cursor-pointer"
          >
            {{ canRedeemCard(item) ? '立即兑换' : '立即购买' }}
          </button>
        </div>
      </div>
    </div>

    <!-- ======================================= -->
    <!-- TAB 2: Recharge & CDK Exchange -->
    <!-- ======================================= -->
    <div v-else class="flex flex-col gap-6 pb-12 max-w-4xl">
      <!-- 1. 在线快捷扫码充值 -->
      <div
        class="bg-white dark:bg-zinc-900 rounded-2xl border border-zinc-200/80 dark:border-zinc-800 p-6 shadow-sm flex flex-col gap-5"
      >
        <div class="flex items-center gap-3">
          <div
            class="w-10 h-10 rounded-xl bg-emerald-50 dark:bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0"
          >
            <CreditCardIcon class="w-5 h-5 stroke-[1.8]" />
          </div>
          <div>
            <h3 class="text-sm font-bold text-zinc-900 dark:text-white m-0">在线快捷充值</h3>
            <p class="text-xs text-zinc-400 m-0 mt-0.5">
              选择金额与支付渠道，付款后自动完成积分充值 (1元 = 100积分)
            </p>
          </div>
        </div>

        <!-- Amount selector pills & custom input -->
        <div class="flex flex-col gap-2">
          <label class="text-xs font-semibold text-zinc-700 dark:text-zinc-300">充值金额 (元)</label>
          <div class="grid grid-cols-2 sm:grid-cols-6 gap-2.5">
            <button
              v-for="amt in presetAmounts"
              :key="amt"
              type="button"
              @click="
                selectedAmount = amt;
                customAmount = null;
              "
              :class="[
                'py-2.5 rounded-xl border text-sm font-bold transition-all cursor-pointer',
                selectedAmount === amt && (customAmount === null || customAmount <= 0)
                  ? 'bg-blue-50 border-blue-600 text-blue-600 dark:bg-blue-950/40 dark:border-blue-400 dark:text-blue-300 ring-2 ring-blue-500/20'
                  : 'bg-white dark:bg-zinc-800/40 border-zinc-200 dark:border-zinc-700 text-zinc-700 dark:text-zinc-300 hover:border-zinc-300 dark:hover:border-zinc-600'
              ]"
            >
              ¥{{ amt }}
            </button>
            <input
              v-model.number="customAmount"
              type="number"
              min="1"
              step="1"
              placeholder="自定义整数"
              class="px-3 py-2 text-xs font-semibold text-center rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-800/60 text-zinc-900 dark:text-white placeholder-zinc-400 focus:outline-hidden focus:ring-2 focus:ring-blue-500/40"
            />
          </div>
        </div>

        <!-- Payment Method Picker (Alipay / WeChat / Douyin) -->
        <PaymentMethodPicker v-model="payMethod" :disabled="rechargePaying" label="支付渠道" />

        <p
          v-if="isMobile && payMethod === 'wxpay'"
          class="text-[11px] text-amber-600 dark:text-amber-400 m-0 leading-relaxed"
        >
          提示：移动端暂无法直接拉起微信支付，请前往 PC 端客户端或 MSL 用户中心充值，或改用支付宝 / 抖音支付。
        </p>

        <button
          @click="handlePay"
          :disabled="rechargePaying"
          class="w-full py-3 rounded-xl bg-[#0066ff] hover:bg-[#0055ee] active:scale-[0.99] text-white text-sm font-semibold cursor-pointer border-0 shadow-sm transition-all text-center disabled:opacity-50 mt-1"
        >
          {{ rechargePaying ? '正在发起订单...' : `立即充值 ¥${rechargeTabAmount}` }}
        </button>
      </div>

      <!-- 2. 卡密 / 兑换码快速兑换 -->
      <div
        class="bg-white dark:bg-zinc-900 rounded-2xl border border-zinc-200/80 dark:border-zinc-800 p-6 shadow-sm flex flex-col gap-4"
      >
        <div class="flex items-center gap-3">
          <div
            class="w-10 h-10 rounded-xl bg-blue-50 dark:bg-blue-500/10 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0"
          >
            <TicketIcon class="w-5 h-5 stroke-[1.8]" />
          </div>
          <div>
            <h3 class="text-sm font-bold text-zinc-900 dark:text-white m-0">卡密 / 兑换码激活</h3>
            <p class="text-xs text-zinc-400 m-0 mt-0.5">输入群内活动或第三方购买的 16 位卡密兑换码</p>
          </div>
        </div>

        <div class="flex flex-col sm:flex-row gap-3">
          <input
            v-model="exchangeCode"
            type="text"
            placeholder="请输入 16 位卡密兑换码..."
            class="flex-1 px-3.5 py-2.5 text-xs rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-zinc-900 dark:text-white placeholder-zinc-400 focus:outline-hidden focus:ring-2 focus:ring-blue-500/40"
          />
          <button
            @click="handleExchange"
            :disabled="exchanging"
            class="px-6 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 active:scale-[0.99] text-white text-xs font-semibold cursor-pointer border-0 shadow-sm transition-all text-center disabled:opacity-50 shrink-0"
          >
            {{ exchanging ? '正在核销...' : '立即兑换卡密' }}
          </button>
        </div>
      </div>
    </div>

    <!-- Buy & Auto-Quote Confirm Modal -->
    <BaseModal
      v-model="buyDialogVisible"
      title="确认购买与兑换"
      maxWidth="max-w-md"
      :showClose="!paying"
      :closeOnClickOverlay="!paying"
    >
      <form
        v-if="selectedGood"
        class="p-6 flex flex-col gap-4 text-zinc-800 dark:text-zinc-200 text-xs"
        @submit.prevent="confirmPurchase"
      >
        <div
          class="p-3.5 rounded-xl bg-zinc-50 dark:bg-zinc-800/50 border border-zinc-200/60 dark:border-zinc-700/60 flex flex-col gap-1"
        >
          <span class="font-bold text-sm text-zinc-900 dark:text-white break-words">
            {{ quote?.name ?? selectedGood.name }}
          </span>
          <span class="text-zinc-500 dark:text-zinc-400">
            {{ quote ? quote.totalScore / quote.count : selectedGood.price }} 积分 / 份
          </span>
        </div>

        <!-- Specification Options -->
        <div v-if="currentOptions.length" class="flex flex-col gap-2">
          <label class="font-semibold text-zinc-700 dark:text-zinc-300">选择规格</label>
          <div class="grid grid-cols-2 gap-2">
            <button
              v-for="opt in currentOptions"
              :key="opt.value"
              type="button"
              :disabled="paying"
              @click="selectedCount = opt.value"
              :class="[
                'p-3 rounded-xl border-2 text-left flex flex-col gap-0.5 transition-all cursor-pointer disabled:opacity-60',
                selectedCount === opt.value
                  ? 'border-blue-500 bg-blue-50/70 dark:bg-blue-500/15'
                  : 'border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-800/40 hover:border-zinc-300 dark:hover:border-zinc-600'
              ]"
            >
              <span class="text-xs font-bold text-zinc-900 dark:text-zinc-100">{{ opt.label }}</span>
              <span class="text-[11px] text-zinc-500 dark:text-zinc-400">{{ opt.displayInfo }}</span>
            </button>
          </div>
        </div>

        <!-- Quote Calculation State -->
        <div v-if="quoteLoading" class="py-3 text-center text-zinc-400" role="status">
          正在计算实时报价与折算差价...
        </div>
        <div v-else-if="quoteError" class="flex items-center justify-between gap-2 p-3 rounded-xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-800/40" role="alert">
          <span class="text-rose-600 dark:text-rose-400">{{ quoteError }}</span>
          <button
            type="button"
            @click="loadQuote"
            class="px-3 py-1 rounded-lg bg-white dark:bg-zinc-800 border border-rose-200 dark:border-rose-700 text-rose-600 dark:text-rose-300 text-xs font-semibold cursor-pointer shrink-0"
          >
            重试
          </button>
        </div>

        <template v-else-if="quote">
          <dl class="m-0 grid grid-cols-[1fr_auto] gap-x-4 gap-y-2 p-3.5 rounded-xl bg-zinc-50/70 dark:bg-zinc-800/30 border border-zinc-200/50 dark:border-zinc-800">
            <dt class="text-zinc-500 dark:text-zinc-400">所需积分</dt>
            <dd class="m-0 text-right font-bold font-mono text-blue-600 dark:text-blue-400">{{ quote.totalScore }}</dd>

            <dt class="text-zinc-500 dark:text-zinc-400">账户余额</dt>
            <dd class="m-0 text-right font-bold font-mono text-emerald-600 dark:text-emerald-400">{{ accountScore }}</dd>

            <template v-if="quote.refundScore > 0">
              <dt class="text-zinc-500 dark:text-zinc-400">会员升级折算退回</dt>
              <dd class="m-0 text-right font-bold font-mono text-amber-600 dark:text-amber-400">+{{ quote.refundScore }}</dd>
            </template>

            <template v-if="quote.missingScore > 0 && !quote.blockedReason">
              <dt class="text-zinc-500 dark:text-zinc-400">缺少积分</dt>
              <dd class="m-0 text-right font-bold font-mono text-rose-600 dark:text-rose-400">{{ quote.missingScore }}</dd>

              <dt class="font-semibold text-zinc-700 dark:text-zinc-200 pt-1 border-t border-zinc-200/70 dark:border-zinc-700/70">需补差实付</dt>
              <dd class="m-0 text-right font-black text-sm font-mono text-blue-600 dark:text-blue-400 pt-1 border-t border-zinc-200/70 dark:border-zinc-700/70">
                ¥{{ rechargeYuan }}
              </dd>
            </template>
          </dl>

          <!-- Blocked Reason Warning -->
          <div
            v-if="quote.blockedReason"
            class="p-3.5 rounded-xl border border-amber-200 dark:border-amber-500/30 bg-amber-50/70 dark:bg-amber-500/10 flex flex-col gap-1.5"
            role="alert"
          >
            <div class="flex items-center gap-1.5 font-bold text-amber-700 dark:text-amber-400">
              <ExclamationTriangleIcon class="w-4 h-4 shrink-0" />
              <span>暂无法兑换</span>
            </div>
            <p class="m-0 text-amber-800/90 dark:text-amber-200/80 leading-relaxed break-words">
              {{ quote.blockedReason }}
            </p>
          </div>

          <!-- Extra points hint & Payment Method Picker -->
          <template v-else-if="rechargeYuan > 0">
            <p v-if="extraPoints > 0" class="m-0 text-[11px] text-zinc-500 dark:text-zinc-400 leading-relaxed">
              充值金额按整元向上取整，超出本次兑换所需的 {{ extraPoints }} 积分将保留在您的账户余额中。
            </p>
            <PaymentMethodPicker v-model="payMethod" :disabled="paying" />
            <p
              v-if="isMobile && payMethod === 'wxpay'"
              class="text-[11px] text-amber-600 dark:text-amber-400 m-0 leading-relaxed"
            >
              提示：移动端暂无法直接拉起微信支付，请改用支付宝 / 抖音支付，或前往 PC 端操作。
            </p>
          </template>
        </template>

        <div class="flex items-center justify-end gap-2.5 pt-2">
          <button
            type="button"
            :disabled="paying"
            @click="buyDialogVisible = false"
            class="px-4 py-2 rounded-xl text-xs font-medium border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-700/60 cursor-pointer transition-colors disabled:opacity-50"
          >
            取消
          </button>
          <button
            type="submit"
            :disabled="paying || quoteLoading || !quote || !!quote.blockedReason"
            class="px-5 py-2 rounded-xl text-xs font-semibold bg-[#0066ff] hover:bg-[#0055ee] active:scale-[0.99] text-white border-0 shadow-sm cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed transition-all"
          >
            {{
              paying
                ? '处理中...'
                : rechargeYuan > 0 && quote && !quote.blockedReason
                ? `支付 ¥${rechargeYuan} 并兑换`
                : '确认兑换'
            }}
          </button>
        </div>
      </form>
    </BaseModal>

    <!-- Checkout Modal (Direct Purchase Top-Up) -->
    <RechargeCheckoutModal
      v-if="checkout"
      :key="`purchase-${checkout.order.id}`"
      :order="checkout.order"
      purchase
      @credited="onCheckoutCredited"
      @cancel="cancelPurchase(checkout)"
    />

    <!-- Checkout Modal (Standalone Recharge Tab) -->
    <RechargeCheckoutModal
      v-if="standaloneOrder"
      :key="`recharge-${standaloneOrder.id}`"
      :order="standaloneOrder"
      @credited="onStandaloneCredited"
      @cancel="standaloneOrder = undefined"
    />

    <!-- Settlement Modal -->
    <BaseModal
      v-model="settlementVisible"
      title="兑换结算结果"
      maxWidth="max-w-sm"
      :showClose="!settling && settlementResult?.status !== 'pending'"
      :closeOnClickOverlay="false"
    >
      <div v-if="settlement" class="p-6 flex flex-col gap-3 text-xs text-zinc-700 dark:text-zinc-300">
        <p class="text-sm font-bold text-zinc-900 dark:text-white m-0">{{ settlement.product.name }}</p>
        <p role="status" class="m-0 leading-relaxed">
          {{ settling ? '积分已到账，正在自动完成兑换...' : settlementResult?.message }}
        </p>
        <p v-if="settlementResult?.status === 'failed'" class="m-0 text-zinc-500 dark:text-zinc-400">
          本次充值积分已到账，可在服务项目中重新发起兑换。
        </p>
        <div v-if="!settling" class="flex items-center justify-end gap-2.5 pt-2">
          <template v-if="settlementResult?.status === 'pending'">
            <button
              type="button"
              @click="cancelPurchase(settlement)"
              class="px-4 py-2 rounded-xl text-xs font-medium border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-700/60 cursor-pointer"
            >
              取消兑换
            </button>
            <button
              type="button"
              @click="settlePurchase"
              class="px-5 py-2 rounded-xl text-xs font-semibold bg-[#0066ff] hover:bg-[#0055ee] text-white border-0 shadow-sm cursor-pointer"
            >
              继续兑换
            </button>
          </template>
          <button
            v-else
            type="button"
            @click="settlementVisible = false"
            class="px-5 py-2 rounded-xl text-xs font-semibold bg-[#0066ff] hover:bg-[#0055ee] text-white border-0 shadow-sm cursor-pointer"
          >
            返回商城
          </button>
        </div>
      </div>
    </BaseModal>
  </div>
</template>
