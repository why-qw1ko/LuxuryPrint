<script setup lang="ts">
import { IconArrowLeft, IconSave } from '@arco-design/web-vue/es/icon';
import { computed, onUnmounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { http } from '../api';
import type { PrintTemplate, TemplateInput } from '../api';
import { emptyReceipt } from '../bitmap';
import type { ReceiptBitmap } from '../bitmap';
import ReceiptEditor from '../components/ReceiptEditor.vue';

const route = useRoute();
const router = useRouter();
const templateId = computed(() => typeof route.params.id === 'string' ? route.params.id : '');
const name = ref('');
const draft = ref(emptyReceipt());
const preview = ref<ReceiptBitmap | null>(null);
const pickingImage = ref(false);
const loading = ref(false);
const saving = ref(false);
const loadError = ref('');
const saveError = ref('');
const reload = ref(0);
const canSave = computed(() => !!name.value.trim() && !!preview.value && !pickingImage.value && !saving.value && !loading.value);
const lifetime = new AbortController();

watch([templateId, reload], async ([id], _, onCleanup) => {
  name.value = '';
  draft.value = emptyReceipt();
  preview.value = null;
  pickingImage.value = false;
  loadError.value = '';
  saveError.value = '';
  loading.value = Boolean(id);
  if (!id) return;
  const request = new AbortController();
  onCleanup(() => request.abort());
  try {
    const { template } = await http<{ template: PrintTemplate }>(`/api/templates/${encodeURIComponent(id)}`, { signal: request.signal });
    if (!request.signal.aborted) {
      name.value = template.name;
      draft.value = { text: template.text, image_data: template.image_data ?? null, width: template.width, threshold: template.threshold };
    }
  } catch (reason) {
    if (!request.signal.aborted) loadError.value = reason instanceof Error ? reason.message : '无法加载该模板。';
  } finally {
    if (!request.signal.aborted) loading.value = false;
  }
}, { immediate: true });

async function save() {
  if (!canSave.value) return;
  saving.value = true;
  saveError.value = '';
  const id = templateId.value;
  const target = id ? `/api/templates/${encodeURIComponent(id)}` : '/api/templates';
  const body: TemplateInput = { ...draft.value, name: name.value.trim() };
  try {
    await http<{ template: PrintTemplate }>(target, { method: id ? 'PUT' : 'POST', body, signal: lifetime.signal });
    if (!lifetime.signal.aborted && templateId.value === id) await router.push('/templates');
  } catch (reason) {
    if (!lifetime.signal.aborted) saveError.value = reason instanceof Error ? reason.message : '模板保存失败。';
  } finally {
    saving.value = false;
  }
}

onUnmounted(() => lifetime.abort());
</script>

<template>
  <section aria-labelledby="editor-title">
    <header class="page-heading">
      <div><h1 id="editor-title">{{ templateId ? '编辑模板' : '新建模板' }}</h1><p class="muted">设置默认文案、图片和打印宽度，可在右侧检查黑白预览。</p></div>
      <a-button type="outline" @click="router.push('/templates')"><template #icon><icon-arrow-left /></template>返回列表</a-button>
    </header>
    <a-card v-if="loading" class="view-card"><a-skeleton animation><a-skeleton-line :rows="5" /></a-skeleton></a-card>
    <a-alert v-else-if="loadError" type="error">{{ loadError }} <a-button type="text" size="mini" @click="reload++">重试</a-button></a-alert>
    <form v-else @submit.prevent="save">
      <receipt-editor :key="templateId" v-model="draft" template @result="preview = $event" @image-loading="pickingImage = $event">
        <template #before>
          <div class="template-name-field"><label for="template-name">模板名称</label><a-input v-model="name" :input-attrs="{ id: 'template-name' }" :max-length="80" show-word-limit placeholder="例如：取货通知" /></div>
        </template>
        <template #after>
          <a-alert v-if="saveError" type="error">{{ saveError }}</a-alert>
          <div class="save-actions"><a-button type="primary" html-type="submit" :loading="saving" :disabled="!canSave"><template #icon><icon-save /></template>保存模板</a-button></div>
        </template>
      </receipt-editor>
    </form>
  </section>
</template>

<style scoped>
.template-name-field { display: grid; gap: 8px; min-width: 0; }
.template-name-field label { color: var(--color-text-1); font-weight: 500; }
.save-actions { display: flex; justify-content: flex-end; }
@media (max-width: 620px) { .save-actions .arco-btn { width: 100%; } }
</style>
