<script setup lang="ts">
import { ref, reactive, computed, watch } from 'vue';
import { toast } from '../utils/toast';
import { post } from '../api/client';
import { useTunnelsStore, FrpNode, FrpTunnel } from '../stores/tunnels';
import { useAppStore } from '../stores/app';
import BaseModal from './common/BaseModal.vue';
import BaseSelect, { SelectOption } from './common/BaseSelect.vue';
import TunnelDnsHint from './TunnelDnsHint.vue';
import {
  SparklesIcon,
  MagnifyingGlassIcon,
  XMarkIcon,
  CheckIcon
} from '@heroicons/vue/24/outline';

const props = defineProps<{
  visible: boolean;
  editTunnel?: FrpTunnel | null;
}>();

const emit = defineEmits<{
  (e: 'update:visible', value: boolean): void;
  (e: 'success'): void;
}>();

const tunnelsStore = useTunnelsStore();
const appStore = useAppStore();
const submitting = ref(false);
const nodeSearch = ref('');
const tierFilter = ref<'all' | 'free' | 'advanced' | 'super'>('all');

type NodeTierKey = 'free' | 'advanced' | 'super';

const NODE_TIERS: ReadonlyArray<{
  key: NodeTierKey;
  label: string;
  shortLabel: string;
  dotClass: string;
  titleClass: string;
  badgeClass: string;
  activeCardClass: string;
}> = [
  {
    key: 'free',
    label: '免费节点',
    shortLabel: '免费',
    dotClass: 'bg-blue-500',
    titleClass: 'text-blue-600 dark:text-blue-400',
    badgeClass:
      'bg-blue-50 text-blue-600 border-blue-200/70 dark:bg-blue-500/15 dark:text-blue-300 dark:border-blue-500/30',
    activeCardClass:
      'bg-blue-50/80 border-blue-500 text-blue-950 dark:bg-blue-950/35 dark:border-blue-400 dark:text-blue-100 ring-2 ring-blue-500/15'
  },
  {
    key: 'advanced',
    label: '高级节点',
    shortLabel: '高级',
    dotClass: 'bg-purple-500',
    titleClass: 'text-purple-600 dark:text-purple-400',
    badgeClass:
      'bg-purple-50 text-purple-600 border-purple-200/70 dark:bg-purple-500/15 dark:text-purple-300 dark:border-purple-500/30',
    activeCardClass:
      'bg-purple-50/80 border-purple-500 text-purple-950 dark:bg-purple-950/35 dark:border-purple-400 dark:text-purple-100 ring-2 ring-purple-500/15'
  },
  {
    key: 'super',
    label: '超级节点',
    shortLabel: '超级',
    dotClass: 'bg-amber-500',
    titleClass: 'text-amber-600 dark:text-amber-400',
    badgeClass:
      'bg-amber-50 text-amber-700 border-amber-200/70 dark:bg-amber-500/15 dark:text-amber-300 dark:border-amber-500/30',
    activeCardClass:
      'bg-amber-50/80 border-amber-500 text-amber-950 dark:bg-amber-950/35 dark:border-amber-400 dark:text-amber-100 ring-2 ring-amber-500/15'
  }
];

function getNodeTier(node: FrpNode) {
  const level = Number(node.allow_user_group) || 0;
  if (level === 0) return NODE_TIERS[0];
  if (level === 1) return NODE_TIERS[1];
  return NODE_TIERS[2];
}

const form = reactive({
  id: 0,
  nodeId: null as number | null,
  name: '',
  type: 'tcp',
  protocol: 'tcp',
  local_ip: '127.0.0.1',
  local_port: 25565,
  remote_port: '' as number | string,
  bindDomains: [] as string[],
  domainDraft: '',
  autoTls: false,
  remarks: '无',
  extra_config: ''
});

const maxDomains = 32;
const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const domainError = ref('');

const isWebTunnel = computed(() => form.type === 'http' || form.type === 'https');
const autoTlsEnabled = computed(() => form.type === 'https' && form.autoTls);
const draftDomain = computed(() => form.domainDraft.trim().toLowerCase().replace(/\.$/, ''));
const domainsForDns = computed(() => {
  const draft = draftDomain.value;
  return isDomain(draft) && !form.bindDomains.includes(draft)
    ? [...form.bindDomains, draft]
    : form.bindDomains;
});

