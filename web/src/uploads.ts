/**
 * 全局上传管理器（模块级单例）。
 * 负责：分片断点续传（断线/刷新可续）、并行上传（并发数管理员可配）、手动取消。
 * 因状态保存在模块作用域而非组件里，页面路由切换上传不中断；
 * 浏览器刷新后 File 引用丢失，通过 localStorage 里的会话描述符「重新选择文件」即可续传。
 */
import { reactive } from 'vue'
import { getToken } from './api'

export interface UploadTask {
  key: string
  file: File | null
  uploadId: string | null
  groupId: string | null
  name: string
  size: number
  lastModified: number
  totalChunks: number
  chunkSize: number
  done: number          // 已上传分片数
  doneIndexes: Set<number>  // 已上传分片序号，续传时跳过
  status: 'queued' | 'init' | 'uploading' | 'merging' | 'done' | 'error' | 'cancelled'
  error?: string
  controller?: AbortController
}

export const uploadState = reactive({
  tasks: [] as UploadTask[],
  concurrency: 2,
})

/** 上传完成后的刷新回调（主页列表挂载时设置） */
export let onUploadDone: (() => void) | null = null
export function setOnUploadDone(cb: (() => void) | null) { onUploadDone = cb }

const DESC_KEY = 'pending-upload-descriptors'

interface Descriptor { uploadId: string; name: string; size: number; lastModified: number; groupId: string | null }

function readDescriptors(): Descriptor[] {
  try { return JSON.parse(localStorage.getItem(DESC_KEY) || '[]') } catch { return [] }
}
function saveDescriptor(d: Descriptor) {
  const list = readDescriptors().filter((x) => x.uploadId !== d.uploadId)
  list.push(d)
  localStorage.setItem(DESC_KEY, JSON.stringify(list))
}
function removeDescriptor(uploadId: string) {
  localStorage.setItem(DESC_KEY, JSON.stringify(readDescriptors().filter((x) => x.uploadId !== uploadId)))
}

/** 浏览器刷新后遗留的可续传会话（需重新选择同名文件） */
export const recoverable = reactive<Descriptor[]>(readDescriptors())

function apiFetch(path: string, init: RequestInit = {}, signal?: AbortSignal): Promise<any> {
  // 注意合并而不是覆盖 headers：调用方可能自带 Content-Type（如 init 接口的 JSON）
  const headers: Record<string, string> = { Authorization: `Bearer ${getToken() || ''}`, ...(init.headers as Record<string, string> || {}) }
  return fetch(`/api${path}`, { ...init, headers, signal }).then(async (r) => {
    const data = r.headers.get('content-type')?.includes('json') ? await r.json() : null
    if (!r.ok) throw new Error(data?.error || `请求失败 (${r.status})`)
    return data
  })
}

function runTask(task: UploadTask) {
  if (task.status === 'uploading') return
  const ctrl = new AbortController()
  task.controller = ctrl
  ;(async () => {
    try {
      // 1. 建立会话（续传任务跳过，uploadId 已存在）
      if (!task.uploadId) {
        task.status = 'init'
        const s = await apiFetch('/uploads/init', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: task.name, size: task.size, fileTime: task.lastModified || null, groupId: task.groupId }),
        }, ctrl.signal)
        task.uploadId = s.uploadId
        task.totalChunks = s.totalChunks
        task.chunkSize = s.chunkSize
        task.done = 0
        saveDescriptor({ uploadId: s.uploadId, name: task.name, size: task.size, lastModified: task.lastModified, groupId: task.groupId })
        recoverable.push(...readDescriptors().filter((d) => !recoverable.some((r) => r.uploadId === d.uploadId)))
      } else {
        // 续传：查询服务端已收到的分片，跳过它们
        const st = await apiFetch(`/uploads/${task.uploadId}/status`, {}, ctrl.signal)
        task.totalChunks = st.totalChunks
        task.chunkSize = st.chunkSize
        task.done = st.received.length
        task.doneIndexes = new Set<number>(st.received)
      }
      const file = task.file
      const uploadId = task.uploadId
      if (!file || !uploadId) throw new Error('文件引用已失效，请重新选择该文件续传')
      task.status = 'uploading'

      // 2. 逐片上传（任务内串行；任务间由调度器控制并行数）
      for (let i = 0; i < task.totalChunks; i++) {
        if (task.doneIndexes.has(i)) continue
        const chunk = file.slice(i * task.chunkSize, Math.min((i + 1) * task.chunkSize, task.size))
        // 显式指定 MIME：某些扩展名浏览器嗅不出类型，Blob 无类型时 fetch 不带 Content-Type
        const blob = new Blob([chunk], { type: 'application/octet-stream' })
        await apiFetch(`/uploads/${uploadId}/chunk?index=${i}`, { method: 'PUT', body: blob }, ctrl.signal)
        task.done++
      }

      // 3. 合并完成
      task.status = 'merging'
      await apiFetch(`/uploads/${uploadId}/complete`, { method: 'POST' }, ctrl.signal)
      task.status = 'done'
      removeDescriptor(uploadId)
      const idx = recoverable.findIndex((d) => d.uploadId === task.uploadId)
      if (idx >= 0) recoverable.splice(idx, 1)
      onUploadDone?.()
      setTimeout(() => removeTask(task), 5000)
    } catch (e: any) {
      if (e.name === 'AbortError') return // 手动取消，cancelTask 已处理状态
      task.status = 'error'
      task.error = e.message
    } finally {
      task.controller = undefined
      kick()
    }
  })()
}

