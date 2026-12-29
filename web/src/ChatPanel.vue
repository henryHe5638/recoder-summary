<!--
  AI 对话右侧抽屉：全局可用（顶栏唤起），详情页可一键带入当前录音。
  // 支持历史会话列表、会话内录音多选（可搜索）、Markdown 渲染，状态存 localStorage。
-->
<script setup lang="ts">
import { ref, computed, onMounted, nextTick, watch } from 'vue'
import { useRouter } from 'vue-router'
import { marked } from 'marked'
import DOMPurify from 'dompurify'
import { api, fmtTime, getToken } from './api'
import {
  chatState, activeSession, newSession, selectSession, removeSession,
  closeChat, setSessionRecordings, sendChatMessage, editChatMessage,
  regenerateChatMessage, rollbackChatMessage,
} from './chat'

interface Rec { id: string; title: string; status: string; group_id: string | null }
interface Group { id: string; name: string }

const router = useRouter()
const recordings = ref<Rec[]>([])
const groups = ref<Group[]>([])
const groupFilter = ref('all') // 'all' | 'none' | 分组 id
const keyword = ref('')
const input = ref('')
const editingIndex = ref(-1)
const editDraft = ref('')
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

// 当前筛选结果中只要有任意一个被选中 → 按钮切换为「取消选择」
const anyFilteredSelected = computed(() =>
  filteredRecs.value.some((r) => session.value?.recordingIds.includes(r.id)),
)

// 全选当前筛选结果（追加，不覆盖已选）；筛选结果中有已选时改为取消这些选择
function toggleAllFiltered() {
  const ids = new Set(session.value?.recordingIds || [])
  if (anyFilteredSelected.value) {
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
  const withCitations = text.replace(
    /\[\[材料(\d+):(总结|逐字稿)(?:#(\d+)|@(\d{1,2}:\d{2}(?::\d{2})?))?\]\]/g,
    (_match, material: string, source: string, block?: string, time?: string) => {
      const label = `材料 ${material} · ${source}${block ? ` 段落 ${block}` : ''}${time ? ` ${time}` : ''}`
      return `<button type="button" class="chat-citation" data-material="${material}" data-source="${source === '总结' ? 'summary' : 'transcript'}" data-block="${block || ''}" data-time="${time || ''}">${label}</button>`
    },
  )
  return DOMPurify.sanitize(marked.parse(withCitations, { async: false }))
}

function openCitation(event: Event) {
  const button = (event.target as HTMLElement).closest<HTMLButtonElement>('.chat-citation')
  if (!button) return
  const recordingId = session.value?.recordingIds[Number(button.dataset.material) - 1]
  if (!recordingId) return
  const query: Record<string, string> = { source: button.dataset.source || 'summary' }
  if (button.dataset.block) query.block = button.dataset.block
  if (button.dataset.time) {
    const parts = button.dataset.time.split(':').map(Number)
    const seconds = parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : parts[0] * 60 + parts[1]
    query.seek = String(seconds)
  }
  closeChat()
  router.push({ path: `/recording/${recordingId}`, query })
}

function startEdit(index: number, content: string) {
  editingIndex.value = index
  editDraft.value = content
}

async function saveEdit(index: number) {
  if (!editDraft.value.trim()) return
  editingIndex.value = -1
  await editChatMessage(index, editDraft.value)
}

function rollback(index: number) {
  if (index < (session.value?.messages.length || 0) - 1 && !confirm('回退会删除此消息及其后的对话，是否继续？')) return
  const draft = rollbackChatMessage(index)
  if (draft) input.value = draft
}

async function regenerate(index: number) {
  if (index < (session.value?.messages.length || 0) - 1 && !confirm('重新生成会删除此回答及其后的对话，是否继续？')) return
  await regenerateChatMessage(index)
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
watch(() => session.value?.messages.at(-1)?.content, scrollBottom)
watch(() => chatState.status, scrollBottom)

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
            <button class="ghost small" :disabled="!filteredRecs.length" :title="anyFilteredSelected ? '把当前筛选结果从上下文移除' : '把当前筛选结果全部加入上下文'" @click="toggleAllFiltered">
              {{ anyFilteredSelected ? '取消选择' : '全选' }}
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
          默认基于所选录音的总结对话，AI 可按需读取逐字稿。例如：<br>
          「这几段录音提到的风险点有哪些？」<br>
          「对比一下两次会议的结论差异」
        </p>
        <div v-for="(m, i) in session?.messages || []" :key="i" class="chat-msg" :class="m.role">
          <span v-if="m.role === 'assistant'" class="chat-avatar">✨</span>
          <div class="chat-bubble">
            <template v-if="m.role === 'assistant'">
              <details v-if="m.reasoning" class="chat-reasoning" :open="chatState.sending && i === (session?.messages.length || 0) - 1 && !m.content">
                <summary>思考过程</summary>
                <div>{{ m.reasoning }}</div>
              </details>
              <div class="markdown" @click="openCitation" v-html="renderMd(m.content)"></div>
              <span v-if="chatState.sending && i === (session?.messages.length || 0) - 1" class="streaming-cursor"></span>
            </template>
            <div v-else-if="editingIndex === i" class="chat-edit-box">
              <textarea v-model="editDraft" rows="3" @keydown.esc="editingIndex = -1"></textarea>
              <div class="chat-msg-actions">
                <button @click="editingIndex = -1">取消</button>
                <button :disabled="!editDraft.trim()" @click="saveEdit(i)">保存并重发</button>
              </div>
            </div>
            <template v-else>{{ m.content }}</template>
            <div v-if="!chatState.sending && editingIndex !== i" class="chat-msg-actions">
              <button v-if="m.role === 'user'" @click="startEdit(i, m.content)">编辑</button>
              <button v-else @click="regenerate(i)">重新生成</button>
              <button @click="rollback(i)">回退</button>
            </div>
          </div>
        </div>
        <div v-if="chatState.sending" class="chat-stream-status">
          <span class="spinner"></span>
          <span>{{ chatState.status || '正在生成…' }}</span>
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
