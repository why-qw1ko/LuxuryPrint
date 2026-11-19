<script setup lang="ts">
import { IconPrinter } from '@arco-design/web-vue/es/icon';
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { RouterLink, useRoute, useRouter } from 'vue-router';
import { http } from '../api';
import type { Device, JobPriority, PrintTemplate, TemplateSummary } from '../api';
import { bitmapPayload, emptyReceipt } from '../bitmap';
import type { ReceiptBitmap } from '../bitmap';
import NativeReceiptSettings from '../components/NativeReceiptSettings.vue';
import ReceiptEditor from '../components/ReceiptEditor.vue';
import { defaultReceiptOptions, receiptVariableNames, type NativeReceiptPreview } from '../native-receipt';
import { useSession } from '../session';

type PrintAction = 'print' | 'test';
const variableLabels = new Map([
  ['order_no', '订单号'], ['amount', '金额'], ['time', '时间'], ['store', '门店'], ['cashier', '收银员'],
]);
const variableExamples = new Map([
  ['amount', '例如 1234.50'], ['time', '例如 2026-11-19T10:30:00+08:00'],
]);

const route = useRoute();
const router = useRouter();
const { session } = useSession();
const canUseTemplates = computed(() => session.value?.role !== 'operator');
const draft = ref(emptyReceipt());
const printMode = ref<'bitmap' | 'receipt'>('bitmap');
const settings = ref(defaultReceiptOptions());
const variables = ref(new Map<string, string>());
const variableNames = computed(() => receiptVariableNames(draft.value.text, settings.value.qr_code, settings.value.barcode));
const amountError = computed(() => {
  const value = variables.value.get('amount')?.trim();
  return variableNames.value.includes('amount') && !!value && (!/^-?(?:\d+(?:\.\d+)?|\.\d+)$/.test(value) || !Number.isFinite(Number(value)));
});
const preview = ref<ReceiptBitmap | null>(null);
const pickingImage = ref(false);
const devices = ref<Device[]>([]);
const deviceId = ref(typeof route.query.device === 'string' ? route.query.device : '');
const devicePending = ref(true);
const deviceError = ref('');
const templates = ref<TemplateSummary[]>([]);
const templatePending = ref(false);
const templateError = ref('');
const submitting = ref<PrintAction | null>(null);
const priority = ref<JobPriority>('normal');
const businessKey = ref('');
const keyIsValid = computed(() => !businessKey.value || /^[A-Za-z0-9._:-]{1,128}$/.test(businessKey.value));
const result = ref<{ message: string; id: string } | null>(null);
const printError = ref('');
const device = computed(() => devices.value.find((item) => item.id === deviceId.value));
const templateId = computed(() => typeof route.query.template === 'string' ? route.query.template : '');
const receiptIsReady = computed(() =>
  Boolean(draft.value.text.trim() || settings.value.qr_code.trim() || settings.value.barcode.trim()) &&
  !amountError.value && variableNames.value.every((name) => variables.value.get(name)?.trim()),
);
const nativePreview = ref<NativeReceiptPreview | null>(null);
const nativePreviewError = ref('');
const nativePreviewLoading = ref(false);
let previewRequest: AbortController | undefined;
const canSubmit = computed(() => !!device.value && !submitting.value && !pickingImage.value && !templatePending.value && keyIsValid.value &&
  (printMode.value === 'receipt' ? receiptIsReady.value : !!preview.value));
const canTest = computed(() => !!device.value?.online && !submitting.value);
const lifetime = new AbortController();
const lastAttempts: Partial<Record<PrintAction, { payload: string; key: string }>> = {};
let deviceRefresh: ReturnType<typeof setInterval> | undefined;
let refreshing = false;

watch(printMode, () => { preview.value = null; }, { flush: 'sync' });

async function loadDevices() {
  if (refreshing) return;
  refreshing = true;
  try {
    const response = await http<{ devices: Device[] }>('/api/devices', { signal: lifetime.signal });
    devices.value = response.devices.filter((item) => item.paired);
    if (!devices.value.some((item) => item.id === deviceId.value)) {
      deviceId.value = !deviceId.value && devicePending.value && devices.value.length === 1 ? devices.value[0]!.id : '';
    }
    deviceError.value = '';
  } catch (error) {
    if (!lifetime.signal.aborted) deviceError.value = error instanceof Error ? error.message : '无法加载目标设备。';
  } finally {
    devicePending.value = false;
    refreshing = false;
  }
}

