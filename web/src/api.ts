/**
 * API 基础设施。fetch 封装：自动注入 token、401 时清理并跳转登录（登录页除外，
 * // 防止死循环刷新）；uploadWithProgress：基于 XHR 的上传进度回调；
 * // 以及大小 / 时长 / 时间的展示格式化工具。
 */
const TOKEN_KEY = 'token'

export function getToken() { return localStorage.getItem(TOKEN_KEY) }
export function setToken(t: string) { localStorage.setItem(TOKEN_KEY, t) }
export function clearToken() { localStorage.removeItem(TOKEN_KEY) }

export class ApiError extends Error {
  status: number
  constructor(status: number, message: string) { super(message); this.status = status }
}

async function request(path: string, options: RequestInit = {}): Promise<any> {
  const headers: Record<string, string> = { ...(options.headers as any) }
  const token = getToken()
  if (token) headers['Authorization'] = `Bearer ${token}`
  if (options.body && typeof options.body === 'string') headers['Content-Type'] = 'application/json'
  const resp = await fetch(`/api${path}`, { ...options, headers })
  if (resp.status === 401) {
    clearToken()
    if (location.pathname !== '/login') location.href = '/login'
    throw new ApiError(401, '未登录')
  }
  const data = resp.headers.get('content-type')?.includes('json') ? await resp.json() : await resp.blob()
  if (!resp.ok) throw new ApiError(resp.status, (data as any)?.error || `请求失败 (${resp.status})`)
  return data
}

export const api = {
  get: (p: string) => request(p),
  post: (p: string, body?: any) => request(p, { method: 'POST', body: body ? JSON.stringify(body) : undefined }),
  put: (p: string, body?: any) => request(p, { method: 'PUT', body: body ? JSON.stringify(body) : undefined }),
  patch: (p: string, body?: any) => request(p, { method: 'PATCH', body: body ? JSON.stringify(body) : undefined }),
  del: (p: string) => request(p, { method: 'DELETE' }),
}

/** 带进度的上传；返回 promise，onProgress 收到 0-100 */
export function uploadWithProgress(
  path: string,
  form: FormData,
  onProgress: (p: number) => void,
): Promise<any> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', `/api${path}`)
    const token = getToken()
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`)
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100)) }
    xhr.onload = () => {
      try {
        const data = JSON.parse(xhr.responseText)
        if (xhr.status >= 200 && xhr.status < 300) resolve(data)
        else reject(new ApiError(xhr.status, data.error || '上传失败'))
      } catch { reject(new ApiError(xhr.status, '上传失败')) }
    }
    xhr.onerror = () => reject(new ApiError(0, '网络错误'))
    xhr.send(form)
  })
}

export function fmtSize(bytes: number | null): string {
  if (bytes == null) return '-'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`
}

export function fmtDuration(secs: number | null): string {
  if (secs == null) return '-'
  const s = Math.round(secs)
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`
}

export function fmtTime(ts: number | null): string {
  if (!ts) return '-'
  return new Date(ts).toLocaleString('zh-CN', { hour12: false })
}
