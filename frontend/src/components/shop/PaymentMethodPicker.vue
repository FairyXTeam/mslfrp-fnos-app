<script setup lang="ts">
import { paymentMethods, type PaymentMethod } from '../../utils/shopPayment';

const method = defineModel<PaymentMethod>({ required: true });
withDefaults(
  defineProps<{
    disabled?: boolean;
    label?: string;
  }>(),
  {
    disabled: false,
    label: '选择支付方式'
  }
);
</script>

<template>
  <div class="flex flex-col gap-2">
    <label class="text-xs font-semibold text-zinc-700 dark:text-zinc-300">{{ label }}</label>
    <div class="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
      <button
        v-for="(option, key) in paymentMethods"
        :key="key"
        type="button"
        :disabled="disabled"
        @click="method = key"
        :style="
          method === key
            ? { borderColor: option.color, backgroundColor: `${option.color}14` }
            : undefined
        "
        :class="[
          'relative py-2.5 px-3 rounded-xl border-2 text-xs font-bold transition-all cursor-pointer flex items-center justify-center gap-2 disabled:opacity-60 disabled:cursor-not-allowed',
          method === key
            ? 'text-zinc-900 dark:text-white shadow-xs'
            : 'border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-800/40 text-zinc-700 dark:text-zinc-300 hover:border-zinc-300 dark:hover:border-zinc-600'
        ]"
      >
        <span
          class="w-2.5 h-2.5 rounded-full shrink-0"
          :style="{ backgroundColor: option.color }"
        ></span>
        <span>{{ option.label }}</span>
      </button>
    </div>
  </div>
</template>