async function loadTemplates() {
  try {
    const response = await http<{ templates: TemplateSummary[] }>('/api/templates', { signal: lifetime.signal });
    templates.value = response.templates;
  } catch (error) {
    if (!lifetime.signal.aborted) templateError.value = error instanceof Error ? error.message : '无法加载模板。';
  }
}

watch(templateId, async (id, _, onCleanup) => {
  templateError.value = '';
  templatePending.value = false;
  if (!id || !canUseTemplates.value) return;
  const abort = new AbortController();
  onCleanup(() => abort.abort());
  templatePending.value = true;
  try {
    const { template } = await http<{ template: PrintTemplate }>(`/api/templates/${encodeURIComponent(id)}`, { signal: abort.signal });
    if (!abort.signal.aborted) {
      draft.value = { text: template.text, image_data: template.image_data ?? null, width: template.width, threshold: template.threshold };
      variables.value.clear();
      if (receiptVariableNames(template.text).length) printMode.value = 'receipt';
      else if (template.image_data) printMode.value = 'bitmap';
    }
  } catch (error) {
    if (!abort.signal.aborted) templateError.value = error instanceof Error ? error.message : '无法加载所选模板。';
  } finally {
    if (!abort.signal.aborted) templatePending.value = false;
  }
}, { immediate: true });

function selectTemplate(id: unknown) {
  const query = { ...route.query };
  if (typeof id === 'string' && id) query.template = id;
  else delete query.template;
  void router.replace({ path: '/print', query });
}

function selectDevice(id: unknown) {
  deviceId.value = typeof id === 'string' ? id : '';
}

const receiptPayload = computed(() => {
  const { qr_code, barcode, currency, time_zone, max_lines, ...options } = settings.value;
  const values = Object.fromEntries(variableNames.value.map((name) => {
    const value = variables.value.get(name) ?? '';
    return [name, name === 'amount' ? Number(value) : value];
  }));
  return {
    ...options,
    text: draft.value.text,
    paper_width: draft.value.width === 384 ? 58 : 80,
    variables: values,
    currency: 'amount' in values ? currency.trim().toUpperCase() || undefined : undefined,
    time_zone: 'time' in values ? time_zone.trim() || undefined : undefined,
    qr_code: qr_code.trim() ? qr_code : undefined,
    barcode: barcode.trim() ? barcode : undefined,
    max_lines: options.overflow === 'truncate' ? max_lines : undefined,
  };
});

watch([printMode, receiptPayload], () => {
  previewRequest?.abort();
  nativePreview.value = null;
  nativePreviewError.value = '';
  nativePreviewLoading.value = false;
});

async function previewText() {
  if (!receiptIsReady.value || nativePreviewLoading.value) return;
  const request = new AbortController();
  previewRequest = request;
  nativePreviewError.value = '';
  nativePreviewLoading.value = true;
  try {
    const rendered = await http<NativeReceiptPreview>('/api/print/preview', {
      method: 'POST', body: { receipt: receiptPayload.value }, signal: request.signal,
    });
    if (!request.signal.aborted) nativePreview.value = rendered;
  } catch (error) {
    if (!request.signal.aborted) nativePreviewError.value = error instanceof Error ? error.message : '无法生成文本预览。';
  } finally {
    if (!request.signal.aborted) nativePreviewLoading.value = false;
  }
}

async function submitPrint(action: PrintAction = 'print') {
  if (action === 'test' ? !canTest.value : !canSubmit.value) return;
  const target = { device_id: deviceId.value };
  const body = action === 'test'
    ? { ...target, test_page: true }
    : { ...target, priority: priority.value, ...(printMode.value === 'receipt'
      ? { receipt: receiptPayload.value } : { bitmap: preview.value && bitmapPayload(preview.value) }) };
  const payload = JSON.stringify(body);
  const previous = lastAttempts[action];
  // A retry after an ambiguous network failure uses the same key for the same payload.
  const explicitKey = action === 'print' ? businessKey.value : '';
  const idempotencyKey = explicitKey || (previous?.payload === payload ? previous.key : crypto.randomUUID());
  if (!explicitKey) lastAttempts[action] = { payload, key: idempotencyKey };
  submitting.value = action;
  result.value = null;
  printError.value = '';
  try {
    const job = await http<{ id: string; agent_connected: boolean; replayed: boolean }>('/api/print', {
      method: 'POST',
      body,
      idempotencyKey,
      signal: lifetime.signal,
    });
    delete lastAttempts[action];
    const label = action === 'test' ? '试打任务' : '打印任务';
    result.value = {
      message: job.replayed ? '此请求已有任务记录。' : job.agent_connected ? `${label}已提交。` : `设备离线，${label}已加入队列。`,
      id: job.id,
    };
  } catch (error) {
    if (!lifetime.signal.aborted) printError.value = error instanceof Error ? error.message : '任务提交失败。';
  } finally {
    submitting.value = null;
  }
}

