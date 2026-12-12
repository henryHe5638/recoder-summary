/**
 * AI 对话全局状态（右侧抽屉）。
 * // 会话持久化在 localStorage：多个历史会话，每个会话绑定自己的录音选择与消息记录；
 * // openChat(recordingId?) 可从任意页面唤起抽屉，传入录音 id 时带入该录音上下文；
 * // 发送消息走 /chat 接口，服务端把所选录音的逐字稿+总结注入上下文。
 */
import { reactive } from 'vue'
import { api } from './api'

export interface ChatMsg { role: 'user' | 'assistant'; content: string }
export interface ChatSession {
  id: string
  title: string           // 取首条用户消息的前 20 字
  recordingIds: string[]
  messages: ChatMsg[]
  updatedAt: number
}

const STORE_KEY = 'chat-sessions-v1'

interface ChatState {
  open: boolean
  sessions: ChatSession[]
  activeId: string | null
  sending: boolean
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
  error: '',
  showHistory: false,
})

function persist() {
  localStorage.setItem(STORE_KEY, JSON.stringify(chatState.sessions.slice(0, 50))) // 最多保留 50 个会话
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
}

/** 唤起对话抽屉；传入录音 id 时带入该录音作为上下文 */
export function openChat(recordingId?: string) {
  chatState.open = true
  chatState.error = ''
  if (recordingId) {
    const cur = activeSession()
    if (cur && cur.recordingIds.includes(recordingId)) return // 当前会话已包含，直接继续
    // 找最近一个只含该录音的空会话复用，否则新建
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

/** 修改当前会话的录音选择（有消息时改动相当于换上下文，保留消息但提示由用户自行把握） */
export function setSessionRecordings(ids: string[]) {
  const s = activeSession()
  if (!s) return
  s.recordingIds = ids
  s.updatedAt = Date.now()
  persist()
}

export async function sendChatMessage(content: string) {
  const s = activeSession()
  if (!s || chatState.sending) return
  if (!s.recordingIds.length) { chatState.error = '请先选择至少一条录音作为对话上下文'; return }
  chatState.error = ''
  s.messages.push({ role: 'user', content })
  if (s.title === '新对话') s.title = content.slice(0, 20)
  s.updatedAt = Date.now()
  chatState.sending = true
  persist()
  try {
    const { reply } = await api.post('/chat', { recordingIds: s.recordingIds, messages: s.messages })
    s.messages.push({ role: 'assistant', content: reply })
  } catch (e: any) {
    chatState.error = e.message
    s.messages.pop() // 失败撤回用户消息，便于重试
  } finally {
    chatState.sending = false
    s.updatedAt = Date.now()
    persist()
  }
}