function isDomain(domain: string) {
  const host = domain.replace(/^\*\./, '');
  const labels = host.split('.');
  return (
    domain.length <= 253 &&
    labels.length > 1 &&
    !/^\d+(\.\d+){3}$/.test(host) &&
    labels.every((label) => dnsLabel.test(label))
  );
}

function addDomain(): boolean {
  const domain = draftDomain.value;
  if (!domain) return true;
  if (!isDomain(domain)) {
    domainError.value = '请输入完整域名，例如 site.example.com';
    return false;
  }
  if (form.bindDomains.includes(domain)) {
    domainError.value = '该域名已添加';
    return false;
  }
  if (form.bindDomains.length >= maxDomains) {
    domainError.value = `最多绑定 ${maxDomains} 个域名`;
    return false;
  }
  form.bindDomains.push(domain);
  form.domainDraft = '';
  domainError.value = '';
  return true;
}

function onDomainEnter(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  addDomain();
}

function removeDomain(domain: string) {
  form.bindDomains = form.bindDomains.filter((item) => item !== domain);
  domainError.value = '';
}

const searchedNodes = computed<FrpNode[]>(() => {
  const kw = nodeSearch.value.trim().toLowerCase();
  if (!kw) return tunnelsStore.nodes;
  return tunnelsStore.nodes.filter(
    (node) =>
      node.name.toLowerCase().includes(kw) ||
      (node.remarks && node.remarks.toLowerCase().includes(kw)) ||
      String(node.id).includes(kw)
  );
});

const tierCounts = computed(() => {
  const counts: Record<'all' | NodeTierKey, number> = {
    all: searchedNodes.value.length,
    free: 0,
    advanced: 0,
    super: 0
  };
  for (const node of searchedNodes.value) {
    counts[getNodeTier(node).key]++;
  }
  return counts;
});

const groupedNodes = computed(() => {
  return NODE_TIERS.filter((tier) => tierFilter.value === 'all' || tierFilter.value === tier.key)
    .map((tier) => ({
      ...tier,
      nodes: searchedNodes.value.filter((node) => getNodeTier(node).key === tier.key)
    }))
    .filter((group) => group.nodes.length > 0);
});

const selectedNode = computed<FrpNode | undefined>(() => {
  return tunnelsStore.nodes.find((n) => n.id === form.nodeId);
});

const selectedNodeTier = computed(() => {
  return selectedNode.value ? getNodeTier(selectedNode.value) : null;
});

// Dynamic type options filtered by node capability
const typeOptions = computed<SelectOption[]>(() => {
  const opts: SelectOption[] = [{ label: 'TCP 隧道 (游戏联机/SSH/RDP)', value: 'tcp' }];
  if (selectedNode.value?.udp_support === 1) {
    opts.push({ label: 'UDP 隧道 (语音/游戏DNS)', value: 'udp' });
  }
  if (selectedNode.value?.http_support === 1) {
    opts.push({ label: 'HTTP 网页服务 (80端口)', value: 'http' });
    opts.push({ label: 'HTTPS 安全网页 (443端口)', value: 'https' });
  }
  return opts;
});

// Dynamic protocol options filtered by node capability
const protocolOptions = computed<SelectOption[]>(() => {
  const kcpSupported = selectedNode.value?.kcp_support === 1;
  const wssSupported = selectedNode.value?.wss_support === 1;

  return [
    {
      label: 'TCP (标准传输协议)',
      value: 'tcp',
      description: '通用稳定，默认传输方式'
    },
    {
      label: 'KCP 加速 (UDP抗丢包)',
      value: 'kcp',
      disabled: !kcpSupported,
      description: kcpSupported ? '高抗丢包加速，降低恶劣网络延迟' : '当前节点不支持 KCP'
    },
    {
      label: 'WSS 加速 (WebSocket)',
      value: 'wss',
      disabled: !wssSupported,
      description: wssSupported ? '基于 WebSocket 传输协议加速' : '当前节点不支持 WSS'
    }
  ];
});

