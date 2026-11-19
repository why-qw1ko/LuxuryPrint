<script setup lang="ts">
import { computed, ref } from 'vue'
import { IconCopy, IconDesktop, IconPlus, IconRefresh } from '@arco-design/web-vue/es/icon'
import { http, type Device } from '../api'
import { useSession } from '../session'
import { dateLabel, errorMessage, useManagementResource } from './management'
import './management.css'

interface PairingInfo {
  pairing_code: string
  operator_key?: string
  expires_at: number
}

type DeviceDialog =
  | { kind: 'create' }
  | { kind: 'renew' | 'revoke'; device: Device }
  | { kind: 'credentials'; name: string; pairing: PairingInfo }

const { session } = useSession()
const isAdmin = computed(() => session.value?.role === 'admin')
const { data: devices, error, loading, refreshing, refresh } = useManagementResource<Device[]>(
  [],
  async (signal) => (await http<{ devices: Device[] }>('/api/devices', { signal })).devices,
  5000,
)
const onlineCount = computed(() => devices.value.filter((device) => device.online).length)
const unpairedCount = computed(() => devices.value.filter((device) => !device.paired).length)
const dialog = ref<DeviceDialog | null>(null)
const deviceName = ref('')
const busy = ref(false)
const dialogError = ref('')
const clipboardStatus = ref('')
const serverAddress = window.location.origin

const dialogTitle = computed(() => {
  switch (dialog.value?.kind) {
    case 'create': return '添加设备'
    case 'renew': return dialog.value.device.paired ? '重新配对' : '生成配对码'
    case 'revoke': return '撤销设备'
    case 'credentials': return '设备配对信息'
    default: return ''
  }
})

function showDialog(next: DeviceDialog) {
  deviceName.value = ''
  dialogError.value = ''
  clipboardStatus.value = ''
  dialog.value = next
}

function closeDialog() {
  if (busy.value) return
  dialog.value = null
  dialogError.value = ''
  clipboardStatus.value = ''
}

async function submitDialog() {
  const action = dialog.value
  if (!action || action.kind === 'credentials' || busy.value) return
  busy.value = true
  dialogError.value = ''
  try {
    if (action.kind === 'create') {
      const name = deviceName.value.trim()
      if (!name) throw new Error('请输入设备名称。')
      const result = await http<PairingInfo & { device: Device }>('/api/devices', {
        method: 'POST', body: { name },
      })
      showDialog({ kind: 'credentials', name: result.device.name, pairing: result })
    } else {
      const path = `/api/devices/${encodeURIComponent(action.device.id)}`
      if (action.kind === 'renew') {
        const pairing = await http<PairingInfo>(`${path}/pairing`, { method: 'POST' })
        showDialog({ kind: 'credentials', name: action.device.name, pairing })
      } else {
        await http(path, { method: 'DELETE' })
        dialog.value = null
      }
    }
    void refresh()
  } catch (failure) {
    dialogError.value = errorMessage(failure)
  } finally {
    busy.value = false
  }
}

async function copyValue(inputId: string) {
  const input = document.getElementById(inputId)
  if (!(input instanceof HTMLInputElement)) return
  try {
    await navigator.clipboard.writeText(input.value)
    clipboardStatus.value = '已复制到剪贴板。'
  } catch {
    input.focus()
    input.select()
    clipboardStatus.value = '已选中文本，可手动复制。'
  }
}
</script>

