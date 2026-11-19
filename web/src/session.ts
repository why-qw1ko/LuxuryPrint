import { readonly, ref, shallowRef } from 'vue'
import { ApiError, http, SESSION_EXPIRED, type Session } from './api'

type Credentials = { username: string; password: string } | { secret: string }

const session = shallowRef<Session | null>(null)
const sessionError = ref('')
let initialized = false
let pending: Promise<void> | undefined

window.addEventListener(SESSION_EXPIRED, () => {
  if (!session.value) return
  sessionError.value = '登录已失效，请重新登录。'
  session.value = null
})

export function ensureSession(): Promise<void> {
  if (initialized) return Promise.resolve()
  return pending ??= (async () => {
    try {
      session.value = await http<Session>('/api/session')
      sessionError.value = ''
      initialized = true
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        initialized = true
      } else {
        sessionError.value = error instanceof Error ? error.message : '读取登录状态失败。'
      }
    } finally {
      pending = undefined
    }
  })()
}

async function login(credentials: Credentials) {
  session.value = await http<Session>('/api/session', { method: 'POST', body: credentials })
  sessionError.value = ''
  initialized = true
}

async function logout() {
  await http('/api/session', { method: 'DELETE' })
  sessionError.value = ''
  session.value = null
}

export function useSession() {
  return { session: readonly(session), sessionError: readonly(sessionError), login, logout }
}
