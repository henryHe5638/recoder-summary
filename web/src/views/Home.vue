<script setup lang="ts">
import { ref, onMounted, onUnmounted, computed, watch, nextTick } from 'vue'
import { useRouter } from 'vue-router'
import { api, fmtSize, fmtDuration, fmtTime, getToken } from '../api'
import { enqueueFiles, setOnUploadDone } from '../uploads'

interface Group { id: string; name: string; count: number }
interface Rec {
  id: string; group_id: string | null; title: string; orig_filename: string
  is_video: number; size: number; duration: number | null; file_time: number | null
  status: string; progress: number; error: string | null; created_at: number
  match_in?: 'title' | 'content'
  snippet?: string | null
}

const ACTIVE_GROUP_KEY = 'activeGroup'
const SCROLL_KEY = 'homeScrollY'

const router = useRouter()
const groups = ref<Group[]>([])
const recordings = ref<Rec[]>([])
const activeGroup = ref(localStorage.getItem(ACTIVE_GROUP_KEY) || 'all')
const sort = ref(localStorage.getItem('sort') || 'time')
const order = ref(localStorage.getItem('order') || 'desc')
const keyword = ref('')
const dragging = ref(false)   // 拖拽悬停提示
const newGroupName = ref('')
const error = ref('')
const username = ref('')
const usage = ref<{ count: number; bytes: number } | null>(null)
const fileInput = ref<HTMLInputElement | null>(null)
const editingTimeId = ref<string | null>(null)
const fileTimeDraft = ref('')
const savingFileTime = ref(false)

const todayLabel = computed(() =>
  new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' }).format(new Date()),
)
const greeting = computed(() => {
  const h = new Date().getHours()
  if (h < 6) return '夜深了'
  if (h < 12) return '上午好'
  if (h < 14) return '中午好'
  if (h < 18) return '下午好'
  return '晚上好'
})
const stats = computed(() => ({
  total: recordings.value.length,
  done: recordings.value.filter((r) => r.status === 'done').length,
  processing: recordings.value.filter((r) => !['done', 'error'].includes(r.status)).length,
  failed: recordings.value.filter((r) => r.status === 'error').length,
}))

const STATUS_TEXT: Record<string, string> = {
  recording: '录制中', pending: '排队中', transcoding: '转码中', transcribing: '转写中',
  summarizing: '总结中', done: '完成', error: '失败',
}

// 发起网页实时录制：创建会话后跳详情页采集音频
async function startLiveRec() {
  error.value = ''
  try {
    const { id } = await api.post('/recordings/live/start', { groupId: currentGroupId() })
    router.push(`/recording/${id}`)
  } catch (e: any) {
    error.value = e.message
  }
}

let timer: number | undefined

async function loadGroups() {
  groups.value = (await api.get('/groups')).groups
  // 记住的分组可能已被删除，回退到“全部”
  if (
    activeGroup.value !== 'all' &&
    activeGroup.value !== 'none' &&
    !groups.value.some((g) => g.id === activeGroup.value)
  ) {
    setActiveGroup('all')
    loadRecordings()
  }
}

async function loadRecordings() {
  const params = new URLSearchParams({ groupId: activeGroup.value, sort: sort.value, order: order.value, q: keyword.value })
  recordings.value = (await api.get(`/recordings?${params}`)).recordings
}

async function loadUsage() {
  try {
    usage.value = (await api.get('/settings/usage')).usage
  } catch { /* 统计信息获取失败不影响列表 */ }
}

async function refresh() { await Promise.all([loadGroups(), loadRecordings(), loadUsage()]) }

function setActiveGroup(id: string) {
  activeGroup.value = id
  localStorage.setItem(ACTIVE_GROUP_KEY, id)
}

function selectGroup(id: string) { setActiveGroup(id); loadRecordings() }

function groupName(id: string | null): string {
  if (!id) return ''
  return groups.value.find((g) => g.id === id)?.name || ''
}

function changeSort() {
  localStorage.setItem('sort', sort.value)
  localStorage.setItem('order', order.value)
  loadRecordings()
}

