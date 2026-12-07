<script setup lang="ts">
import { computed } from 'vue';
import { toast } from '../utils/toast';

const props = defineProps<{
  domains?: string[];
  nodeDomain?: string | null;
  nodeIp?: string | null;
  autoTls?: boolean;
}>();

const record = computed(() => {
  const target = props.nodeDomain?.trim() || props.nodeIp?.trim();
  if (!target) return null;
  if (target.includes(':')) return { type: 'AAAA', target };
  if (/^\d+(\.\d+){3}$/.test(target)) return { type: 'A', target };
  return { type: 'CNAME', target };
});

async function copyTarget() {
  if (!record.value) return;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(record.value.target);
    } else {
      const textarea = document.createElement('textarea');
      textarea.value = record.value.target;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
    }
    toast.success('记录值已复制');
  } catch {
    toast.error('复制失败，请手动复制记录值');
  }
}
</script>

<template>
  <div
    class="rounded-xl border border-zinc-200/80 dark:border-zinc-700/70 bg-zinc-50 dark:bg-zinc-800/50 px-3 py-2.5 text-left text-[11px] leading-relaxed text-zinc-600 dark:text-zinc-300 flex flex-col gap-1"
  >
    <template v-if="record">
      <p class="m-0 font-medium text-zinc-700 dark:text-zinc-200">请为每个绑定域名添加以下解析记录：</p>
      <dl class="my-0.5 grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-0.5">
        <dt class="text-zinc-400 dark:text-zinc-500">记录名称</dt>
        <dd class="m-0 break-all">
          <ul v-if="domains?.length" class="m-0 list-none p-0 flex flex-col">
            <li v-for="name in domains" :key="name">{{ name }}</li>
          </ul>
          <span v-else>您要绑定的域名</span>
        </dd>
        <dt class="text-zinc-400 dark:text-zinc-500">记录类型</dt>
        <dd class="m-0 font-mono font-semibold text-zinc-800 dark:text-zinc-100">{{ record.type }}</dd>
        <dt class="text-zinc-400 dark:text-zinc-500">记录值</dt>
        <dd class="m-0 flex flex-wrap items-baseline gap-x-2">
          <code class="min-w-0 break-all font-mono text-zinc-800 dark:text-zinc-100">{{ record.target }}</code>
          <button
            type="button"
            class="shrink-0 cursor-pointer border-0 bg-transparent p-0 text-[11px] text-blue-600 hover:underline dark:text-blue-400 font-medium"
            @click="copyTarget"
          >
            复制记录值
          </button>
        </dd>
      </dl>
    </template>
    <p v-else class="m-0 text-amber-600 dark:text-amber-400">当前无法获取节点的解析地址，请检查节点是否可用。</p>
    <p v-if="autoTls" class="m-0 text-emerald-600 dark:text-emerald-400">
      请使用「仅 DNS」模式，让公网 443 端口直达节点。解析生效后启动隧道，frpc 会按本地服务协议处理证书。
    </p>
  </div>
</template>
