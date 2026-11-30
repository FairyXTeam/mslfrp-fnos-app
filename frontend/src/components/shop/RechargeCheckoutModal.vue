<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import QRCode from 'qrcode';
import BaseModal from '../common/BaseModal.vue';
import { confirmModal } from '../../utils/confirm';
import {
  checkRecharge,
  isMobilePaymentDevice,
  paymentMethods,
  pointsPerYuan,
  requestErrorMessage,
  type RechargeOrder
} from '../../utils/shopPayment';

const props = defineProps<{
  order: RechargeOrder;
  purchase?: boolean;
}>();

const emit = defineEmits<{
  (e: 'credited'): void;
  (e: 'cancel'): void;
}>();

const qrCode = ref('');
const qrError = ref(false);
const checking = ref(false);
const paymentSeen = ref(false);
const credited = ref(false);
const checkMessage = ref('');
const pollInterval = 3000;

let active = false;
let confirmingClose = false;
let pollTimer: ReturnType<typeof setTimeout> | undefined;

const isMobile = isMobilePaymentDevice();
const method = computed(() => paymentMethods[props.order.method]);
const jumpWeChat = computed(
  () => isMobile && props.order.payUrl.includes('weixin://dl/business/?t=')
);
const jumpDouyin = computed(() => isMobile && props.order.method === 'douyinpay');
const jumpAlipay = computed(() => isMobile && props.order.method === 'alipay' && !!props.order.payUrl);
const showsQr = computed(() => !jumpWeChat.value && !jumpDouyin.value);

async function checkStatus(manual = false) {
  if (!active || confirmingClose || checking.value || credited.value) return;
  clearTimeout(pollTimer);
  checking.value = true;
  if (manual) checkMessage.value = '';

  try {
    const status = await checkRecharge(props.order);
    if (!active || confirmingClose) return;

    if (status === 'credited') {
      credited.value = true;
      emit('credited');
    } else if (status === 'crediting') {
      paymentSeen.value = true;
      checkMessage.value = '';
    } else if (manual) {
      checkMessage.value = '订单暂未支付，请完成支付后再查询。';
    }
  } catch (error) {
    if (active && manual) {
      checkMessage.value = requestErrorMessage(error, '暂时无法查询订单，请稍后重试。');
    }
  } finally {
    checking.value = false;
    if (active && !confirmingClose && !credited.value && !document.hidden) {
      pollTimer = setTimeout(() => void checkStatus(), pollInterval);
    }
  }
}

function onReturn() {
  if (!document.hidden) void checkStatus();
}

function redirectMobilePay() {
  if (props.order.payUrl) {
    window.location.href = props.order.payUrl;
  }
}

async function handleClose() {
  if (confirmingClose) return;
  if (!props.purchase) {
    active = false;
    clearTimeout(pollTimer);
    emit('cancel');
    return;
  }

  confirmingClose = true;
  clearTimeout(pollTimer);
  const confirmed = await confirmModal({
    title: '关闭收银台',
    message: '确定取消本次兑换吗？如果订单已支付，充值积分仍将计入账户余额。',
    confirmText: '取消兑换',
    cancelText: '继续等待',
    type: 'warning'
  });

  if (confirmed) {
    active = false;
    emit('cancel');
  } else {
    confirmingClose = false;
    void checkStatus();
  }
}

onMounted(() => {
  active = true;
  if (showsQr.value && props.order.payUrl) {
    void QRCode.toDataURL(props.order.payUrl, { width: 220, margin: 1 })
      .then((url) => {
        qrCode.value = url;
      })
      .catch(() => {
        qrError.value = true;
      });
  }
  document.addEventListener('visibilitychange', onReturn);
  window.addEventListener('pageshow', onReturn);
  void checkStatus();
});

onUnmounted(() => {
  active = false;
  clearTimeout(pollTimer);
  document.removeEventListener('visibilitychange', onReturn);
  window.removeEventListener('pageshow', onReturn);
});
</script>

