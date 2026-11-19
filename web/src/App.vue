<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { RouterLink, RouterView, useRoute, useRouter } from 'vue-router'
import zhCN from '@arco-design/web-vue/es/locale/lang/zh-cn'
import { IconDesktop, IconDownload, IconExport, IconFile, IconHistory, IconPrinter, IconSettings, IconUserGroup } from '@arco-design/web-vue/es/icon'
import { appearance, resetAccent } from './appearance'
import { useSession } from './session'

const route = useRoute()
const router = useRouter()
const { session, logout } = useSession()
const main = ref<HTMLElement>()
const canDownload = ref(false)
const logoutError = ref('')
const signingOut = ref(false)
const pages = [
  { to: '/print', label: '创建任务', icon: IconPrinter },
  { to: '/templates', label: '打印模板', icon: IconFile, templates: true },
  { to: '/devices', label: '设备状态', icon: IconDesktop },
  { to: '/jobs', label: '任务历史', icon: IconHistory },
  { to: '/users', label: '用户管理', icon: IconUserGroup, admin: true },
]
const visiblePages = computed(() => pages.filter((page) =>
  (!page.admin || session.value?.role === 'admin') && (!page.templates || session.value?.role !== 'operator'),
))
const identity = computed(() => {
  if (session.value?.role === 'admin') return '管理员'
  if (session.value?.role === 'user') return session.value.username
  return '设备访问'
})

onMounted(async () => {
  try {
    const response = await fetch('/download/PrintAgent.exe', { method: 'HEAD', cache: 'no-store' })
    canDownload.value = response.ok
  } catch {
    canDownload.value = false
  }
})

watch(session, (current, previous) => {
  if (current || !previous || !route.meta.auth) return
  void router.replace({ name: 'login', query: signingOut.value ? {} : { redirect: route.fullPath } })
})

async function signOut() {
  signingOut.value = true
  logoutError.value = ''
  try {
    await logout()
    await router.replace({ name: 'login' })
  } catch (error) {
    logoutError.value = error instanceof Error ? error.message : '退出失败，请重试。'
  } finally {
    signingOut.value = false
  }
}
</script>

<template>
  <a-config-provider :locale="zhCN">
    <a class="skip-link" href="#main" @click.prevent="main?.focus()">跳至主要内容</a>
    <header class="app-header">
      <RouterLink class="app-brand" :to="session ? '/print' : '/login'">
        <span class="brand-icon"><IconPrinter aria-hidden="true" /></span>
        <span>远程打印</span>
      </RouterLink>
      <div class="header-actions">
        <a-button v-if="canDownload" href="/download/PrintAgent.exe" download type="text" aria-label="下载客户端">
          <template #icon><IconDownload /></template><span class="compact-label">下载客户端</span>
        </a-button>
        <a-popover position="br" trigger="click">
          <a-button type="text" aria-label="外观设置">
            <template #icon><IconSettings /></template><span class="compact-label">外观</span>
          </a-button>
          <template #content>
            <div class="appearance-panel">
              <div class="field-stack"><span id="theme-label">显示模式</span>
                <a-radio-group v-model="appearance.theme" type="button" aria-labelledby="theme-label">
                  <a-radio value="system">跟随系统</a-radio><a-radio value="light">浅色</a-radio><a-radio value="dark">深色</a-radio>
                </a-radio-group>
              </div>
              <label class="accent-picker"><span>主题色</span><span><input v-model="appearance.accent" type="color"><code>{{ appearance.accent.toUpperCase() }}</code></span></label>
              <a-button size="small" @click="resetAccent">恢复默认配色</a-button>
            </div>
          </template>
        </a-popover>
        <a-button v-if="session" type="text" aria-label="退出登录" :loading="signingOut" @click="signOut">
          <template #icon><IconExport /></template><span class="compact-label">退出</span>
        </a-button>
      </div>
    </header>
    <div :class="{ 'workspace-layout': session }">
      <aside v-if="session" class="app-sidebar">
        <nav aria-label="工作台导航" class="workspace-nav">
          <RouterLink v-for="page in visiblePages" :key="page.to" :to="page.to" class="workspace-link"
            :class="{ active: route.path === page.to || route.path.startsWith(`${page.to}/`) }"
            :aria-current="route.path === page.to || route.path.startsWith(`${page.to}/`) ? 'page' : undefined">
            <component :is="page.icon" aria-hidden="true" />{{ page.label }}
          </RouterLink>
        </nav>
        <div class="sidebar-identity"><span class="identity-icon"><IconUserGroup aria-hidden="true" /></span><span>{{ identity }}</span></div>
      </aside>
      <main id="main" ref="main" tabindex="-1" :class="session ? 'page-content' : 'public-content'">
        <a-alert v-if="logoutError" type="error" class="page-alert">{{ logoutError }}</a-alert>
        <RouterView />
      </main>
    </div>
  </a-config-provider>
</template>