function generateRandomName() {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let result = 'tun_';
  for (let i = 0; i < 6; i++) {
    result += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  form.name = result;
}

function generateRandomPort() {
  if (!selectedNode.value) return;
  const min = selectedNode.value.min_open_port || 10000;
  const max = selectedNode.value.max_open_port || 65535;
  form.remote_port = Math.floor(Math.random() * (max - min + 1)) + min;
}

watch(
  () => props.visible,
  async (val) => {
    if (val) {
      nodeSearch.value = '';
      tierFilter.value = 'all';
      domainError.value = '';

      if (tunnelsStore.nodes.length === 0) {
        await tunnelsStore.fetchNodes();
      }

      if (props.editTunnel) {
        form.id = props.editTunnel.id;
        form.nodeId = props.editTunnel.node_id;
        form.name = props.editTunnel.name;
        form.type = props.editTunnel.type.toLowerCase();
        form.protocol = props.editTunnel.protocol || 'tcp';
        form.local_ip = props.editTunnel.local_ip;
        form.local_port = props.editTunnel.local_port;
        form.remote_port = props.editTunnel.remote_port;
        form.bindDomains = props.editTunnel.bind_domains?.length
          ? [...props.editTunnel.bind_domains]
          : props.editTunnel.bind_domain
          ? String(props.editTunnel.bind_domain).split('|').filter(Boolean)
          : [];
        form.domainDraft = '';
        form.autoTls = !!props.editTunnel.auto_tls;
        form.remarks = props.editTunnel.remarks || '';
      } else {
        form.id = 0;
        form.name = '';
        form.type = 'tcp';
        form.protocol = 'tcp';
        form.local_ip = '127.0.0.1';
        form.local_port = 25565;
        form.remote_port = '';
        form.bindDomains = [];
        form.domainDraft = '';
        form.autoTls = false;
        form.remarks = '无';
        form.extra_config = '';
        generateRandomName();
        if (tunnelsStore.nodes.length > 0) {
          const preferred = tunnelsStore.nodes.find((n) => n.status === 1) || tunnelsStore.nodes[0];
          form.nodeId = preferred.id;
          generateRandomPort();
        }
      }
    }
  }
);

watch(
  () => form.nodeId,
  () => {
    if (!props.editTunnel) {
      generateRandomPort();
    }
    if (form.protocol === 'kcp' && selectedNode.value?.kcp_support !== 1) {
      form.protocol = 'tcp';
    }
    if (form.protocol === 'wss' && selectedNode.value?.wss_support !== 1) {
      form.protocol = 'tcp';
    }
    if (form.type === 'udp' && selectedNode.value?.udp_support !== 1) {
      form.type = 'tcp';
    }
    if ((form.type === 'http' || form.type === 'https') && selectedNode.value?.http_support !== 1) {
      form.type = 'tcp';
    }
  }
);

async function handleSubmit() {
  if (!form.nodeId) {
    toast.warning('请选择一个穿透节点');
    return;
  }
  if (!form.name || !/^[a-zA-Z0-9_]+$/.test(form.name)) {
    toast.warning('隧道名称只能包含英文字母、数字和下划线');
    return;
  }
  if (!form.local_ip || !form.local_port) {
    toast.warning('请正确填写本地目标 IP 与端口');
    return;
  }
  if (!isWebTunnel.value && !form.remote_port) {
    toast.warning('请填写远程端口');
    return;
  }
  if (isWebTunnel.value) {
    if (!addDomain()) return;
    if (!form.bindDomains.length) {
      domainError.value = '请至少绑定一个域名';
      toast.warning('请至少绑定一个域名');
      return;
    }
    if (autoTlsEnabled.value && form.bindDomains.some((domain) => domain.startsWith('*.'))) {
      domainError.value = 'AutoTLS 暂不支持通配符域名';
      toast.warning('AutoTLS 暂不支持通配符域名');
      return;
    }
  }
  if (
    autoTlsEnabled.value &&
    form.extra_config &&
    /^\s*(?:\[+\s*(?:proxies|["']proxies["'])\s*\.\s*)?(?:plugin|["']plugin["'])\s*[.=\]]/m.test(
      form.extra_config
    )
  ) {
    toast.warning('自动申请证书已配置客户端插件，请移除高级附加参数里的 plugin 配置');
    return;
  }

  if (selectedNode.value?.need_real_name === 1 && !appStore.isRealNamed) {
    toast.error('该节点要求实名认证后方可使用！');
    return;
  }

  submitting.value = true;
  try {
    const payload = {
      id: form.nodeId,
      name: form.name,
      local_ip: form.local_ip,
      local_port: Number(form.local_port),
      ...(isWebTunnel.value ? {} : { remote_port: Number(form.remote_port) }),
      type: form.type,
      protocol: form.protocol,
      use_kcp: form.protocol === 'kcp',
      ...(isWebTunnel.value && form.bindDomains.length > 1
        ? { bind_domains: [...form.bindDomains] }
        : { bind_domain: isWebTunnel.value ? form.bindDomains[0] : '' }),
      auto_tls: autoTlsEnabled.value,
      remarks: form.remarks || '无',
      extra_config: form.extra_config || null
    };

    const res = await post('/api/frp/addTunnel', payload);
    if (res && res.code === 200) {
      toast.success(
        autoTlsEnabled.value
          ? '隧道创建成功，请完成域名解析后启动隧道。'
          : '隧道创建成功！'
      );
      emit('update:visible', false);
      emit('success');
      await tunnelsStore.fetchTunnels();
    } else {
      toast.error(res?.msg || '创建失败');
    }
  } catch (err: any) {
    toast.error(err.message || '网络请求错误');
  } finally {
    submitting.value = false;
  }
}
</script>

<template>
  <BaseModal
    :model-value="visible"
    @update:model-value="emit('update:visible', $event)"
    :title="editTunnel ? '编辑隧道配置' : '新建穿透隧道'"
    maxWidth="max-w-4xl"
    :closeOnClickOverlay="false"
    bodyClass="p-0 overflow-y-auto md:overflow-hidden max-h-[calc(88vh-120px)] flex flex-col"
  >
    <div class="flex flex-col md:flex-row md:flex-1 md:min-h-0 md:divide-x md:divide-zinc-100 md:dark:divide-zinc-800/80">
      <!-- Left Column: Categorized Node Selector (Free / Advanced / Super) -->
      <div
        class="w-full md:w-[44%] shrink-0 md:shrink flex flex-col md:min-h-0 border-b md:border-b-0 border-zinc-100 dark:border-zinc-800/80 bg-zinc-50/40 dark:bg-zinc-900/40"
      >
        <!-- Search & Tier Tabs -->
        <div class="shrink-0 p-3.5 sm:p-4 border-b border-zinc-100 dark:border-zinc-800/80 flex flex-col gap-2.5">
          <div class="flex items-center justify-between">
            <label class="text-xs font-bold text-zinc-800 dark:text-zinc-200">选择穿透节点</label>
            <span class="text-[11px] text-zinc-400">共 {{ tunnelsStore.nodes.length }} 个节点</span>
          </div>

          <!-- Search Box -->
          <div class="relative">
            <MagnifyingGlassIcon
              class="w-3.5 h-3.5 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
            />
            <input
              v-model="nodeSearch"
              type="text"
              placeholder="搜索节点名称、备注或编号..."
              class="w-full bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 rounded-xl pl-8 pr-7 py-1.5 text-xs text-zinc-900 dark:text-zinc-100 placeholder:text-zinc-400 focus:outline-hidden focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 transition-all"
            />
            <button
              v-if="nodeSearch"
              type="button"
              @click="nodeSearch = ''"
              class="absolute right-2 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-200 bg-transparent border-0 cursor-pointer p-0.5 flex items-center"
            >
              <XMarkIcon class="w-3.5 h-3.5" />
            </button>
          </div>

          <!-- Tier Filter Pills -->
          <div class="grid grid-cols-4 gap-1 p-1 bg-zinc-100 dark:bg-zinc-800/80 rounded-xl">
            <button
              type="button"
              @click="tierFilter = 'all'"
              :class="[
                'py-1 px-1.5 rounded-lg text-[11px] font-semibold border-0 cursor-pointer transition-all truncate',
                tierFilter === 'all'
                  ? 'bg-white dark:bg-zinc-700 text-zinc-900 dark:text-white shadow-2xs'
                  : 'bg-transparent text-zinc-500 dark:text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-200'
              ]"
            >
              全部 ({{ tierCounts.all }})
            </button>
            <button
              v-for="tier in NODE_TIERS"
              :key="tier.key"
              type="button"
              @click="tierFilter = tier.key"
              :class="[
                'py-1 px-1.5 rounded-lg text-[11px] font-semibold border-0 cursor-pointer transition-all truncate flex items-center justify-center gap-1',
                tierFilter === tier.key
                  ? 'bg-white dark:bg-zinc-700 shadow-2xs ' + tier.titleClass
                  : 'bg-transparent text-zinc-500 dark:text-zinc-400 hover:text-zinc-800 dark:hover:text-zinc-200'
              ]"
            >
              <span>{{ tier.shortLabel }}</span>
              <span class="opacity-75 text-[10px]">({{ tierCounts[tier.key] }})</span>
            </button>
          </div>
        </div>

        <!-- Categorized Node List (Scrollable on both mobile and PC so it never overlaps) -->
        <div class="max-h-56 md:max-h-none md:flex-1 overflow-y-auto overscroll-contain p-3 flex flex-col gap-4">
          <div v-if="groupedNodes.length === 0" class="py-10 text-center text-xs text-zinc-400">
            没有匹配的穿透节点
          </div>

          <div v-for="group in groupedNodes" :key="group.key" class="flex flex-col gap-2">
            <!-- Group Header -->
            <div class="flex items-center justify-between px-1">
              <div class="flex items-center gap-1.5">
                <span :class="['w-2 h-2 rounded-full shrink-0', group.dotClass]"></span>
                <span :class="['text-xs font-bold', group.titleClass]">{{ group.label }}</span>
              </div>
              <span class="text-[10px] text-zinc-400 font-medium">{{ group.nodes.length }} 个</span>
            </div>

            <!-- Group Nodes -->
            <div class="flex flex-col gap-2">
              <div
                v-for="node in group.nodes"
                :key="node.id"
                @click="form.nodeId = node.id"
                :class="[
                  'p-2.5 rounded-xl border transition-all cursor-pointer flex flex-col gap-1.5',
                  form.nodeId === node.id
                    ? group.activeCardClass
                    : 'bg-white dark:bg-zinc-800/50 border-zinc-200/80 dark:border-zinc-700/70 hover:border-zinc-300 dark:hover:border-zinc-600'
                ]"
              >
                <div class="flex items-center justify-between gap-2">
                  <div class="flex items-center gap-1.5 min-w-0">
                    <CheckIcon
                      v-if="form.nodeId === node.id"
                      :class="['w-3.5 h-3.5 shrink-0 stroke-[2.5]', group.titleClass]"
                    />
                    <span class="font-bold text-xs truncate text-zinc-900 dark:text-zinc-100">{{ node.name }}</span>
                  </div>
                  <span
                    :class="[
                      'text-[10px] px-1.5 py-0.5 rounded-full font-semibold shrink-0 flex items-center gap-1',
                      node.status === 1
                        ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/70 dark:text-emerald-300'
                        : 'bg-zinc-200 text-zinc-600 dark:bg-zinc-700 dark:text-zinc-300'
                    ]"
                  >
                    <span
                      :class="[
                        'w-1.5 h-1.5 rounded-full',
                        node.status === 1 ? 'bg-emerald-500' : 'bg-zinc-400'
                      ]"
                    ></span>
                    {{ node.status === 1 ? '在线' : '离线' }}
                  </span>
                </div>

                <div class="flex flex-wrap items-center gap-1.5 text-[10px]">
                  <span class="px-1.5 py-0.5 rounded bg-zinc-100 dark:bg-zinc-700/60 text-zinc-600 dark:text-zinc-300 font-medium">
                    {{ node.bandwidth }}M
                  </span>
                  <span
                    :class="[
                      'px-1.5 py-0.5 rounded font-medium',
                      node.is_non_mainland === 1
                        ? 'bg-purple-50 text-purple-600 dark:bg-purple-500/15 dark:text-purple-300'
                        : 'bg-teal-50 text-teal-600 dark:bg-teal-500/15 dark:text-teal-300'
                    ]"
                  >
                    {{ node.is_non_mainland === 1 ? '非大陆' : '大陆' }}
                  </span>
                  <span
                    :class="[
                      'px-1.5 py-0.5 rounded font-medium',
                      node.need_real_name === 1
                        ? 'bg-amber-50 text-amber-600 dark:bg-amber-500/15 dark:text-amber-300'
                        : 'bg-emerald-50 text-emerald-600 dark:bg-emerald-500/15 dark:text-emerald-300'
                    ]"
                  >
                    {{ node.need_real_name === 1 ? '需实名' : '免实名' }}
                  </span>
                  <span
                    v-if="node.http_support === 1"
                    class="px-1.5 py-0.5 rounded bg-sky-50 text-sky-600 dark:bg-sky-500/15 dark:text-sky-300 font-medium"
                  >
                    可建站
                  </span>
                  <span
                    v-if="node.kcp_support === 1"
                    class="px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-600 dark:bg-indigo-500/15 dark:text-indigo-300 font-mono"
                  >
                    KCP
                  </span>
                  <span
                    v-if="node.wss_support === 1"
                    class="px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-600 dark:bg-emerald-500/15 dark:text-emerald-300 font-mono"
                  >
                    WSS
                  </span>
                </div>

                <p
                  v-if="node.remarks"
                  class="text-[10px] text-zinc-500 dark:text-zinc-400 truncate m-0"
                  :title="node.remarks"
                >
                  {{ node.remarks }}
                </p>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- Right Column: Selected Node Summary & Tunnel Parameters -->
      <div class="w-full md:w-[56%] flex flex-col md:min-h-0 md:overflow-y-auto p-4 sm:p-5 gap-4 bg-white dark:bg-zinc-900">
        <!-- Selected Node Detail Card -->
        <div
          v-if="selectedNode"
          class="p-3 rounded-xl bg-zinc-50 dark:bg-zinc-800/50 border border-zinc-200/70 dark:border-zinc-700/60 flex flex-col gap-2 text-xs shrink-0"
        >
          <div class="flex items-center justify-between gap-2 flex-wrap">
            <div class="flex items-center gap-2 min-w-0">
              <span class="font-bold text-zinc-900 dark:text-zinc-100 truncate">{{ selectedNode.name }}</span>
              <span
                v-if="selectedNodeTier"
                :class="['text-[10px] px-1.5 py-0.5 rounded border font-semibold shrink-0', selectedNodeTier.badgeClass]"
              >
                {{ selectedNodeTier.label }}
              </span>
            </div>
            <div class="flex items-center gap-2 text-[11px] text-zinc-500 dark:text-zinc-400 shrink-0">
              <span>端口: {{ selectedNode.min_open_port }}~{{ selectedNode.max_open_port }}</span>
              <span class="font-semibold text-blue-600 dark:text-blue-400">{{ selectedNode.bandwidth }}M</span>
            </div>
          </div>

          <div
            v-if="selectedNode.remarks"
            class="text-zinc-600 dark:text-zinc-300 text-[11px] leading-relaxed bg-white dark:bg-zinc-900/70 p-2.5 rounded-lg border border-zinc-200/50 dark:border-zinc-700/50 whitespace-pre-line max-h-20 overflow-y-auto"
          >
            <span class="font-semibold text-zinc-500 dark:text-zinc-400">节点说明：</span>{{ selectedNode.remarks }}
          </div>
        </div>
        <div
          v-else
          class="p-3 rounded-xl bg-amber-50/60 dark:bg-amber-950/20 border border-amber-200/60 dark:border-amber-800/40 text-xs text-amber-700 dark:text-amber-300"
        >
          请在左侧列表中选择一个穿透节点后配置隧道参数
        </div>

        <!-- Tunnel Parameter Form -->
        <div class="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
          <!-- Tunnel Name -->
          <div class="flex flex-col gap-1.5">
            <div class="flex items-center justify-between">
              <label class="text-xs font-medium text-zinc-700 dark:text-zinc-300">隧道名称</label>
              <button
                @click="generateRandomName"
                type="button"
                class="text-[11px] text-blue-600 dark:text-blue-400 hover:underline bg-transparent border-0 cursor-pointer flex items-center gap-1"
              >
                <SparklesIcon class="w-3.5 h-3.5" />
                <span>随机</span>
              </button>
            </div>
            <input
              v-model="form.name"
              type="text"
              placeholder="例如: mc_server"
              class="w-full bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 rounded-xl px-3 py-2 text-xs text-zinc-900 dark:text-zinc-100 placeholder:text-zinc-400 focus:outline-hidden focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 transition-all"
            />
          </div>

          <!-- Tunnel Type -->
          <div class="flex flex-col gap-1.5">
            <label class="text-xs font-medium text-zinc-700 dark:text-zinc-300">穿透类型</label>
            <BaseSelect v-model="form.type" :options="typeOptions" />
          </div>

          <!-- Local IP -->
          <div class="flex flex-col gap-1.5">
            <label class="text-xs font-medium text-zinc-700 dark:text-zinc-300">本地服务 IP</label>
            <input
              v-model="form.local_ip"
              type="text"
              placeholder="127.0.0.1"
              class="w-full bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 rounded-xl px-3 py-2 text-xs text-zinc-900 dark:text-zinc-100 placeholder:text-zinc-400 focus:outline-hidden focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 transition-all"
            />
          </div>

          <!-- Local Port -->
          <div class="flex flex-col gap-1.5">
            <label class="text-xs font-medium text-zinc-700 dark:text-zinc-300">本地服务端口</label>
            <input
              v-model.number="form.local_port"
              type="number"
              min="1"
              max="65535"
              placeholder="25565"
              class="w-full bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 rounded-xl px-3 py-2 text-xs text-zinc-900 dark:text-zinc-100 placeholder:text-zinc-400 focus:outline-hidden focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 transition-all"
            />
          </div>

          <!-- Remote Port (only for TCP/UDP) -->
          <div v-if="!isWebTunnel" class="flex flex-col gap-1.5">
            <div class="flex items-center justify-between">
              <label class="text-xs font-medium text-zinc-700 dark:text-zinc-300">远程映射端口</label>
              <button
                @click="generateRandomPort"
                type="button"
                class="text-[11px] text-blue-600 dark:text-blue-400 hover:underline bg-transparent border-0 cursor-pointer flex items-center gap-1"
              >
                <SparklesIcon class="w-3.5 h-3.5" />
                <span>随机端口</span>
              </button>
            </div>
            <input
              v-model="form.remote_port"
              type="text"
              placeholder="节点分配端口"
              class="w-full bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 rounded-xl px-3 py-2 text-xs text-zinc-900 dark:text-zinc-100 placeholder:text-zinc-400 focus:outline-hidden focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 transition-all"
            />
          </div>

          <!-- Acceleration Protocol -->
          <div :class="['flex flex-col gap-1.5', isWebTunnel ? 'sm:col-span-2' : '']">
            <label class="text-xs font-medium text-zinc-700 dark:text-zinc-300">传输加速协议</label>
            <BaseSelect v-model="form.protocol" :options="protocolOptions" />
          </div>

          <!-- HTTP/HTTPS Multi-Domain Binding & DNS Hint -->
          <div v-if="isWebTunnel" class="sm:col-span-2 flex flex-col gap-2">
            <label class="text-xs font-medium text-zinc-700 dark:text-zinc-300">绑定自定义域名</label>
            <div
              class="flex min-h-9 flex-wrap items-center gap-1.5 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 px-2.5 py-1.5 focus-within:border-blue-500 focus-within:ring-2 focus-within:ring-blue-500/20 transition-all"
            >
              <span
                v-for="domain in form.bindDomains"
                :key="domain"
                class="inline-flex max-w-full min-w-0 items-center gap-1 rounded-lg bg-blue-50 dark:bg-blue-950/60 px-2 py-0.5 text-[11px] font-medium text-blue-700 dark:text-blue-200"
              >
                <span class="break-all">{{ domain }}</span>
                <button
                  type="button"
                  :aria-label="`移除 ${domain}`"
                  @click="removeDomain(domain)"
                  class="inline-flex w-4 h-4 shrink-0 cursor-pointer items-center justify-center rounded border-0 bg-transparent text-blue-600 hover:bg-blue-100 dark:text-blue-300 dark:hover:bg-blue-900 p-0 text-xs"
                >
                  ×
                </button>
              </span>
              <input
                v-model="form.domainDraft"
                type="text"
                spellcheck="false"
                autocomplete="off"
                placeholder="例如: site.example.com"
                @input="domainError = ''"
                @keydown.enter="onDomainEnter"
                class="min-h-6 min-w-28 flex-1 border-0 bg-transparent px-1 text-xs text-zinc-900 dark:text-zinc-100 outline-none placeholder:text-zinc-400"
              />
              <button
                type="button"
                :disabled="!draftDomain"
                @click="addDomain"
                class="ml-auto shrink-0 cursor-pointer rounded-lg border-0 bg-transparent px-2 py-1 text-[11px] font-semibold text-blue-600 hover:bg-blue-50 dark:text-blue-400 dark:hover:bg-blue-950/50 disabled:cursor-default disabled:opacity-40"
              >
                添加
              </button>
            </div>
            <p class="m-0 text-[11px] text-zinc-400 dark:text-zinc-500">
              输入后按回车或点击添加，最多可绑定 32 个域名。
            </p>
            <p v-if="domainError" role="alert" class="m-0 text-[11px] text-rose-600 dark:text-rose-400">
              {{ domainError }}
            </p>

            <TunnelDnsHint
              :domains="domainsForDns"
              :node-domain="selectedNode?.domain"
              :node-ip="selectedNode?.ip"
              :auto-tls="autoTlsEnabled"
            />

            <span
              v-if="selectedNode?.is_non_mainland !== 1"
              class="text-[11px] text-zinc-400 dark:text-zinc-500"
            >
              大陆节点建站需提前在白名单管理中添加根域名。
            </span>
            <span v-else class="text-[11px] text-emerald-600 dark:text-emerald-400">
              非大陆节点建站无需域名白名单。
            </span>
          </div>

          <!-- HTTPS AutoTLS Switch -->
          <div
            v-if="form.type === 'https'"
            class="sm:col-span-2 pt-2.5 border-t border-zinc-100 dark:border-zinc-800/80 flex flex-col gap-1.5"
          >
            <label class="flex items-center justify-between gap-3 cursor-pointer">
              <span class="text-xs font-medium text-zinc-700 dark:text-zinc-300">自动申请证书 (AutoTLS)</span>
              <span class="relative inline-flex h-5 w-9 shrink-0">
                <input v-model="form.autoTls" type="checkbox" role="switch" class="peer sr-only" />
                <span
                  aria-hidden="true"
                  class="pointer-events-none absolute inset-0 rounded-full bg-zinc-300 dark:bg-zinc-600 transition-colors after:absolute after:top-0.5 after:left-0.5 after:w-4 after:h-4 after:rounded-full after:bg-white after:transition-transform peer-checked:bg-blue-600 peer-checked:after:translate-x-4"
                ></span>
              </span>
            </label>
            <p class="m-0 text-[11px] leading-relaxed text-zinc-400 dark:text-zinc-500">
              开启即同意
              <a
                href="https://letsencrypt.org/repository/"
                target="_blank"
                rel="noopener noreferrer"
                class="text-blue-600 dark:text-blue-400 underline"
              >Let's Encrypt 服务条款</a>。本地是 HTTP 时自动申请证书，已经提供 HTTPS 时直接使用本地证书。
            </p>
          </div>

          <!-- Remarks -->
          <div class="sm:col-span-2 flex flex-col gap-1.5">
            <label class="text-xs font-medium text-zinc-700 dark:text-zinc-300">备注说明</label>
            <input
              v-model="form.remarks"
              type="text"
              placeholder="可选备注信息"
              class="w-full bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 rounded-xl px-3 py-2 text-xs text-zinc-900 dark:text-zinc-100 placeholder:text-zinc-400 focus:outline-hidden focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 transition-all"
            />
          </div>

          <!-- Extra Config -->
          <div class="sm:col-span-2 flex flex-col gap-1.5">
            <label class="text-xs font-medium text-zinc-700 dark:text-zinc-300">高级附加参数</label>
            <textarea
              v-model="form.extra_config"
              rows="2"
              placeholder="自定义 frpc 附加参数，非专业用户请留空"
              class="w-full bg-white dark:bg-zinc-800 border border-zinc-200 dark:border-zinc-700 rounded-xl px-3 py-2 text-xs text-zinc-900 dark:text-zinc-100 placeholder:text-zinc-400 focus:outline-hidden focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 transition-all resize-none"
            ></textarea>
          </div>
        </div>
      </div>
    </div>

    <template #footer>
      <button
        type="button"
        @click="emit('update:visible', false)"
        class="px-4 py-2 rounded-xl text-xs font-medium border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300 hover:bg-zinc-50 dark:hover:bg-zinc-700/60 cursor-pointer transition-colors"
      >
        取消
      </button>
      <button
        type="button"
        @click="handleSubmit"
        :disabled="submitting"
        class="px-5 py-2 rounded-xl text-xs font-semibold bg-blue-600 hover:bg-blue-700 text-white border-0 shadow-sm cursor-pointer disabled:opacity-50 transition-colors"
      >
        {{ submitting ? '正在创建...' : '确认创建' }}
      </button>
    </template>
  </BaseModal>
</template>
