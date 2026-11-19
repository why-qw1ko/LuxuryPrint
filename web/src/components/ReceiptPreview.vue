<script setup lang="ts">
import { IconEye, IconFile, IconInfoCircle } from '@arco-design/web-vue/es/icon';
import { computed, ref, watch } from 'vue';
import { decodeReceiptImage, renderReceipt } from '../bitmap';
import type { ReceiptBitmap, ReceiptDraft } from '../bitmap';

const props = defineProps<{ draft: ReceiptDraft }>();
const emit = defineEmits<{ result: [bitmap: ReceiptBitmap | null] }>();
const canvas = ref<HTMLCanvasElement | null>(null);
const bitmap = ref<ReceiptBitmap | null>(null);
const error = ref('');
const rendering = ref(false);
const size = computed(() => bitmap.value ? `${bitmap.value.width} × ${bitmap.value.height} 点` : `宽度 ${props.draft.width} 点`);
let imageSource: string | null = null;
let imagePromise: Promise<HTMLImageElement> | null = null;

watch(
  () => [canvas.value, props.draft.text, props.draft.image_data, props.draft.width, props.draft.threshold],
  async (_, __, onCleanup) => {
    const surface = canvas.value;
    if (!surface) return;
    const draft = { ...props.draft };
    let stale = false;
    onCleanup(() => { stale = true; });
    bitmap.value = null;
    error.value = '';
    rendering.value = Boolean(draft.image_data);
    emit('result', null);
    if (imageSource !== draft.image_data) {
      imageSource = draft.image_data;
      imagePromise = imageSource ? decodeReceiptImage(imageSource) : null;
    }
    try {
      const image = imagePromise ? await imagePromise : null;
      if (stale) return;
      bitmap.value = renderReceipt(surface, draft, image);
      emit('result', bitmap.value);
    } catch (reason) {
      if (!stale) error.value = reason instanceof Error ? reason.message : '无法生成预览。';
    } finally {
      if (!stale) rendering.value = false;
    }
  },
  { immediate: true, flush: 'post' },
);
</script>

<template>
  <a-card class="view-card receipt-preview" :bordered="true">
    <header class="preview-header">
      <span class="preview-icon"><icon-eye :size="20" /></span>
      <div><h2>打印预览</h2><p class="muted">{{ size }}</p></div>
    </header>
    <div class="preview-stage" :aria-busy="rendering">
      <div class="receipt-paper" :class="{ 'paper-wide': draft.width === 576 }">
        <canvas ref="canvas" v-show="bitmap" role="img" aria-label="黑白小票预览" />
        <div v-if="!bitmap" class="preview-empty">
          <icon-file :size="30" />
          <p>{{ rendering ? '正在生成预览' : error ? '暂无法预览' : '暂无打印内容' }}</p>
        </div>
      </div>
    </div>
    <a-alert v-if="error" class="preview-note" type="error">{{ error }}</a-alert>
    <p v-else class="preview-note muted"><icon-info-circle :size="16" />适用于支持 ESC/POS 位图指令的热敏小票机。</p>
  </a-card>
</template>

<style scoped>
.preview-header { display: flex; align-items: center; gap: 12px; margin-bottom: 16px; }
.preview-icon { display: grid; place-items: center; flex: 0 0 40px; height: 40px; border-radius: 8px; color: var(--color-text-2); background: var(--color-fill-2); }
.preview-header h2, .preview-header p { margin: 0; }
.preview-header h2 { font-size: 16px; line-height: 24px; font-weight: 600; }
.preview-header p, .preview-note { font-size: 12px; line-height: 16px; }
.preview-stage { display: grid; justify-items: center; align-items: start; min-height: 264px; max-height: 520px; overflow: auto; padding: 24px; border: 1px solid var(--color-border-2); border-radius: 8px; background: var(--color-fill-2); }
.receipt-paper { width: min(100%, 256px); min-width: 0; background: #fff; color: #526078; box-shadow: 0 8px 24px #14223d24; }
.receipt-paper.paper-wide { width: min(100%, 320px); }
.receipt-paper canvas { display: block; width: 100%; image-rendering: pixelated; }
.preview-empty { display: grid; gap: 8px; justify-items: center; align-content: center; min-height: 216px; padding: 12px; text-align: center; }
.preview-empty p { margin: 0; }
.preview-note { display: flex; align-items: center; gap: 8px; margin: 12px 0 0; }
.preview-note .arco-icon { flex: none; }
</style>