<template>
  <section>
    <header class="page-heading">
      <div>
        <h1>{{ isAdmin ? '设备管理' : '设备状态' }}</h1>
        <p>查看 Agent 在线状态与 Windows 打印机。</p>
      </div>
      <div class="management-actions">
        <a-button :loading="refreshing" @click="refresh()">
          <template #icon><IconRefresh /></template>刷新
        </a-button>
        <a-button v-if="isAdmin" type="primary" @click="showDialog({ kind: 'create' })">
          <template #icon><IconPlus /></template>添加设备
        </a-button>
      </div>
    </header>

    <a-card class="view-card management-card" :bordered="false">
      <a-alert v-if="error" class="management-feedback" type="error">{{ error }}</a-alert>
      <a-skeleton v-if="loading" animation><a-skeleton-line :rows="3" /></a-skeleton>
      <template v-else>
        <dl class="management-summary">
          <div><dt class="muted">设备总数</dt><dd>{{ devices.length }}</dd></div>
          <div><dt class="muted">在线</dt><dd>{{ onlineCount }}</dd></div>
          <div><dt class="muted">待配对</dt><dd>{{ unpairedCount }}</dd></div>
        </dl>
        <div v-if="devices.length" class="responsive-table" tabindex="0" aria-label="设备列表">
          <table class="management-table">
            <thead>
              <tr>
                <th scope="col">设备名称</th><th scope="col">Windows 打印机</th>
                <th scope="col">连接状态</th><th scope="col">最近连接</th>
                <th scope="col">操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="device in devices" :key="device.id">
                <td><strong>{{ device.name }}</strong><small v-if="device.version">Agent {{ device.version }}</small></td>
                <td>{{ device.printer || '—' }}</td>
                <td>
                  <a-tag v-if="device.online" color="green">在线</a-tag>
                  <a-tag v-else-if="device.paired" color="gray">离线</a-tag>
                  <a-tag v-else color="orange">待配对</a-tag>
                </td>
                <td>{{ dateLabel(device.last_seen) }}</td>
                <td>
                  <div class="management-actions">
                    <router-link v-if="device.paired" :to="{ path: '/print', query: { device: device.id } }">前往试打</router-link>
                    <template v-if="isAdmin">
                      <a-button type="text" size="small" @click="showDialog({ kind: 'renew', device })">
                        {{ device.paired ? '重新配对' : '生成配对码' }}
                      </a-button>
                      <a-button type="text" status="danger" size="small" @click="showDialog({ kind: 'revoke', device })">撤销</a-button>
                    </template>
                    <span v-else-if="!device.paired" class="muted">—</span>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
        <a-empty v-else-if="!error" class="management-empty">
          <template #image><IconDesktop /></template>
          {{ isAdmin ? '添加设备后，在 Windows 客户端完成配对。' : '当前账号暂无可用设备，请联系管理员。' }}
        </a-empty>
      </template>
    </a-card>

    <a-modal
      :visible="!!dialog" :title="dialogTitle" :width="'min(520px, calc(100vw - 32px))'"
      :mask-closable="false" :esc-to-close="!busy" :closable="!busy" @cancel="closeDialog"
    >
      <form id="manage-device-form" class="management-form" @submit.prevent="submitDialog">
        <template v-if="dialog?.kind === 'create'">
          <div class="management-field">
            <label for="manage-device-name">设备名称</label>
            <a-input v-model="deviceName" :max-length="80" :input-attrs="{ id: 'manage-device-name' }" placeholder="例如：前台小票机" />
          </div>
        </template>
        <p v-else-if="dialog?.kind === 'renew'">
          {{ dialog.device.paired
            ? `继续后「${dialog.device.name}」的旧客户端会断开，之前签发的客户端凭证会失效。排队任务会保留。`
            : `为「${dialog.device.name}」生成新的一次性配对码。此前的配对码将失效。` }}
        </p>
        <p v-else-if="dialog?.kind === 'revoke'">
          撤销「{{ dialog.device.name }}」会使客户端凭证失效，并取消尚未派发的任务。
        </p>
        <template v-else-if="dialog?.kind === 'credentials'">
          <p>在「{{ dialog.name }}」的 Windows 客户端中输入以下地址和配对码。</p>
          <div class="management-field">
            <label for="managed-server-address">服务器地址</label>
            <div class="management-copy">
              <input id="managed-server-address" :value="serverAddress" readonly>
              <a-button aria-label="复制服务器地址" @click="copyValue('managed-server-address')"><template #icon><IconCopy /></template>复制</a-button>
            </div>
          </div>
          <div class="management-field">
            <label for="managed-pair-code">一次性配对码</label>
            <div class="management-copy">
              <input id="managed-pair-code" :value="dialog.pairing.pairing_code" readonly>
              <a-button aria-label="复制配对码" @click="copyValue('managed-pair-code')"><template #icon><IconCopy /></template>复制</a-button>
            </div>
            <p class="muted">有效期至 {{ dateLabel(dialog.pairing.expires_at) }}，使用后立即失效。</p>
          </div>
          <details v-if="dialog.pairing.operator_key">
            <summary class="muted">旧版访问密钥</summary>
            <div class="management-field">
              <label for="managed-operator-key">旧版访问密钥</label>
              <div class="management-copy">
                <input id="managed-operator-key" :value="dialog.pairing.operator_key" readonly>
                <a-button aria-label="复制旧版访问密钥" @click="copyValue('managed-operator-key')"><template #icon><IconCopy /></template>复制</a-button>
              </div>
              <p class="muted">新用户通过「用户管理」创建账号并分配设备。旧版密钥关闭窗口后不会再次显示。</p>
            </div>
          </details>
          <p v-if="clipboardStatus" role="status">{{ clipboardStatus }}</p>
        </template>
        <a-alert v-if="dialogError" type="error">{{ dialogError }}</a-alert>
      </form>
      <template #footer>
        <a-button :disabled="busy" @click="closeDialog">{{ dialog?.kind === 'credentials' ? '完成' : '返回' }}</a-button>
        <a-button
          v-if="dialog && dialog.kind !== 'credentials'" type="primary" :loading="busy"
          :status="dialog.kind === 'revoke' ? 'danger' : 'normal'" @click="submitDialog"
        >{{ dialog.kind === 'revoke' ? '确认撤销' : '生成配对码' }}</a-button>
      </template>
    </a-modal>
  </section>
</template>
