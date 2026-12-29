/** AI 对话全局状态：服务端跨设备保存，localStorage 作为本地缓存，回答通过 SSE 增量接收。 */
import { reactive } from 'vue'
import { api, clearToken, getToken } from './api'

export interface ChatMsg { role: 'user' | 'assistant'; content: string; reasoning?: string }
export interface ChatSession {
  id: string
  title: string
  recordingIds: string[]
  messages: ChatMsg[]
  updatedAt: number
}

const STORE_KEY = 'chat-sessions-v1'
const OWNER_KEY = 'chat-sessions-owner-v1'

function tokenUserId(): string {
  try {
    const part = (getToken() || '').split('.')[1].replace(/-/g, '+').replace(/_/g, '/')
    return JSON.parse(atob(part)).id || ''
  } catch { return '' }
}

interface ChatState {
  open: boolean
  sessions: ChatSession[]
  activeId: string | null
  sending: boolean
  status: string
  error: string
  showHistory: boolean
}

function loadSessions(): ChatSession[] {
  try { return JSON.parse(localStorage.getItem(STORE_KEY) || '[]') } catch { return [] }
}

export const chatState = reactive<ChatState>({
  open: false,
  sessions: loadSessions(),
  activeId: null,
  sending: false,
  status: '',
  error: '',
  showHistory: false,
})

function persist() {
  localStorage.setItem(STORE_KEY, JSON.stringify(chatState.sessions.slice(0, 50)))
}

const saveChains = new Map<string, Promise<void>>()

function saveSession(session: ChatSession): Promise<void> {
  const snapshot: ChatSession = JSON.parse(JSON.stringify(session))
  const previous = saveChains.get(session.id) || Promise.resolve()
  const current = previous.catch(() => {}).then(() => api.put(`/chat/sessions/${encodeURIComponent(snapshot.id)}`, snapshot))
    .then(() => {}).catch(() => {})
  saveChains.set(session.id, current)
  return current
}

let syncing: Promise<void> | null = null

export function syncChatSessions(): Promise<void> {
  if (syncing) return syncing
  syncing = (async () => {
    const userId = tokenUserId()
    const owner = localStorage.getItem(OWNER_KEY)
    if (owner && userId && owner !== userId) {
      chatState.sessions.splice(0)
      chatState.activeId = null
      persist()
    }
    if (userId) localStorage.setItem(OWNER_KEY, userId)
    const { sessions: remote } = await api.get('/chat/sessions') as { sessions: ChatSession[] }
    const local = [...chatState.sessions]
    const remoteById = new Map(remote.map((session) => [session.id, session]))
    for (const session of local) {
      const existing = remoteById.get(session.id)
      if (!existing || session.updatedAt > existing.updatedAt) await saveSession(session)
    }
    const merged = new Map<string, ChatSession>(remote.map((session) => [session.id, session]))
    for (const session of local) {
      const existing = merged.get(session.id)
      if (!existing || session.updatedAt >= existing.updatedAt) merged.set(session.id, session)
    }
    chatState.sessions.splice(0, chatState.sessions.length,
      ...[...merged.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 50))
    persist()
  })().catch(() => {}).finally(() => { syncing = null })
  return syncing
}

export function activeSession(): ChatSession | null {
  return chatState.sessions.find((s) => s.id === chatState.activeId) || null
}

export function newSession(recordingIds: string[] = []): ChatSession {
  const s: ChatSession = {
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    title: '新对话',
    recordingIds,
    messages: [],
    updatedAt: Date.now(),
  }
  chatState.sessions.unshift(s)
  chatState.activeId = s.id
  chatState.showHistory = false
  persist()
  saveSession(s)
  return s
}

export function selectSession(id: string) {
  chatState.activeId = id
  chatState.showHistory = false
  chatState.error = ''
}

export function removeSession(id: string) {
  const i = chatState.sessions.findIndex((s) => s.id === id)
  if (i >= 0) chatState.sessions.splice(i, 1)
  if (chatState.activeId === id) chatState.activeId = chatState.sessions[0]?.id || null
  persist()
  api.del(`/chat/sessions/${encodeURIComponent(id)}`).catch(() => {})
}