onMounted(() => {
  void loadDevices();
  if (canUseTemplates.value) void loadTemplates();
  deviceRefresh = setInterval(() => { if (!document.hidden) void loadDevices(); }, 5000);
});
onUnmounted(() => {
  lifetime.abort();
  previewRequest?.abort();
  clearInterval(deviceRefresh);
});
</script>

<template>
  <section aria-labelledby="print-title">
    <header class="page-heading">
      <div><h1 id="print-title">创建打印任务</h1><p class="muted">选择目标设备，编辑文案或使用已保存的模板。</p></div>
    </header>
    <form @submit.prevent="submitPrint()">
      <receipt-editor v-model="draft" :native="printMode === 'receipt'" @result="preview = $event" @image-loading="pickingImage = $event">
        <template #before>
          <div class="composer-targets" :class="{ 'with-templates': canUseTemplates }">
            <div class="composer-field">
              <label for="target-device">目标设备</label>
              <a-select id="target-device" aria-label="目标设备" :model-value="deviceId || undefined" :loading="devicePending" placeholder="请选择设备" @change="selectDevice">
                <a-option v-for="item in devices" :key="item.id" :value="item.id">{{ item.name }} · {{ item.online ? '在线' : '离线' }}</a-option>
                <template #empty>暂无已配对设备</template>
              </a-select>
            </div>
            <div v-if="canUseTemplates" class="composer-field">
              <label for="print-template">应用模板</label>
              <a-select id="print-template" aria-label="应用模板" :model-value="templateId || undefined" :loading="templatePending" :disabled="pickingImage" placeholder="可选" allow-clear @change="selectTemplate" @clear="selectTemplate('')">
                <a-option v-for="item in templates" :key="item.id" :value="item.id">{{ item.name }}</a-option>
                <template #empty>暂无可用模板</template>
              </a-select>
            </div>
          </div>
          <p v-if="!devicePending && device" class="composer-hint muted">{{ device.online ? (device.printer ? `Windows 打印机：${device.printer}` : '客户端在线，可接收任务。') : '设备离线，普通任务将在上线后派发。请连接设备后试打。' }}</p>
          <p v-else-if="!devicePending && !devices.length && !deviceError" class="composer-hint muted">设备配对并获得授权后即可提交任务。</p>
          <a-alert v-if="deviceError" type="error">{{ deviceError }} <a-button type="text" size="mini" @click="loadDevices">重试</a-button></a-alert>
          <a-alert v-if="templateError" type="warning">{{ templateError }}</a-alert>
          <div class="composer-field">
            <label for="print-mode">打印方式</label>
            <a-select id="print-mode" v-model="printMode" aria-label="打印方式" :disabled="pickingImage">
              <a-option value="bitmap">黑白位图 · 图片和预览</a-option>
              <a-option value="receipt">ESC/POS 文本 · 变量和条码</a-option>
            </a-select>
            <p v-if="printMode === 'receipt' && draft.image_data" class="composer-note muted">模板图片仅随位图模式出纸。</p>
          </div>
        </template>
        <template #after>
          <div v-if="printMode === 'receipt' && variableNames.length" class="composer-targets with-templates">
            <div v-for="name in variableNames" :key="name" class="composer-field">
              <label :for="`variable-${name}`">{{ variableLabels.get(name) ?? name }}</label>
              <a-input :model-value="variables.get(name) ?? ''" :input-attrs="{ id: `variable-${name}`, inputmode: name === 'amount' ? 'decimal' : 'text', required: true }" :placeholder="variableExamples.get(name)" :max-length="512" @update:model-value="variables.set(name, $event)" />
              <p v-if="name === 'amount' && amountError" class="composer-note" role="alert">请输入十进制金额，例如 1234.50。</p>
            </div>
          </div>
          <details class="composer-advanced">
            <summary>任务选项</summary>
            <div class="composer-targets with-templates">
              <div class="composer-field">
                <label for="print-priority">任务优先级</label>
                <a-select id="print-priority" v-model="priority" aria-label="任务优先级">
                  <a-option value="normal">普通</a-option>
                  <a-option value="urgent">加急</a-option>
                </a-select>
              </div>
              <div class="composer-field">
                <label for="print-business-key">业务单号</label>
                <a-input v-model="businessKey" :input-attrs="{ id: 'print-business-key', 'aria-describedby': 'business-key-help' }" :max-length="128" :error="!keyIsValid" placeholder="可选，用于去重" />
                <p id="business-key-help" class="composer-note muted">{{ keyIsValid ? '同一设备和业务单号的相同请求只创建一次。' : '可使用英文字母、数字及 . _ : -。' }}</p>
              </div>
            </div>
          </details>
          <a-alert v-if="printError" type="error">{{ printError }}</a-alert>
          <a-alert v-if="result" type="success">{{ result.message }} <router-link :to="{ path: '/jobs', query: { id: result.id } }">查看任务</router-link></a-alert>
          <div class="composer-actions">
            <a-button v-if="printMode === 'receipt'" html-type="button" :loading="nativePreviewLoading" :disabled="!receiptIsReady" @click="previewText">预览文本</a-button>
            <a-button html-type="button" :loading="submitting === 'test'" :disabled="!canTest" @click="submitPrint('test')">打印自检页</a-button>
            <a-button type="primary" html-type="submit" :loading="submitting === 'print'" :disabled="!canSubmit"><template #icon><icon-printer /></template>提交打印</a-button>
          </div>
        </template>
        <template #native-options>
          <div class="native-controls">
            <a-card v-if="nativePreview || nativePreviewLoading || nativePreviewError" class="view-card native-preview" :bordered="true" aria-live="polite" :aria-busy="nativePreviewLoading">
              <h2>文本预览</h2>
              <a-skeleton v-if="nativePreviewLoading" animation><a-skeleton-line :rows="3" /></a-skeleton>
              <a-alert v-else-if="nativePreviewError" type="error">{{ nativePreviewError }}</a-alert>
              <template v-else-if="nativePreview">
                <p class="composer-note muted">每行 {{ nativePreview.columns }} 列<span v-if="nativePreview.truncated">，已按设置截断</span></p>
                <pre v-if="nativePreview.lines.length" class="native-preview-lines" :class="{ 'is-bold': settings.bold, 'is-large': settings.double_size, 'is-underlined': settings.underline }" :style="{ textAlign: settings.align }">{{ nativePreview.lines.join('\n') }}</pre>
                <p v-if="settings.qr_code || settings.barcode" class="composer-note muted">二维码和条码在出纸时由打印机生成。</p>
              </template>
            </a-card>
            <native-receipt-settings v-model="settings" :has-amount="variableNames.includes('amount')" :has-time="variableNames.includes('time')" :barcode-limit="draft.width === 384 ? 12 : 20" />
          </div>
        </template>
      </receipt-editor>
    </form>
  </section>
</template>

<style scoped>
.composer-targets, .composer-field { display: grid; min-width: 0; gap: 8px; }
.composer-targets.with-templates { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.composer-field label { color: var(--color-text-1); font-weight: 500; }
.composer-hint, .composer-note { margin: 0; font-size: 12px; line-height: 16px; overflow-wrap: anywhere; }
.composer-hint { margin-top: -8px; }
.composer-advanced summary { cursor: pointer; width: fit-content; }
.composer-advanced .composer-targets { margin-top: 8px; }
.composer-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
.native-controls { display: grid; min-width: 0; gap: 16px; }
.native-preview h2 { margin: 0 0 8px; font-size: 16px; line-height: 24px; font-weight: 600; }
.native-preview-lines { max-height: 320px; overflow: auto; margin: 8px 0; padding: 12px; background: var(--color-fill-2); font-size: 14px; line-height: 20px; }
.native-preview-lines.is-bold { font-weight: 700; }
.native-preview-lines.is-large { font-size: 24px; line-height: 32px; }
.native-preview-lines.is-underlined { text-decoration: underline; }
@media (max-width: 620px) {
  .composer-targets.with-templates { grid-template-columns: minmax(0, 1fr); }
  .composer-actions .arco-btn { width: 100%; }
}
</style>
