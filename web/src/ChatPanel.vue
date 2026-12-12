<!--
  AI 对话右侧抽屉：全局可用（顶栏唤起），详情页可一键带入当前录音。
  // 支持历史会话列表、会话内录音多选（可搜索）、Markdown 渲染，状态存 localStorage。
-->
<script setup lang="ts">
import { ref, computed, onMounted, nextTick, watch } from 'vue'
import { marked } from 'marked'
import DOMPurify from 'dompurify'
import { api, fmtTime, getToken } from './api'
import {
  chatState, activeSession, newSession, selectSession, removeSession,
  closeChat, setSessionRecordings, sendChatMessage,
} from './chat'

interface Rec { id: string; title: string; status: string; group_id: string | null }
interface Group { id: string; name: string }

const recordings = ref<Rec[]>([])
const groups = ref<Group[]>([])
const groupFilter = ref('all') // 'all' | 'none' | 分组 id
const keyword = ref('')
const input = ref('')
const pickerOpen = ref(false)
const msgList = ref<HTMLElement | null>(null)

const session = computed(() => activeSession())

// 已选录音的标题（列表可能未加载时退化为 id）
const selectedTitles = computed(() =>
  (session.value?.recordingIds || []).map((id) => ({
    id,
    title: recordings.value.find((r) => r.id === id)?.title || id.slice(0, 8),
  })),
)

// 历史列表只显示有实际对话的会话（空会话不打扰）
const historySessions = computed(() => chatState.sessions.filter((s) => s.messages.length > 0))

// 录音选择列表：已完成的，按分组过滤 + 标题模糊搜
const filteredRecs = computed(() => {
  const q = keyword.value.trim().toLowerCase()
  let list = recordings.value.filter((r) => r.status === 'done')
  if (groupFilter.value === 'none') list = list.filter((r) => !r.group_id)
  else if (groupFilter.value !== 'all') list = list.filter((r) => r.group_id === groupFilter.value)
  if (!q) return list
  return list.filter((r) => q.split('').every((ch) => r.title.toLowerCase().includes(ch)))
})

// 当前筛选结果是否已全部选中 → 按钮切换为「取消选择」
const allFilteredSelected = computed(() =>
  filteredRecs.value.length > 0 &&
  filteredRecs.value.every((r) => session.value?.recordingIds.includes(r.id)),
)

// 全选当前筛选结果（追加，不覆盖已选）；已全选时改为取消这些选择
function toggleAllFiltered() {
  const ids = new Set(session.value?.recordingIds || [])
  if (allFilteredSelected.value) {
    for (const r of filteredRecs.value) ids.delete(r.id)
  } else {
    for (const r of filteredRecs.value) ids.add(r.id)
  }
  setSessionRecordings([...ids])
}

// 抽屉打开时刷新录音/分组列表；切换用户（token 变化）后强制重载并清掉不属于当前用户的选择
let loadedToken: string | null = null
async function reloadData(force = false) {
  const token = getToken()
  if (!force && token === loadedToken && recordings.value.length) return
  loadedToken = token
  recordings.value = (await api.get('/recordings?groupId=all&sort=time&order=desc')).recordings
  groups.value = (await api.get('/groups')).groups
  // 清掉会话里已不属于当前用户（或已删除）的录音选择
  const valid = new Set(recordings.value.map((r) => r.id))
  for (const s of chatState.sessions) {
    s.recordingIds = s.recordingIds.filter((id) => valid.has(id))
  }
}

watch(() => chatState.open, (open) => {
  if (open) reloadData()
})

function toggleRec(id: string) {
  const ids = [...(session.value?.recordingIds || [])]
  const i = ids.indexOf(id)
  if (i >= 0) ids.splice(i, 1)
  else ids.push(id)
  setSessionRecordings(ids)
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
  if (!content || chatState.sending) return
  input.value = ''
  await sendChatMessage(content)
  scrollBottom()
}

watch(() => session.value?.messages.length, scrollBottom)
watch(() => chatState.sending, scrollBottom)

onMounted(() => reloadData())
</script>