export function openChat(recordingId?: string) {
  chatState.open = true
  chatState.error = ''
  if (recordingId) {
    const cur = activeSession()
    if (cur && cur.recordingIds.includes(recordingId)) return
    const reuse = chatState.sessions.find(
      (s) => !s.messages.length && s.recordingIds.length === 1 && s.recordingIds[0] === recordingId,
    )
    if (reuse) chatState.activeId = reuse.id
    else newSession([recordingId])
  } else if (!chatState.activeId) {
    newSession([])
  }
}

export function closeChat() {
  chatState.open = false
}

export function setSessionRecordings(ids: string[]) {
  const s = activeSession()
  if (!s) return
  s.recordingIds = ids
  s.updatedAt = Date.now()
  persist()
  saveSession(s)
}

async function requestReply(s: ChatSession) {
  if (chatState.sending || !s.recordingIds.length || s.messages.at(-1)?.role !== 'user') return
  chatState.error = ''
  s.updatedAt = Date.now()
  chatState.sending = true
  chatState.status = '正在连接模型…'
  persist()

  let assistant: ChatMsg | null = null
  try {
    const resp = await fetch('/api/chat', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${getToken() || ''}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify({ recordingIds: s.recordingIds, messages: s.messages }),
    })
    if (resp.status === 401) {
      clearToken()
      if (location.pathname !== '/login') location.href = '/login'
      throw new Error('未登录')
    }
    if (!resp.ok) {
      const data = await resp.json().catch(() => ({}))
      throw new Error(data.error || `请求失败 (${resp.status})`)
    }
    if (!resp.body) throw new Error('浏览器不支持流式响应')

    assistant = { role: 'assistant', content: '', reasoning: '' }
    s.messages.push(assistant)
    const reader = resp.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    let done = false

    while (!done) {
      const { value, done: finished } = await reader.read()
      buffer += decoder.decode(value, { stream: !finished })
      const frames = buffer.split(/\r?\n\r?\n/)
      buffer = frames.pop() || ''
      for (const frame of frames) {
        const line = frame.split(/\r?\n/).find((item) => item.startsWith('data:'))
        if (!line) continue
        const event = JSON.parse(line.slice(5).trim())
        if (event.type === 'content') assistant.content += event.delta || ''
        else if (event.type === 'reasoning') assistant.reasoning = (assistant.reasoning || '') + (event.delta || '')
        else if (event.type === 'status') chatState.status = event.message
        else if (event.type === 'error') throw new Error(event.error || '对话失败')
        else if (event.type === 'done') done = true
      }
    }
  } catch (e: any) {
    chatState.error = e.message
    if (assistant && (assistant.content || assistant.reasoning)) assistant.content += '\n\n（回答已中断）'
    else if (assistant) s.messages.pop()
  } finally {
    chatState.sending = false
    chatState.status = ''
    s.updatedAt = Date.now()
    persist()
    saveSession(s)
  }
}

export async function sendChatMessage(content: string) {
  const s = activeSession()
  if (!s || chatState.sending) return
  if (!s.recordingIds.length) { chatState.error = '请先选择至少一条录音作为对话上下文'; return }
  s.messages.push({ role: 'user', content })
  if (s.title === '新对话') s.title = content.slice(0, 20)
  await requestReply(s)
}

export async function editChatMessage(index: number, content: string) {
  const s = activeSession()
  const message = s?.messages[index]
  if (!s || !message || message.role !== 'user' || !content.trim() || chatState.sending) return
  message.content = content.trim()
  s.messages.splice(index + 1)
  if (index === 0) s.title = message.content.slice(0, 20)
  await requestReply(s)
}

export async function regenerateChatMessage(index: number) {
  const s = activeSession()
  if (!s || s.messages[index]?.role !== 'assistant' || chatState.sending) return
  if (!s.messages.slice(0, index).some((message) => message.role === 'user')) return
  s.messages.splice(index)
  await requestReply(s)
}

export function rollbackChatMessage(index: number): string {
  const s = activeSession()
  if (!s || chatState.sending || index < 0 || index >= s.messages.length) return ''
  const content = s.messages[index].role === 'user' ? s.messages[index].content : ''
  s.messages.splice(index)
  s.updatedAt = Date.now()
  persist()
  saveSession(s)
  return content
}
