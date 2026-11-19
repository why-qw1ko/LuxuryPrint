export type Session =
  | { role: 'admin' }
  | { role: 'user'; user_id: string; username: string }
  | { role: 'operator'; device_id: string }

export interface Device {
  id: string
  name: string
  printer: string
  version: string
  online: boolean
  paired: boolean
  created_at: number
  last_seen: number | null
}

export interface User {
  id: string
  username: string
  device_ids: string[]
  created_at: number
}

export type JobStatus = 'queued' | 'sent' | 'acked' | 'error' | 'timed_out' | 'uncertain' | 'cancelled'
export type JobPriority = 'normal' | 'urgent'

export interface Job {
  id: string
  device_id: string
  device_name: string
  kind: 'text' | 'bitmap' | 'raw'
  created_at: number
  status: JobStatus
  priority: JobPriority
  attempts: number
  updated_at: number
  error: string | null
  owner_id?: string | null
  owner_username?: string | null
}

export interface TemplateInput {
  name: string
  text: string
  image_data?: string | null
  width: 384 | 576
  threshold: number
}

export interface TemplateSummary extends Omit<TemplateInput, 'image_data'> {
  id: string
  has_image: boolean
  created_at: number
  updated_at: number
}

export interface PrintTemplate extends TemplateSummary {
  image_data: string | null
}

export class ApiError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.name = 'ApiError'
    this.status = status
  }
}

export const SESSION_EXPIRED = 'print-session-expired'

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE'
  body?: object
  idempotencyKey?: string
  signal?: AbortSignal
}

export async function http<T>(path: string, { method = 'GET', body, idempotencyKey, signal }: RequestOptions = {}): Promise<T> {
  const headers = new Headers()
  if (body) headers.set('Content-Type', 'application/json')
  if (idempotencyKey) headers.set('Idempotency-Key', idempotencyKey)
  let response: Response
  try {
    response = await fetch(path, {
      method,
      cache: 'no-store',
      credentials: 'same-origin',
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal,
    })
  } catch (error) {
    if (signal?.aborted) throw error
    throw new ApiError('无法连接服务，请检查网络后重试。', 0)
  }
  const payload: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    if (response.status === 401 && path !== '/api/session') window.dispatchEvent(new Event(SESSION_EXPIRED))
    const message = payload && typeof payload === 'object' && 'error' in payload && typeof payload.error === 'string'
      ? payload.error : '请求失败，请稍后重试。'
    throw new ApiError(message, response.status)
  }
  return payload as T
}
