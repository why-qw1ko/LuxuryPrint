<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { IconHistory, IconRefresh, IconSearch } from '@arco-design/web-vue/es/icon'
import { http, type Job, type JobStatus } from '../api'
import { useSession } from '../session'
import { dateLabel, errorMessage, useManagementResource } from './management'
import './management.css'

const statusOptions = {
  queued: { label: '排队中', color: 'orange' },
  sent: { label: '已派发', color: 'arcoblue' },
  acked: { label: '已交给打印队列', color: 'green' },
  error: { label: '提交失败', color: 'red' },
  timed_out: { label: '超时', color: 'red' },
  uncertain: { label: '投递结果未知', color: 'orange' },
  cancelled: { label: '已取消', color: 'gray' },
} satisfies Record<JobStatus, { label: string; color: string }>

const kindLabel = { text: '文案', bitmap: '黑白位图', raw: '原始指令' }
const { session } = useSession()
const route = useRoute()
const router = useRouter()
const isAdmin = computed(() => session.value?.role === 'admin')
const { data: jobs, error, loading, refreshing, refresh } = useManagementResource<Job[]>(
  [],
  (signal) => http<Job[]>('/api/jobs', { signal }),
  5000,
)
const query = ref('')
const status = ref('')
const deviceId = ref('')
const devices = computed(() => [...new Map(jobs.value.map((job) => [job.device_id, job.device_name]))])
const filtered = computed(() => {
  const keyword = query.value.trim().toLowerCase()
  return jobs.value.filter((job) => {
    if (status.value && job.status !== status.value) return false
    if (deviceId.value && job.device_id !== deviceId.value) return false
    return !keyword || [job.id, job.device_name, job.owner_username].some((value) => value?.toLowerCase().includes(keyword))
  })
})
const filtersActive = computed(() => !!(query.value || status.value || deviceId.value))
const pending = ref<Job | null>(null)
const busy = ref(false)
const cancelError = ref('')

watch(() => route.query.id, (id) => {
  if (typeof id === 'string') {
    query.value = id
    status.value = ''
    deviceId.value = ''
  }
}, { immediate: true })

function editQuery(value: string) {
  query.value = value
  if (route.query.id !== undefined) void router.replace({ query: { ...route.query, id: undefined } })
}

function resetFilters() {
  editQuery('')
  status.value = ''
  deviceId.value = ''
}

function openCancel(job: Job) {
  pending.value = job
  cancelError.value = ''
}

function closeCancel() {
  if (!busy.value) pending.value = null
}

async function cancelJob() {
  const job = pending.value
  if (!job || busy.value) return
  busy.value = true
  cancelError.value = ''
  try {
    await http(`/api/jobs/${encodeURIComponent(job.id)}`, { method: 'DELETE' })
    pending.value = null
    void refresh()
  } catch (failure) {
    cancelError.value = errorMessage(failure)
    void refresh({ silent: true })
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <section>
    <header class="page-heading">
      <div><h1>任务历史</h1><p>查看最近的打印任务与 Windows 打印队列回执。</p></div>
      <a-button :loading="refreshing" @click="refresh()"><template #icon><IconRefresh /></template>刷新</a-button>
    </header>

    <a-card class="view-card management-card" :bordered="false">
      <div class="management-filters">
        <label>
          <span>搜索任务</span>
          <a-input :model-value="query" :input-attrs="{ 'aria-label': '搜索任务' }" allow-clear :placeholder="isAdmin ? '任务编号、设备名或提交账号' : '任务编号或设备名'" @update:model-value="editQuery">
            <template #prefix><IconSearch /></template>
          </a-input>
        </label>
        <label>
          <span>设备</span>
          <a-select v-model="deviceId" aria-label="筛选设备">
            <a-option value="">全部设备</a-option>
            <a-option v-for="[id, name] in devices" :key="id" :value="id">{{ name }}</a-option>
          </a-select>
        </label>
        <label>
          <span>状态</span>
          <a-select v-model="status" aria-label="筛选状态">
            <a-option value="">全部状态</a-option>
            <a-option v-for="(info, value) in statusOptions" :key="value" :value="value">{{ info.label }}</a-option>
          </a-select>
        </label>
      </div>
      <a-alert v-if="error" class="management-feedback" type="error">{{ error }}</a-alert>
      <a-skeleton v-if="loading" animation><a-skeleton-line :rows="3" /></a-skeleton>
      <div v-else-if="filtered.length" class="responsive-table" tabindex="0" aria-label="打印任务列表">
        <table class="management-table">
          <thead>
            <tr>
              <th scope="col">任务</th><th scope="col">目标设备</th><th v-if="isAdmin" scope="col">提交账号</th>
              <th scope="col">提交时间</th><th scope="col">状态</th><th scope="col">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="job in filtered" :key="job.id">
              <td><strong>{{ kindLabel[job.kind] }}</strong> <a-tag v-if="job.priority === 'urgent'" color="orange" size="small">加急</a-tag><small :title="job.id">{{ job.id.slice(0, 8) }}</small></td>
              <td>{{ job.device_name }}</td>
              <td v-if="isAdmin">{{ job.owner_username || '—' }}</td>
              <td><time :datetime="new Date(job.created_at).toISOString()">{{ dateLabel(job.created_at) }}</time></td>
              <td><a-tag :color="statusOptions[job.status].color">{{ statusOptions[job.status].label }}</a-tag><small v-if="job.error">{{ job.error }}</small><small v-if="job.attempts > 1">已尝试下发 {{ job.attempts }} 次</small></td>
              <td><a-button v-if="job.status === 'queued'" type="text" status="danger" size="small" @click="openCancel(job)">取消任务</a-button><span v-else class="muted">—</span></td>
            </tr>
          </tbody>
        </table>
      </div>
      <a-empty v-else-if="!error" class="management-empty">
        <template #image><IconHistory /></template>
        <p>{{ filtersActive ? '没有符合筛选条件的任务。' : '打印任务提交后会显示在这里。' }}</p>
        <a-button v-if="filtersActive" size="small" @click="resetFilters">清除筛选</a-button>
      </a-empty>
    </a-card>

    <a-modal
      :visible="!!pending" title="取消打印任务" :width="'min(480px, calc(100vw - 32px))'"
      :mask-closable="false" :esc-to-close="!busy" :closable="!busy" @cancel="closeCancel"
    >
      <p>取消发往「{{ pending?.device_name }}」的排队任务 {{ pending?.id.slice(0, 8) }}。</p>
      <a-alert v-if="cancelError" type="error">{{ cancelError }}</a-alert>
      <template #footer>
        <a-button :disabled="busy" @click="closeCancel">返回</a-button>
        <a-button type="primary" status="danger" :loading="busy" @click="cancelJob">确认取消任务</a-button>
      </template>
    </a-modal>
  </section>
</template>