function kick() {
  const uploading = uploadState.tasks.filter((t) => ['init', 'uploading', 'merging'].includes(t.status)).length
  if (uploading >= uploadState.concurrency) return
  const next = uploadState.tasks.find((t) => t.status === 'queued' || t.status === 'error' && false)
  if (next) runTask(next)
}

export async function loadConfig() {
  try {
    const { concurrency } = await apiFetch('/uploads/config')
    uploadState.concurrency = concurrency
  } catch { /* 保持默认 */ }
}

export function enqueueFiles(files: File[], groupId: string | null) {
  for (const f of files) {
    const task: UploadTask = {
      key: `${f.name}-${f.size}-${f.lastModified}-${Math.random().toString(36).slice(2, 8)}`,
      file: f, uploadId: null, groupId,
      name: f.name, size: f.size, lastModified: f.lastModified,
      totalChunks: 0, chunkSize: 4 * 1024 * 1024, done: 0, doneIndexes: new Set(), status: 'queued',
    }
    task.doneIndexes = new Set()
    uploadState.tasks.push(task)
  }
  // 启动尽可能多的任务直至达到并发上限
  let uploading = uploadState.tasks.filter((t) => ['init', 'uploading', 'merging'].includes(t.status)).length
  for (const t of uploadState.tasks.filter((x) => x.status === 'queued')) {
    if (uploading >= uploadState.concurrency) break
    uploading++
    runTask(t)
  }
}

/** 手动取消当前上传：中止请求并通知服务端清理临时分片 */
export async function cancelTask(task: UploadTask) {
  task.controller?.abort()
  if (task.uploadId) {
    try { await apiFetch(`/uploads/${task.uploadId}`, { method: 'DELETE' }) } catch { /* ignore */ }
    removeDescriptor(task.uploadId)
    const idx = recoverable.findIndex((d) => d.uploadId === task.uploadId)
    if (idx >= 0) recoverable.splice(idx, 1)
  }
  task.status = 'cancelled'
  removeTask(task)
}

/** 失败后继续：分片服务端已保存，重跑只会补传缺失的片 */
export function retryTask(task: UploadTask) {
  task.error = undefined
  runTask(task)
}

/** 刷新页面后重新选择同名文件以续传 */
export function resumeWithFile(file: File, desc: Descriptor): string | null {
  if (file.size !== desc.size) return `文件大小不一致（${file.name}），无法续传`
  const task: UploadTask = {
    key: `${desc.uploadId}-${Math.random().toString(36).slice(2, 8)}`,
    file, uploadId: desc.uploadId, groupId: desc.groupId,
    name: desc.name, size: desc.size, lastModified: desc.lastModified,
    totalChunks: 0, chunkSize: 4 * 1024 * 1024, done: 0, doneIndexes: new Set(), status: 'queued',
  }
  task.doneIndexes = new Set()
  uploadState.tasks.push(task)
  runTask(task)
  return null
}

function removeTask(task: UploadTask) {
  uploadState.tasks.splice(uploadState.tasks.indexOf(task), 1)
}