// 当前分组（all/none 视为不分组）
function currentGroupId(): string | null {
  return activeGroup.value === 'all' || activeGroup.value === 'none' ? null : activeGroup.value
}

// 选择文件上传：交给全局上传管理器（分片续传、并行、进度面板在右下角）
function pickFiles(e: Event) {
  const input = e.target as HTMLInputElement
  const files = Array.from(input.files || [])
  input.value = ''
  if (files.length) enqueueFiles(files, currentGroupId())
}

// 拖拽上传
function onDragOver(e: DragEvent) { e.preventDefault(); dragging.value = true }
function onDragLeave() { dragging.value = false }
function onDrop(e: DragEvent) {
  e.preventDefault()
  dragging.value = false
  const files = Array.from(e.dataTransfer?.files || [])
  if (files.length) enqueueFiles(files, currentGroupId())
}

async function addGroup() {
  const name = newGroupName.value.trim()
  if (!name) return
  await api.post('/groups', { name })
  newGroupName.value = ''
  loadGroups()
}

async function removeGroup(g: Group) {
  if (!confirm(`删除分组「${g.name}」？组内录音会移到未分组。`)) return
  await api.del(`/groups/${g.id}`)
  if (activeGroup.value === g.id) setActiveGroup('all')
  refresh()
}

async function removeRec(r: Rec, e: Event) {
  e.stopPropagation()
  if (!confirm(`删除「${r.title}」？相关文件将一并删除。`)) return
  await api.del(`/recordings/${r.id}`)
  loadRecordings()
  loadUsage()
}

async function retryRec(r: Rec, e: Event) {
  e.stopPropagation()
  await api.post(`/recordings/${r.id}/retry`)
  loadRecordings()
}

function startEditFileTime(r: Rec, e: Event) {
  e.stopPropagation()
  const date = new Date(r.file_time || r.created_at)
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000)
  fileTimeDraft.value = local.toISOString().slice(0, 16)
  editingTimeId.value = r.id
  error.value = ''
}

async function saveFileTime(r: Rec) {
  const fileTime = new Date(fileTimeDraft.value).getTime()
  if (!fileTimeDraft.value || !Number.isFinite(fileTime)) {
    error.value = '请选择有效的文件时间'
    return
  }
  savingFileTime.value = true
  error.value = ''
  try {
    await api.patch(`/recordings/${r.id}`, { fileTime })
    editingTimeId.value = null
    await loadRecordings()
  } catch (e: any) {
    error.value = e.message
  } finally {
    savingFileTime.value = false
  }
}

const processing = computed(() => recordings.value.some((r) => !['done', 'error'].includes(r.status)))

// 输入即搜（防抖 300ms）
let searchTimer: number | undefined
watch(keyword, () => {
  clearTimeout(searchTimer)
  searchTimer = window.setTimeout(() => loadRecordings(), 300)
})

// 标题高亮：按字符顺序松散匹配，命中的字符标出
interface TitlePart { text: string; hit: boolean }
function highlightTitle(title: string): TitlePart[] {
  const q = keyword.value.trim()
  if (!q) return [{ text: title, hit: false }]
  const parts: TitlePart[] = []
  let qi = 0
  let buf = ''
  let bufHit = false
  const push = () => { if (buf) parts.push({ text: buf, hit: bufHit }); buf = '' }
  for (const ch of title) {
    const hit = qi < q.length && ch === q[qi]
    if (hit) qi++
    if (hit !== bufHit && buf) push()
    bufHit = hit
    buf += ch
  }
  push()
  return parts
}

// 片段高亮：转义后把关键词包上 <mark>
function highlightSnippet(snippet: string): string {
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!))
  const q = keyword.value.trim()
  const safe = esc(snippet)
  if (!q) return safe
  return safe.split(esc(q)).join(`<mark>${esc(q)}</mark>`)
}

