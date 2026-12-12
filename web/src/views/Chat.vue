<!--
  AI 对话页：左侧多选录音作为上下文（可搜索），右侧多轮对话。
  // 助手消息渲染 Markdown；选择变化时开启新对话；状态存 localStorage，刷新不丢。
-->
<script setup lang="ts">
import { ref, computed, onMounted, nextTick, watch } from 'vue'
import { marked } from 'marked'
import DOMPurify from 'dompurify'
import { api, fmtDuration, fmtSize } from '../api'

interface Rec {
  id: string; title: string; duration: number | null; size: number; status: string
}
interface Msg { role: 'user' | 'assistant'; content: string }

const STORE_KEY = 'chat-state'

const recordings = ref<Rec[]>([])
const keyword = ref('')
const selected = ref<string[]>([])
const messages = ref<Msg[]>([])
const input = ref('')
const sending = ref(false)
const error = ref('')
const msgList = ref<HTMLElement | null>(null)

const selectedRecs = computed(() => recordings.value.filter((r) => selected.value.includes(r.id)))

// 列表过滤：只显示已完成的录音，支持按标题模糊搜
const filteredRecs = computed(() => {
  const q = keyword.value.trim().toLowerCase()
  const list = recordings.value.filter((r) => r.status === 'done')
  if (!q) return list
  return list.filter((r) => q.split('').every((ch) => r.title.toLowerCase().includes(ch)))
})

function toggle(id: string) {
  const i = selected.value.indexOf(id)
  if (i >= 0) selected.value.splice(i, 1)
  else selected.value.push(id)
}

function renderMd(text: string): string {
  return DOMPurify.sanitize(marked.parse(text, { async: false }))
}

async function scrollBottom() {
  await nextTick()
  msgList.value?.scrollTo({ top: msgList.value.scrollHeight, behavior: 'smooth' })
}

async function send() {
  const content = input.value.trim()
  if (!content || sending.value) return
  if (!selected.value.length) { error.value = '请先在左侧选择至少一条录音'; return }
  error.value = ''
  messages.value.push({ role: 'user', content })
  input.value = ''
  sending.value = true
  scrollBottom()
  try {
    const { reply } = await api.post('/chat', { recordingIds: selected.value, messages: messages.value })
    messages.value.push({ role: 'assistant', content: reply })
  } catch (e: any) {
    error.value = e.message
    messages.value.pop() // 失败时撤回用户消息，便于重试
  } finally {
    sending.value = false
    scrollBottom()
  }
}

function clearChat() {
  if (!messages.value.length) return
  if (!confirm('清空当前对话记录？')) return
  messages.value = []
}

// 选择变化时提示开新对话（上下文变了，旧对话容易混淆）
watch(selected, () => {
  if (messages.value.length) messages.value = []
})

// 持久化：刷新不丢
watch([selected, messages], () => {
  localStorage.setItem(STORE_KEY, JSON.stringify({ ids: selected.value, messages: messages.value }))
}, { deep: true })

onMounted(async () => {
  recordings.value = (await api.get('/recordings?groupId=all&sort=time&order=desc')).recordings
  try {
    const saved = JSON.parse(localStorage.getItem(STORE_KEY) || '{}')
    if (Array.isArray(saved.ids)) selected.value = saved.ids.filter((id: string) => recordings.value.some((r) => r.id === id))
    if (Array.isArray(saved.messages)) messages.value = saved.messages
  } catch { /* ignore */ }
})
</script>

<template>
  <div class="page">
    <div class="chat-layout">
      <aside class="card chat-picker">
        <div class="section-head">
          <h3>选择录音</h3>
          <span class="muted">已选 {{ selected.length }}</span>
        </div>
        <input v-model="keyword" class="search" placeholder="模糊搜索标题…" />
        <div class="chat-rec-list">
          <p v-if="!filteredRecs.length" class="muted" style="margin: 10px 0">没有可用的录音（需处理完成）</p>
          <label v-for="r in filteredRecs" :key="r.id" class="chat-rec-item" :class="{ on: selected.includes(r.id) }">
            <input type="checkbox" :checked="selected.includes(r.id)" @change="toggle(r.id)" />
            <span class="chat-rec-main">
              <span class="chat-rec-title" :title="r.title">{{ r.title }}</span>
              <span class="muted">{{ fmtDuration(r.duration) }} · {{ fmtSize(r.size) }}</span>
            </span>
          </label>
        </div>
      </aside>

      <div class="card chat-main">
        <div class="section-head">
          <h3>AI 对话</h3>
          <button class="ghost small" :disabled="!messages.length" @click="clearChat">清空对话</button>
        </div>
        <div v-if="selectedRecs.length" class="chat-chips">
          <span v-for="r in selectedRecs" :key="r.id" class="badge tag" :title="r.title">📎 {{ r.title }}</span>
        </div>
        <p v-else class="muted" style="margin: 8px 0 0">先在左侧勾选要讨论的录音（可多选），AI 会基于这些录音的逐字稿和总结回答。</p>

        <div ref="msgList" class="chat-msgs">
          <p v-if="!messages.length" class="muted chat-empty">例如：「这几段录音里提到的风险点有哪些？」「对比一下两次会议的结论差异」</p>
          <div v-for="(m, i) in messages" :key="i" class="chat-msg" :class="m.role">
            <div class="chat-bubble">
              <div v-if="m.role === 'assistant'" class="markdown" v-html="renderMd(m.content)"></div>
              <template v-else>{{ m.content }}</template>
            </div>
          </div>
          <div v-if="sending" class="chat-msg assistant">
            <div class="chat-bubble muted">思考中…</div>
          </div>
        </div>
        <p v-if="error" class="error-text">{{ error }}</p>

        <div class="chat-input-row">
          <textarea
            v-model="input"
            rows="2"
            placeholder="输入问题，Enter 发送，Shift+Enter 换行"
            @keydown.enter.exact.prevent="send"
          ></textarea>
          <button :disabled="sending || !input.trim()" @click="send">{{ sending ? '…' : '发送' }}</button>
        </div>
      </div>
    </div>
  </div>
</template>