<template>
  <BaseModal
    :modelValue="true"
    :title="purchase ? '补差支付' : isMobile ? '收银台 (移动端支付)' : '收银台 (扫码支付)'"
    maxWidth="max-w-sm"
    :closeOnClickOverlay="false"
    :beforeClose="handleClose"
  >
    <div class="p-6 flex flex-col items-center gap-4 text-center">
      <!-- Target Amount -->
      <div class="flex flex-col items-center gap-1">
        <span class="text-xs text-zinc-400">充值金额</span>
        <div class="text-2xl font-bold font-mono text-zinc-900 dark:text-white">
          ¥ {{ order.amount }}
        </div>
        <span
          class="text-[11px] font-semibold text-blue-600 dark:text-blue-400 bg-blue-50 dark:bg-blue-950/40 px-2.5 py-0.5 rounded-full mt-0.5"
        >
          获得 {{ order.amount * pointsPerYuan }} 积分
        </span>
      </div>

      <!-- QR Code Display -->
      <div
        v-if="showsQr && !paymentSeen && !credited"
        class="p-3 bg-white rounded-2xl border border-zinc-200 shadow-sm"
      >
        <img v-if="qrCode" :src="qrCode" :alt="`${method.label}二维码`" class="w-44 h-44 block" />
        <div
          v-else-if="qrError"
          class="w-44 h-44 flex items-center justify-center text-xs text-rose-500"
        >
          暂时无法生成支付二维码
        </div>
        <div v-else class="w-44 h-44 flex items-center justify-center text-xs text-zinc-400">
          二维码生成中...
        </div>
      </div>

      <!-- Method Hint -->
      <div
        v-if="!(paymentSeen || credited)"
        class="flex items-center gap-1.5 text-xs font-medium text-zinc-700 dark:text-zinc-300"
      >
        <span
          class="w-2 h-2 rounded-full shrink-0"
          :style="{ backgroundColor: method.color }"
        ></span>
        <span>请使用 {{ method.app }} {{ showsQr ? 'App 扫一扫完成支付' : '完成支付' }}</span>
      </div>

      <p v-if="purchase" class="m-0 text-xs text-zinc-500 dark:text-zinc-400">
        积分到账后将自动完成商品兑换。
      </p>

      <!-- Live Status Message -->
      <div
        v-if="checkMessage || (paymentSeen && !credited)"
        role="status"
        class="text-xs font-medium text-amber-600 dark:text-amber-400 bg-amber-50 dark:bg-amber-950/30 px-3 py-1.5 rounded-lg"
      >
        {{ checkMessage || '已检测到付款，正在确认积分到账...' }}
      </div>

      <!-- Action Buttons -->
      <div v-if="!credited" class="w-full flex flex-col gap-2">
        <button
          v-if="jumpAlipay && !paymentSeen"
          type="button"
          @click="redirectMobilePay"
          class="w-full py-2.5 px-4 rounded-xl bg-[#1677FF] hover:bg-[#1260cc] active:scale-[0.99] text-white text-xs font-bold border-0 shadow-md cursor-pointer transition-all flex items-center justify-center gap-2"
        >
          <span>一键拉起支付宝 App 支付</span>
        </button>

        <a
          v-if="jumpWeChat && !paymentSeen"
          :href="order.payUrl"
          class="w-full box-border py-2.5 px-4 rounded-xl bg-[#00C250] hover:bg-[#00A644] active:scale-[0.99] text-white text-xs font-bold shadow-md transition-all flex items-center justify-center gap-2 no-underline"
        >
          <span>一键拉起微信支付</span>
        </a>

        <a
          v-if="jumpDouyin && !paymentSeen"
          :href="order.payUrl"
          target="_blank"
          rel="noopener noreferrer"
          class="w-full box-border py-2.5 px-4 rounded-xl bg-[#FE2C55] hover:bg-[#E02448] active:scale-[0.99] text-white text-xs font-bold shadow-md transition-all flex items-center justify-center gap-2 no-underline"
        >
          <span>前往抖音支付</span>
        </a>

        <button
          type="button"
          :disabled="checking"
          @click="checkStatus(true)"
          class="w-full py-2.5 rounded-xl border border-blue-600/30 text-blue-600 dark:text-blue-400 bg-blue-50/60 hover:bg-blue-100 dark:bg-blue-950/30 dark:hover:bg-blue-900/40 text-xs font-semibold cursor-pointer transition-colors disabled:opacity-60"
        >
          {{ checking ? '正在查询状态...' : '我已付款，查收积分' }}
        </button>
      </div>

      <span class="text-[10px] text-zinc-400 font-mono break-all">
        订单号: {{ order.id }}
      </span>
    </div>
  </BaseModal>
</template>