<template>
  <div v-if="chatState.open" class="chat-mask" @click="closeChat"></div>
  <aside class="chat-drawer" :class="{ open: chatState.open }">
    <div class="chat-drawer-head">
      <button class="ghost small" title="历史会话" @click="chatState.showHistory = !chatState.showHistory">☰</button>
      <strong>AI 对话</strong>
      <button class="ghost small" title="新对话" @click="newSession([])">＋</button>
      <button class="ghost small" title="关闭" @click="closeChat">✕</button>
    </div>

    <!-- 历史会话列表（只显示有实际对话的） -->
    <div v-if="chatState.showHistory" class="chat-history">
      <p v-if="!historySessions.length" class="muted" style="margin: 12px">暂无历史会话</p>
      <div
        v-for="s in historySessions"
        :key="s.id"
        class="chat-history-item"
        :class="{ on: s.id === chatState.activeId }"
        @click="selectSession(s.id)"
      >
        <div class="chat-history-main">
          <span class="chat-history-title" :title="s.title">{{ s.title }}</span>
          <span class="muted">{{ fmtTime(s.updatedAt) }} · {{ s.messages.length }} 条 · {{ s.recordingIds.length }} 个录音</span>
        </div>
        <span class="chat-history-del" title="删除会话" @click.stop="removeSession(s.id)">×</span>
      </div>
    </div>

    <template v-else>
      <!-- 当前会话的录音上下文 -->
      <div class="chat-context">
        <div class="chat-context-head">
          <span class="muted">上下文（{{ session?.recordingIds.length || 0 }} 个录音）</span>
          <button class="ghost small" @click="pickerOpen = !pickerOpen">{{ pickerOpen ? '收起' : '选择' }}</button>
        </div>
        <div v-if="selectedTitles.length" class="chat-chips">
          <span v-for="t in selectedTitles" :key="t.id" class="badge tag" :title="t.title">📎 {{ t.title }}</span>
        </div>
        <div v-if="pickerOpen" class="chat-picker-box">
          <div class="row" style="gap: 6px">
            <select v-model="groupFilter" style="flex: 1; min-width: 0">
              <option value="all">全部分组</option>
              <option value="none">未分组</option>
              <option v-for="g in groups" :key="g.id" :value="g.id">{{ g.name }}</option>
            </select>
            <button class="ghost small" :disabled="!filteredRecs.length" :title="allFilteredSelected ? '把当前筛选结果从上下文移除' : '把当前筛选结果全部加入上下文'" @click="toggleAllFiltered">
              {{ allFilteredSelected ? '取消选择' : '全选' }}
            </button>
          </div>
          <input v-model="keyword" class="search" placeholder="模糊搜索标题…" style="margin-top: 6px" />
          <div class="chat-picker-list">
            <label v-for="r in filteredRecs" :key="r.id" class="chat-rec-item" :class="{ on: session?.recordingIds.includes(r.id) }">
              <input type="checkbox" :checked="session?.recordingIds.includes(r.id)" @change="toggleRec(r.id)" />
              <span class="chat-rec-title" :title="r.title">{{ r.title }}</span>
            </label>
            <p v-if="!filteredRecs.length" class="muted" style="margin: 8px 0">无匹配录音</p>
          </div>
        </div>
      </div>

      <!-- 消息区 -->
      <div ref="msgList" class="chat-msgs">
        <p v-if="!session?.messages.length" class="muted chat-empty">
          基于所选录音的逐字稿和总结对话。例如：<br>
          「这几段录音提到的风险点有哪些？」<br>
          「对比一下两次会议的结论差异」
        </p>
        <div v-for="(m, i) in session?.messages || []" :key="i" class="chat-msg" :class="m.role">
          <span v-if="m.role === 'assistant'" class="chat-avatar">✨</span>
          <div class="chat-bubble">
            <div v-if="m.role === 'assistant'" class="markdown" v-html="renderMd(m.content)"></div>
            <template v-else>{{ m.content }}</template>
          </div>
        </div>
        <div v-if="chatState.sending" class="chat-msg assistant">
          <span class="chat-avatar">✨</span>
          <div class="chat-bubble chat-typing">
            <span class="typing-dot"></span>
            <span class="typing-dot"></span>
            <span class="typing-dot"></span>
            <span class="typing-text">AI 正在思考…</span>
          </div>
        </div>
      </div>
      <p v-if="chatState.error" class="error-text" style="margin: 4px 12px">{{ chatState.error }}</p>

      <!-- 输入区 -->
      <div class="chat-input-row">
        <textarea
          v-model="input"
          rows="2"
          placeholder="输入问题，Enter 发送，Shift+Enter 换行"
          @keydown.enter.exact.prevent="send"
        ></textarea>
        <button :disabled="chatState.sending || !input.trim()" @click="send">
          <span v-if="chatState.sending" class="spinner"></span>
          <span v-else>发送</span>
        </button>
      </div>
    </template>
  </aside>
</template>
