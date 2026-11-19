<script setup lang="ts">
import { computed, ref } from 'vue'
import { IconPlus, IconRefresh, IconUserGroup } from '@arco-design/web-vue/es/icon'
import { http, type Device, type User } from '../api'
import { dateLabel, errorMessage, useManagementResource } from './management'
import './management.css'

type UserDialog = { kind: 'create' } | { kind: 'grants' | 'password' | 'delete'; user: User }
const usernamePattern = /^[a-z0-9][a-z0-9._-]{2,31}$/i
const { data, error, loading, refreshing, refresh } = useManagementResource<{ users: User[]; devices: Device[] }>(
  { users: [], devices: [] },
  async (signal) => {
    const [accounts, fleet] = await Promise.all([
      http<{ users: User[] }>('/api/users', { signal }),
      http<{ devices: Device[] }>('/api/devices', { signal }),
    ])
    return { users: accounts.users, devices: fleet.devices }
  },
)
const deviceNames = computed(() => new Map(data.value.devices.map((device) => [device.id, device.name])))
const dialog = ref<UserDialog | null>(null)
const username = ref('')
const password = ref('')
const deviceIds = ref<string[]>([])
const busy = ref(false)
const dialogError = ref('')
const dialogTitle = computed(() => {
  switch (dialog.value?.kind) {
    case 'create': return '创建用户'
    case 'grants': return '编辑设备授权'
    case 'password': return '重置密码'
    case 'delete': return '删除用户'
    default: return ''
  }
})
const includesPassword = computed(() => dialog.value?.kind === 'create' || dialog.value?.kind === 'password')
const includesDevices = computed(() => dialog.value?.kind === 'create' || dialog.value?.kind === 'grants')

function openDialog(next: UserDialog) {
  username.value = ''
  password.value = ''
  deviceIds.value = next.kind === 'grants' ? next.user.device_ids.filter((id) => deviceNames.value.has(id)) : []
  dialogError.value = ''
  dialog.value = next
}

function resetDialog() {
  dialog.value = null
  dialogError.value = ''
  password.value = ''
}

function closeDialog() {
  if (!busy.value) resetDialog()
}