// 记录列表滚动位置，返回主页时恢复
let scrollTimer: number | undefined
function saveScroll() {
  sessionStorage.setItem(SCROLL_KEY, String(window.scrollY))
}
function onScroll() {
  clearTimeout(scrollTimer)
  scrollTimer = window.setTimeout(saveScroll, 120)
}

onMounted(async () => {
  setOnUploadDone(() => refresh())  // 上传完成自动刷新列表
  api.get('/auth/me').then(({ user }) => { username.value = user.username }).catch(() => {})
  await refresh()
  const savedScroll = Number(sessionStorage.getItem(SCROLL_KEY) || 0)
  if (savedScroll > 0) {
    await nextTick()
    window.scrollTo(0, savedScroll)
  }
  window.addEventListener('scroll', onScroll, { passive: true })
  // 有任务在处理时轮询进度
  timer = window.setInterval(() => { if (processing.value) loadRecordings() }, 2000)
})
onUnmounted(() => {
  setOnUploadDone(null)
  clearInterval(timer)
  clearTimeout(scrollTimer)
  window.removeEventListener('scroll', onScroll)
  saveScroll()
})
</script>

<template>
  <div class="page" @dragover="onDragOver" @dragleave="onDragLeave" @drop="onDrop">
    <div v-if="dragging" class="drop-mask">松开即上传（按当前分组归类）</div>

    <section class="hero">
      <div class="hero-main">
        <p class="hero-date">{{ todayLabel }}</p>
        <h1 class="hero-title">{{ greeting }}<template v-if="username">，{{ username }}</template></h1>
        <p class="hero-sub">
          <template v-if="usage">共 {{ usage.count }} 条录音，占用 {{ fmtSize(usage.bytes) }}</template>
          <template v-else>上传音视频，自动转写并生成 AI 总结</template>
        </p>
      </div>
      <div class="hero-actions">
        <button class="hero-btn solid" @click="fileInput?.click()">＋ 上传音视频</button>
        <button class="hero-btn outline" title="网页实时录制：逐字稿实时生成，每 5 分钟刷新总结" @click="startLiveRec">● 网页录制</button>
      </div>
    </section>

    <section class="stat-cards">
      <div class="stat-card">
        <span class="stat-ico">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0"/><path d="M12 17v4M8 21h8"/></svg>
        </span>
        <div class="stat-body">
          <span class="stat-label">录音总数</span>
          <strong class="stat-num">{{ stats.total }}</strong>
        </div>
      </div>
      <div class="stat-card">
        <span class="stat-ico ok">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><path d="m9 11 3 3L22 4"/></svg>
        </span>
        <div class="stat-body">
          <span class="stat-label">已完成</span>
          <strong class="stat-num">{{ stats.done }}</strong>
        </div>
      </div>
      <div class="stat-card">
        <span class="stat-ico warn">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/></svg>
        </span>
        <div class="stat-body">
          <span class="stat-label">处理中</span>
          <strong class="stat-num">{{ stats.processing }}</strong>
        </div>
      </div>
      <div class="stat-card">
        <span class="stat-ico err">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><path d="M12 9v4M12 17h.01"/></svg>
        </span>
        <div class="stat-body">
          <span class="stat-label">失败</span>
          <strong class="stat-num">{{ stats.failed }}</strong>
        </div>
      </div>
    </section>

    <div class="home">
      <aside class="sidebar card">
        <div class="sidebar-head">
          <span class="sidebar-title">分组</span>
        </div>
        <div class="group-list">
          <div class="group-item" :class="{ active: activeGroup === 'all' }" @click="selectGroup('all')">
            <span class="group-name">全部</span>
          </div>
          <div class="group-item" :class="{ active: activeGroup === 'none' }" @click="selectGroup('none')">
            <span class="group-name">未分组</span>
          </div>
          <div
            v-for="g in groups"
            :key="g.id"
            class="group-item"
            :class="{ active: activeGroup === g.id }"
            @click="selectGroup(g.id)"
          >
            <span class="group-name" :title="g.name">{{ g.name }}</span>
            <span class="group-count">{{ g.count }}</span>
            <span class="group-del" title="删除分组" @click.stop="removeGroup(g)">×</span>
          </div>
        </div>
        <form class="group-add" @submit.prevent="addGroup">
          <input v-model="newGroupName" placeholder="新建分组" />
          <button class="ghost small" type="submit" title="添加分组">＋</button>
        </form>
      </aside>

      <div class="main">
        <div class="toolbar">
          <input ref="fileInput" type="file" multiple accept="video/*,audio/*,.m4a,.mp3,.wav,.flac,.aac,.ogg" style="display: none" @change="pickFiles" />
          <input v-model="keyword" class="search" placeholder="模糊搜索（标题/逐字稿/总结）" />
          <div class="toolbar-spacer"></div>
          <div class="toolbar-filters">
            <select v-model="sort" @change="changeSort">
              <option value="time">按文件时间</option>
              <option value="name">按名称</option>
              <option value="size">按大小</option>
              <option value="duration">按时长</option>
              <option value="created">按上传时间</option>
            </select>
            <select v-model="order" @change="changeSort">
              <option value="desc">降序</option>
              <option value="asc">升序</option>
            </select>
          </div>
        </div>
        <p v-if="error" class="error-text">{{ error }}</p>

        <div class="card rec-card">
          <div class="list-head">
            <h2>录音列表</h2>
            <span class="muted">{{ recordings.length }} 条</span>
          </div>
          <div v-if="!recordings.length" class="empty">
            <div class="empty-icon">📁</div>
            <p>暂无录音</p>
            <span>点击「上传音视频」开始</span>
          </div>
          <div
            v-for="r in recordings"
            :key="r.id"
            class="rec-item"
            :class="{ clickable: r.status === 'done' }"
            @click="r.status === 'done' && router.push(`/recording/${r.id}`)"
          >
            <div class="rec-icon">{{ r.is_video ? '🎬' : '🎵' }}</div>
            <div class="rec-main">
              <div class="rec-title" :title="r.title">
                <template v-for="(p, i) in highlightTitle(r.title)" :key="i"><span :class="{ hl: p.hit }">{{ p.text }}</span></template>
              </div>
              <div v-if="r.snippet" class="rec-snippet" v-html="highlightSnippet(r.snippet)"></div>
              <div class="rec-meta">
                <span v-if="r.match_in === 'content'" class="badge">内容命中</span>
                <template v-if="editingTimeId === r.id">
                  <input v-model="fileTimeDraft" type="datetime-local" @click.stop @keyup.enter="saveFileTime(r)" @keyup.esc="editingTimeId = null" />
                  <button class="small" :disabled="savingFileTime" @click.stop="saveFileTime(r)">保存</button>
                  <button class="ghost small" :disabled="savingFileTime" @click.stop="editingTimeId = null">取消</button>
                </template>
                <template v-else>
                  <span>{{ fmtTime(r.file_time || r.created_at) }}</span>
                  <button class="ghost small" @click="startEditFileTime(r, $event)">修改时间</button>
                </template>
                <span>{{ fmtSize(r.size) }}</span>
                <span>{{ fmtDuration(r.duration) }}</span>
                <span v-if="r.error" class="error-text">{{ r.error }}</span>
              </div>
              <div v-if="!['done', 'error'].includes(r.status)" class="progress-outer" style="margin-top: 6px">
                <div class="progress-inner" :style="{ width: r.progress + '%' }"></div>
              </div>
            </div>
            <div class="rec-actions">
              <span v-if="groupName(r.group_id)" class="badge tag" :title="groupName(r.group_id)">
                {{ groupName(r.group_id) }}
              </span>
              <span class="badge" :class="{ ok: r.status === 'done', err: r.status === 'error' }">
                {{ STATUS_TEXT[r.status] || r.status }}<template v-if="!['done','error'].includes(r.status)"> {{ r.progress }}%</template>
              </span>
              <button v-if="r.status === 'error'" class="ghost small" @click="retryRec(r, $event)">重试</button>
              <button class="danger-ghost small" @click="removeRec(r, $event)">删除</button>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
