<script setup lang="ts">
import { IconEdit, IconEye, IconPlus, IconPrinter } from '@arco-design/web-vue/es/icon';
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { useRouter } from 'vue-router';
import { http } from '../api';
import type { PrintTemplate, TemplateSummary } from '../api';
import ReceiptPreview from '../components/ReceiptPreview.vue';

const router = useRouter();
const templates = ref<TemplateSummary[]>([]);
const pending = ref(true);
const error = ref('');
const search = ref('');
const dialog = ref(false);
const previewTemplate = ref<PrintTemplate | null>(null);
const previewName = ref('');
const previewLoading = ref(false);
const previewError = ref('');
const deleting = ref<TemplateSummary | null>(null);
const deleteBusy = ref(false);
const deleteError = ref('');
const lifetime = new AbortController();
let previewRequest: AbortController | undefined;

const dateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });
const matching = computed(() => {
  const query = search.value.trim().toLocaleLowerCase();
  if (!query) return templates.value;
  return templates.value.filter((item) => item.name.toLocaleLowerCase().includes(query) || item.text.toLocaleLowerCase().includes(query));
});

async function load() {
  pending.value = true;
  error.value = '';
  try {
    const response = await http<{ templates: TemplateSummary[] }>('/api/templates', { signal: lifetime.signal });
    templates.value = response.templates;
  } catch (reason) {
    if (!lifetime.signal.aborted) error.value = reason instanceof Error ? reason.message : '无法加载模板。';
  } finally {
    pending.value = false;
  }
}

function navigate(id: string, action: 'edit' | 'print') {
  void router.push(action === 'print' ? { path: '/print', query: { template: id } } : `/templates/${encodeURIComponent(id)}/edit`);
}

async function openPreview(item: TemplateSummary) {
  previewRequest?.abort();
  const request = new AbortController();
  previewRequest = request;
  dialog.value = true;
  previewName.value = item.name;
  previewTemplate.value = null;
  previewLoading.value = true;
  previewError.value = '';
  try {
    const response = await http<{ template: PrintTemplate }>(`/api/templates/${encodeURIComponent(item.id)}`, { signal: request.signal });
    if (!request.signal.aborted) previewTemplate.value = response.template;
  } catch (reason) {
    if (!request.signal.aborted) previewError.value = reason instanceof Error ? reason.message : '无法加载模板预览。';
  } finally {
    if (!request.signal.aborted) previewLoading.value = false;
  }
}

function closePreview() {
  previewRequest?.abort();
  dialog.value = false;
  previewTemplate.value = null;
}

function askDelete(item: TemplateSummary) {
  deleting.value = item;
  deleteError.value = '';
}

async function removeTemplate() {
  if (!deleting.value || deleteBusy.value) return;
  const template = deleting.value;
  deleteBusy.value = true;
  deleteError.value = '';
  try {
    await http(`/api/templates/${encodeURIComponent(template.id)}`, { method: 'DELETE', signal: lifetime.signal });
    templates.value = templates.value.filter((item) => item.id !== template.id);
    deleting.value = null;
  } catch (reason) {
    if (!lifetime.signal.aborted) deleteError.value = reason instanceof Error ? reason.message : '删除模板失败。';
  } finally {
    deleteBusy.value = false;
  }
}

onMounted(load);
onUnmounted(() => { lifetime.abort(); previewRequest?.abort(); });
</script>