async function submitDialog() {
  const action = dialog.value
  if (!action || busy.value) return

  const name = username.value.trim()
  dialogError.value = ''
  if (action.kind === 'create' && !usernamePattern.test(name)) {
    dialogError.value = '用户名须为 3 至 32 个字符，以英文字母或数字开头。'
    return
  }
  if (includesPassword.value && (password.value.length < 12 || password.value.length > 128 || !password.value.trim())) {
    dialogError.value = '请设置 12 至 128 个字符的密码。'
    return
  }

  busy.value = true
  try {
    if (action.kind === 'create') {
      await http('/api/users', { method: 'POST', body: { username: name, password: password.value, device_ids: deviceIds.value } })
    } else {
      const path = `/api/users/${encodeURIComponent(action.user.id)}`
      if (action.kind === 'delete') {
        await http(path, { method: 'DELETE' })
      } else {
        const body = action.kind === 'password' ? { password: password.value } : { device_ids: deviceIds.value }
        await http(path, { method: 'PUT', body })
      }
    }
    resetDialog()
    void refresh()
  } catch (failure) {
    dialogError.value = errorMessage(failure)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <section>
    <header class="page-heading">
      <div><h1>用户管理</h1><p>创建个人账号并分配可使用的打印设备。</p></div>
      <div class="management-actions">
        <a-button :loading="refreshing" @click="refresh()"><template #icon><IconRefresh /></template>刷新</a-button>
        <a-button type="primary" :disabled="loading" @click="openDialog({ kind: 'create' })"><template #icon><IconPlus /></template>创建用户</a-button>
      </div>
    </header>

    <a-card class="view-card management-card" :bordered="false">
      <a-alert v-if="error" class="management-feedback" type="error">{{ error }}</a-alert>
      <a-skeleton v-if="loading" animation><a-skeleton-line :rows="3" /></a-skeleton>
      <div v-else-if="data.users.length" class="responsive-table" tabindex="0" aria-label="用户列表">
        <table class="management-table">
          <thead><tr><th scope="col">用户名</th><th scope="col">授权设备</th><th scope="col">创建时间</th><th scope="col">操作</th></tr></thead>
          <tbody>
            <tr v-for="user in data.users" :key="user.id">
              <td><strong>{{ user.username }}</strong></td>
              <td>
                <div v-if="user.device_ids.length" class="management-actions">
                  <a-tag v-for="id in user.device_ids" :key="id">{{ deviceNames.get(id) || '设备已停用' }}</a-tag>
                </div>
                <span v-else class="muted">未分配</span>
              </td>
              <td><time :datetime="new Date(user.created_at).toISOString()">{{ dateLabel(user.created_at) }}</time></td>
              <td class="user-actions">
                <div class="management-actions">
                  <a-button type="text" size="small" @click="openDialog({ kind: 'grants', user })">编辑授权</a-button>
                  <a-button type="text" size="small" @click="openDialog({ kind: 'password', user })">重置密码</a-button>
                  <a-button type="text" size="small" status="danger" @click="openDialog({ kind: 'delete', user })">删除</a-button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <a-empty v-else-if="!error" class="management-empty">
        <template #image><IconUserGroup /></template>创建账号后，用户可登录并使用获授权的设备。
      </a-empty>
    </a-card>

    <a-modal
      :visible="!!dialog" :title="dialogTitle" :width="'min(520px, calc(100vw - 32px))'"
      :mask-closable="false" :esc-to-close="!busy" :closable="!busy" @cancel="closeDialog"
    >
      <form class="management-form" @submit.prevent="submitDialog">
        <div v-if="dialog?.kind === 'create'" class="management-field">
          <label for="manage-username">用户名</label>
          <a-input v-model="username" :max-length="32" placeholder="例如：frontdesk" :input-attrs="{ id: 'manage-username', 'aria-describedby': 'manage-username-guide', autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false' }" />
          <span id="manage-username-guide" class="muted">3 至 32 字符，使用英文字母、数字、点、下划线或连字符。</span>
        </div>
        <p v-else-if="dialog?.kind === 'grants'">修改「{{ dialog.user.username }}」可访问的设备。移除授权会取消该账号对相应设备的排队任务。</p>
        <p v-else-if="dialog?.kind === 'password'">重置「{{ dialog.user.username }}」的密码后，该用户现有的登录会话会失效。</p>
        <p v-else-if="dialog?.kind === 'delete'">删除「{{ dialog.user.username }}」会移除其模板、终止登录会话并取消其排队任务。历史任务仍保留。</p>

        <div v-if="includesPassword" class="management-field">
          <label for="manage-password">{{ dialog?.kind === 'password' ? '新密码' : '初始密码' }}</label>
          <a-input-password v-model="password" :max-length="128" :input-attrs="{ id: 'manage-password', autocomplete: 'new-password' }" placeholder="输入至少 12 个字符" />
        </div>

        <div v-if="includesDevices" class="management-field">
          <span id="user-device-label">授权设备</span>
          <a-select v-model="deviceIds" multiple allow-clear allow-search aria-labelledby="user-device-label" placeholder="搜索并选择设备">
            <a-option v-for="device in data.devices" :key="device.id" :value="device.id" :label="device.name">
              {{ device.name }}{{ device.online ? ' · 在线' : device.paired ? ' · 离线' : ' · 待配对' }}
            </a-option>
            <template #empty><a-empty description="暂无可选设备" /></template>
          </a-select>
        </div>
        <a-alert v-if="dialogError" type="error">{{ dialogError }}</a-alert>
      </form>
      <template #footer>
        <a-button :disabled="busy" @click="closeDialog">返回</a-button>
        <a-button
          v-if="dialog" type="primary" :status="dialog.kind === 'delete' ? 'danger' : 'normal'"
          :loading="busy" @click="submitDialog"
        >{{ dialog.kind === 'delete' ? '确认删除' : dialog.kind === 'create' ? '创建账号' : '保存' }}</a-button>
      </template>
    </a-modal>
  </section>
</template>
