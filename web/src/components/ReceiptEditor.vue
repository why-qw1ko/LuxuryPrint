<script setup lang="ts">
import { IconEdit, IconImage } from '@arco-design/web-vue/es/icon';
import { onBeforeUnmount, ref } from 'vue';
import { prepareReceiptImage } from '../bitmap';
import type { ReceiptBitmap, ReceiptDraft } from '../bitmap';
import ReceiptPreview from './ReceiptPreview.vue';

const draft = defineModel<ReceiptDraft>({ required: true });
defineProps<{ native?: boolean; template?: boolean }>();
const emit = defineEmits<{ result: [bitmap: ReceiptBitmap | null]; 'image-loading': [busy: boolean] }>();
const filePicker = ref<HTMLInputElement | null>(null);
const uploading = ref(false);
const dragging = ref(false);
const fileError = ref('');
let revision = 0;

function setWidth(value: unknown) {
  if (value === 384 || value === 576) draft.value = { ...draft.value, width: value };
}

function setThreshold(event: Event) {
  const input = event.target as HTMLInputElement;
  draft.value = { ...draft.value, threshold: input.valueAsNumber };
}

function setText(text: string) {
  draft.value = { ...draft.value, text };
}

async function selectImage(file: File | undefined) {
  if (!file) return;
  const current = ++revision;
  fileError.value = '';
  uploading.value = true;
  emit('image-loading', true);
  try {
    const image_data = await prepareReceiptImage(file);
    if (revision === current) draft.value = { ...draft.value, image_data };
  } catch (error) {
    if (revision === current) fileError.value = error instanceof Error ? error.message : '图片读取失败。';
  } finally {
    if (revision === current) {
      uploading.value = false;
      emit('image-loading', false);
    }
  }
}

function onFileChange(event: Event) {
  const input = event.target as HTMLInputElement;
  void selectImage(input.files?.[0]);
  input.value = '';
}

function onDrop(event: DragEvent) {
  dragging.value = false;
  void selectImage(event.dataTransfer?.files[0]);
}

function removeImage() {
  revision += 1;
  uploading.value = false;
  fileError.value = '';
  draft.value = { ...draft.value, image_data: null };
  emit('image-loading', false);
}

onBeforeUnmount(() => { revision += 1; });
</script>

<template>
  <div class="content-grid receipt-editor" :class="{ 'native-receipt': native }">
    <a-card class="view-card" :bordered="true">
      <header class="editor-header">
        <span class="editor-icon"><icon-edit :size="20" /></span>
        <h2>打印内容</h2>
      </header>
      <div class="editor-fields">
        <slot name="before" />
        <div class="editor-field">
          <label for="paper-width">打印宽度</label>
          <a-select id="paper-width" aria-label="打印宽度" :model-value="draft.width" @change="setWidth">
            <a-option :value="384">58 mm · {{ native ? '32 列' : '384 点' }}</a-option>
            <a-option :value="576">80 mm · {{ native ? '48 列' : '576 点' }}</a-option>
          </a-select>
        </div>
        <div class="editor-field">
          <label for="receipt-text">文案</label>
          <a-textarea :textarea-attrs="{ id: 'receipt-text' }" :model-value="draft.text" :max-length="native ? 5000 : 1500" :auto-size="{ minRows: 5, maxRows: 12 }" show-word-limit placeholder="例如：订单已备好，请核对取货数量。" @input="setText" />
          <template v-if="native || template">
            <p v-pre class="editor-hint muted">ESC/POS 文案可使用 {{order_no}}（订单号）、{{amount}}（金额）、{{time}}（时间）、{{store}}（门店）和 {{cashier}}（收银员）。</p>
          </template>
        </div>
        <div v-if="!native" class="editor-field">
          <span class="field-label">附加图片</span>
          <button type="button" class="upload-area" :class="{ 'is-dragging': dragging }" :disabled="uploading" @click="filePicker?.click()" @dragover.prevent="dragging = true" @dragleave="dragging = false" @drop.prevent="onDrop">
            <span class="editor-icon"><icon-image :size="20" /></span>
            <span><strong>{{ uploading ? '正在读取图片' : draft.image_data ? '更换图片' : '选择或拖入图片' }}</strong><small class="muted">PNG、JPEG、WebP，最大 10 MB</small></span>
          </button>
          <input ref="filePicker" type="file" hidden accept="image/png,image/jpeg,image/webp" @change="onFileChange">
          <a-alert v-if="fileError" type="error">{{ fileError }}</a-alert>
          <div v-if="draft.image_data" class="image-tools">
            <div class="editor-field">
              <div class="threshold-label"><label for="image-threshold">图片黑白阈值</label><span class="muted">{{ draft.threshold }}</span></div>
              <input id="image-threshold" type="range" min="32" max="224" :value="draft.threshold" @input="setThreshold">
            </div>
            <a-button size="small" type="text" @click="removeImage">移除图片</a-button>
          </div>
        </div>
        <slot name="after" />
      </div>
    </a-card>
    <receipt-preview v-if="!native" :draft="draft" @result="emit('result', $event)" />
    <slot v-else name="native-options" />
  </div>
</template>

<style scoped>
.receipt-editor { align-items: start; }
.editor-header { display: flex; align-items: center; gap: 12px; margin-bottom: 16px; }
.editor-header h2 { margin: 0; font-size: 16px; line-height: 24px; font-weight: 600; }
.editor-icon { display: grid; place-items: center; flex: 0 0 40px; height: 40px; border-radius: 8px; color: rgb(var(--primary-6)); background: rgb(var(--primary-1)); }
.editor-fields, .editor-field { display: grid; min-width: 0; }
.editor-fields { gap: 16px; }
.editor-field { gap: 8px; }
.editor-field label, .field-label { color: var(--color-text-1); font-weight: 500; }
.editor-hint { margin: 0; font-size: 12px; line-height: 16px; overflow-wrap: anywhere; }
.upload-area { display: flex; align-items: center; gap: 12px; width: 100%; min-width: 0; padding: 12px; border: 1px dashed var(--color-border-3); border-radius: 8px; text-align: start; color: var(--color-text-1); background: var(--color-fill-1); font: inherit; cursor: pointer; }
.upload-area :is(strong, small) { display: block; overflow-wrap: anywhere; }
.upload-area strong { font-weight: 600; }
.upload-area small { font-size: 12px; }
.upload-area:hover, .upload-area.is-dragging, .upload-area:focus-visible { border-color: rgb(var(--primary-6)); background: rgb(var(--primary-1)); }
.upload-area:focus-visible { outline: 2px solid rgb(var(--primary-6)); outline-offset: 2px; }
.upload-area:disabled { cursor: wait; }
.image-tools { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: end; gap: 16px; }
.threshold-label { display: flex; justify-content: space-between; gap: 8px; }
.threshold-label span { font-variant-numeric: tabular-nums; }
#image-threshold { width: 100%; min-width: 0; margin: 0; accent-color: rgb(var(--primary-6)); }
</style>
