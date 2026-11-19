import { onMounted, onUnmounted, ref, shallowRef } from 'vue'

const timestamp = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' })

export function dateLabel(value: number | null | undefined) {
  return typeof value === 'number' && Number.isFinite(value) ? timestamp.format(value) : '—'
}

export function errorMessage(error: unknown, fallback = '请求失败，请重试。') {
  return error instanceof Error && error.message ? error.message : fallback
}

export function useManagementResource<T>(initial: T, load: (signal: AbortSignal) => Promise<T>, interval = 0) {
  const data = shallowRef(initial)
  const error = ref('')
  const loading = ref(true)
  const refreshing = ref(false)
  let active: AbortController | undefined
  let timer: number | undefined
  let mounted = false

  async function refresh({ silent = false } = {}) {
    if (!mounted || (silent && active)) return
    active?.abort()
    const request = new AbortController()
    active = request
    refreshing.value = !silent
    try {
      const result = await load(request.signal)
      if (!request.signal.aborted) {
        data.value = result
        error.value = ''
      }
    } catch (failure) {
      if (!request.signal.aborted) error.value = errorMessage(failure)
    } finally {
      if (active === request) {
        active = undefined
        loading.value = false
        refreshing.value = false
      }
    }
  }

  function refreshVisible() {
    if (!document.hidden) void refresh({ silent: true })
  }

  onMounted(() => {
    mounted = true
    void refresh()
    if (interval > 0) {
      timer = window.setInterval(refreshVisible, interval)
      document.addEventListener('visibilitychange', refreshVisible)
    }
  })

  onUnmounted(() => {
    mounted = false
    active?.abort()
    window.clearInterval(timer)
    document.removeEventListener('visibilitychange', refreshVisible)
  })

  return { data, error, loading, refreshing, refresh }
}