<template>
  <section aria-labelledby="templates-title">
    <header class="page-heading">
      <div><h1 id="templates-title">打印模板</h1><p class="muted">保存常用文案、图片和打印设置，创建任务时直接应用。</p></div>
      <a-button type="primary" @click="router.push('/templates/new')"><template #icon><icon-plus /></template>新建模板</a-button>
    </header>

    <a-card class="view-card" :bordered="true">
      <div class="template-toolbar"><a-input-search v-model="search" :input-attrs="{ 'aria-label': '搜索模板' }" placeholder="搜索模板名称或文案" allow-clear /><span class="muted" aria-live="polite">{{ matching.length }} 个模板</span></div>
      <a-alert v-if="error" type="error">{{ error }} <a-button type="text" size="mini" @click="load">重试</a-button></a-alert>
      <a-skeleton v-else-if="pending" animation><a-skeleton-line :rows="4" /></a-skeleton>
      <div v-else-if="matching.length" class="responsive-table">
        <table class="templates-table">
          <thead><tr><th scope="col">模板名称</th><th scope="col">打印宽度</th><th scope="col">最后更新</th><th scope="col">操作</th></tr></thead>
          <tbody>
            <tr v-for="item in matching" :key="item.id">
              <td class="template-content"><div class="template-name">{{ item.name }} <a-tag v-if="item.has_image" size="small">图片</a-tag></div><p v-if="item.text" class="muted">{{ item.text }}</p></td>
              <td>{{ item.width }} 点</td>
              <td>{{ dateFormat.format(item.updated_at) }}</td>
              <td>
                <div class="template-actions">
                  <a-button type="text" size="small" @click="openPreview(item)"><template #icon><icon-eye /></template>预览</a-button>
                  <a-button type="text" size="small" @click="navigate(item.id, 'edit')"><template #icon><icon-edit /></template>编辑</a-button>
                  <a-button type="text" size="small" @click="navigate(item.id, 'print')"><template #icon><icon-printer /></template>打印</a-button>
                  <a-button type="text" status="danger" size="small" @click="askDelete(item)">删除</a-button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <a-empty v-else class="templates-empty">
        <p class="empty-description">{{ search.trim() ? '暂无匹配的模板' : '暂无模板' }}</p>
        <a-button v-if="!search.trim()" type="secondary" @click="router.push('/templates/new')">新建第一个模板</a-button>
      </a-empty>
    </a-card>

    <a-modal :visible="dialog" :title="previewName" :width="'min(520px, calc(100vw - 32px))'" :footer="false" @cancel="closePreview" @update:visible="!$event && closePreview()">
      <a-skeleton v-if="previewLoading" animation><a-skeleton-line :rows="4" /></a-skeleton>
      <a-alert v-else-if="previewError" type="error">{{ previewError }}</a-alert>
      <receipt-preview v-else-if="previewTemplate" :draft="{ ...previewTemplate, image_data: previewTemplate.image_data ?? null }" />
    </a-modal>

    <a-modal title="删除模板" :visible="Boolean(deleting)" :width="'min(480px, calc(100vw - 32px))'" :mask-closable="!deleteBusy" :closable="!deleteBusy" :esc-to-close="!deleteBusy" :footer="false" @cancel="!deleteBusy && (deleting = null)">
      <p class="delete-body">确认删除「{{ deleting?.name }}」？已有打印任务会保留。</p>
      <a-alert v-if="deleteError" type="error">{{ deleteError }}</a-alert>
      <div class="delete-actions"><a-button :disabled="deleteBusy" @click="deleting = null">返回</a-button><a-button type="primary" status="danger" :loading="deleteBusy" @click="removeTemplate">删除模板</a-button></div>
    </a-modal>
  </section>
</template>

<style scoped>
.template-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 16px; }
.template-toolbar > .arco-input-wrapper, .template-toolbar > .arco-input-search { width: min(66%, 320px); }
.template-toolbar > span { white-space: nowrap; }
.templates-table { width: 100%; border-collapse: collapse; text-align: start; }
.templates-table th { background: var(--color-fill-2); color: var(--color-text-2); font-weight: 600; }
.templates-table :is(th, td) { padding: 12px; vertical-align: middle; text-align: start; }
.templates-table td { border-bottom: 1px solid var(--color-border-2); }
.templates-table td:nth-child(2) { white-space: nowrap; }
.template-content { min-width: 150px; max-width: 330px; overflow-wrap: anywhere; }
.template-content p { display: -webkit-box; overflow: hidden; -webkit-box-orient: vertical; -webkit-line-clamp: 2; margin: 4px 0 0; font-size: 12px; line-height: 16px; }
.template-name { display: flex; align-items: center; gap: 8px; font-weight: 600; }
.template-name > .arco-tag { flex: none; }
.template-actions { display: flex; flex-wrap: wrap; gap: 4px; }
.templates-empty { padding: 40px 16px; }
.empty-description { margin: 0 0 8px; }
.delete-body { margin: 0 0 16px; overflow-wrap: anywhere; }
.delete-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 16px; }
</style>
