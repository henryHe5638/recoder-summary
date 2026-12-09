<!--
  主页：分组侧栏、上传（多选 + 拖拽 + 逐文件进度）、
   * 排序 / 模糊搜索（标题字符高亮 + 内容命中片段）、录音列表与处理进度轮询。
-->
<script setup lang="ts">
import { ref, onMounted, onUnmounted, computed, watch } from 'vue'
import { useRouter } from 'vue-router'
import { api, uploadWithProgress, fmtSize, fmtDuration, fmtTime } from '../api'

interface Group { id: string; name: string; count: number }
interface Rec {
  id: string; group_id: string | null; title: string; orig_filename: string
  is_video: number; size: number; duration: number | null; file_time: number | null
  status: string; progress: number; error: string | null; created_at: number
  match_in?: 'title' | 'content'
  snippet?: string | null
}

const router = useRouter()
const groups = ref<Group[]>([])
const recordings = ref<Rec[]>([])
const activeGroup = ref('all')
const sort = ref(localStorage.getItem('sort') || 'time')
const order = ref(localStorage.getItem('order') || 'desc')
const keyword = ref('')
const newGroupName = ref('')
const error = ref('')
const fileInput = ref<HTMLInputElement | null>(null)
const dragOver = ref(false)

interface UploadItem { name: string; percent: number; status: 'uploading' | 'done' | 'error'; error?: string }
const uploadList = ref<UploadItem[]>([])
const uploading = computed(() => uploadList.value.some((u) => u.status === 'uploading'))

const STATUS_TEXT: Record<string, string> = {
  pending: '排队中', transcoding: '转码中', transcribing: '转写中',
  summarizing: '总结中', done: '完成', error: '失败',
}

let timer: number | undefined

async function loadGroups() {
  groups.value = (await api.get('/groups')).groups
}

async function loadRecordings() {
  const params = new URLSearchParams({ groupId: activeGroup.value, sort: sort.value, order: order.value, q: keyword.value })
  recordings.value = (await api.get(`/recordings?${params}`)).recordings
}

function refresh() { loadGroups(); loadRecordings() }

function selectGroup(id: string) { activeGroup.value = id; loadRecordings() }

function changeSort() {
  localStorage.setItem('sort', sort.value)
  localStorage.setItem('order', order.value)
  loadRecordings()
}

function pickFiles(e: Event) {
  const input = e.target as HTMLInputElement
  const files = Array.from(input.files || [])
  input.value = ''
  uploadFiles(files)
}

// 拖拽上传
let dragDepth = 0
function onDragEnter(e: DragEvent) {
  if (!e.dataTransfer?.types.includes('Files')) return
  e.preventDefault()
  dragDepth++
  dragOver.value = true
}
function onDragOver(e: DragEvent) {
  if (e.dataTransfer?.types.includes('Files')) e.preventDefault()
}
function onDragLeave(e: DragEvent) {
  if (!e.dataTransfer?.types.includes('Files')) return
  dragDepth = Math.max(0, dragDepth - 1)
  if (dragDepth === 0) dragOver.value = false
}
function onDrop(e: DragEvent) {
  e.preventDefault()
  dragDepth = 0
  dragOver.value = false
  const files = Array.from(e.dataTransfer?.files || []).filter((f) => !f.type || /^(video|audio)\//.test(f.type) || /\.(m4a|mp3|wav|flac|aac|ogg|mp4|mov|mkv|avi|webm|flv|wmv|m4v|ts)$/i.test(f.name))
  if (files.length) uploadFiles(files)
}

/** 逐文件上传：每个文件一个请求，各自显示进度 */
async function uploadFiles(files: File[]) {
  if (!files.length) return
  const groupId = activeGroup.value === 'all' || activeGroup.value === 'none' ? null : activeGroup.value
  for (const f of files) {
    const item: UploadItem = { name: f.name, percent: 0, status: 'uploading' }
    uploadList.value.push(item)
    const form = new FormData()
    // fileTime 取文件的最后修改时间，保证排序不受上传时间影响
    form.append('files', f)
    form.append('meta', JSON.stringify([{ name: f.name, fileTime: f.lastModified || null, groupId }]))
    try {
      await uploadWithProgress('/recordings/upload', form, (p) => { item.percent = p })
      item.percent = 100
      item.status = 'done'
    } catch (e: any) {
      item.status = 'error'
      item.error = e.message
    }
    refresh()
    // 完成的条目 5 秒后自动消失
    setTimeout(() => {
      uploadList.value = uploadList.value.filter((u) => u !== item || u.status === 'uploading')
    }, 5000)
  }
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
  if (activeGroup.value === g.id) activeGroup.value = 'all'
  refresh()
}

async function removeRec(r: Rec, e: Event) {
  e.stopPropagation()
  if (!confirm(`删除「${r.title}」？相关文件将一并删除。`)) return
  await api.del(`/recordings/${r.id}`)
  loadRecordings()
}

async function retryRec(r: Rec, e: Event) {
  e.stopPropagation()
  await api.post(`/recordings/${r.id}/retry`)
  loadRecordings()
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

onMounted(() => {
  refresh()
  // 有任务在处理时轮询进度
  timer = window.setInterval(() => { if (processing.value) loadRecordings() }, 2000)
})
onUnmounted(() => clearInterval(timer))
</script>

<template>
  <div class="page"
       :class="{ 'drag-over': dragOver }"
       @dragenter="onDragEnter" @dragover="onDragOver" @dragleave="onDragLeave" @drop="onDrop">
    <div v-if="dragOver" class="drop-mask">松开以上传到{{ activeGroup === 'all' || activeGroup === 'none' ? '未分组' : '当前分组' }}</div>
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
          <button @click="fileInput?.click()">＋ 上传音视频</button>
          <span class="muted" style="font-size: 12px">可拖拽文件到本页面上传</span>
          <div class="toolbar-spacer"></div>
          <div class="toolbar-filters">
            <input v-model="keyword" class="search" placeholder="模糊搜索（标题/逐字稿/总结）" />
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
                <span v-if="r.match_in === 'content'" class="badge" style="margin-left: 6px">内容命中</span>
              </div>
              <div v-if="r.snippet" class="rec-snippet" v-html="highlightSnippet(r.snippet)"></div>
              <div class="rec-meta">
                <span>{{ fmtTime(r.file_time || r.created_at) }}</span>
                <span>{{ fmtSize(r.size) }}</span>
                <span>{{ fmtDuration(r.duration) }}</span>
                <span v-if="r.error" class="error-text">{{ r.error }}</span>
              </div>
              <div v-if="!['done', 'error'].includes(r.status)" class="progress-outer" style="margin-top: 6px">
                <div class="progress-inner" :style="{ width: r.progress + '%' }"></div>
              </div>
            </div>
            <div class="rec-actions">
              <span class="badge" :class="{ ok: r.status === 'done', err: r.status === 'error' }">
                {{ STATUS_TEXT[r.status] || r.status }}<template v-if="!['done','error'].includes(r.status)"> {{ r.progress }}%</template>
              </span>
              <button v-if="r.status === 'error'" class="ghost small" @click="retryRec(r, $event)">重试</button>
              <button class="danger small" @click="removeRec(r, $event)">删除</button>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 逐文件上传进度面板 -->
    <div v-if="uploadList.length" class="upload-panel">
      <div v-for="(u, i) in uploadList" :key="i" class="upload-item">
        <div class="upload-name" :title="u.name">{{ u.name }}</div>
        <div class="progress-outer" style="flex: 1">
          <div class="progress-inner" :class="{ err: u.status === 'error' }" :style="{ width: u.percent + '%' }"></div>
        </div>
        <span class="upload-status" :class="{ err: u.status === 'error' }" :title="u.error">
          {{ u.status === 'uploading' ? u.percent + '%' : u.status === 'done' ? '✓' : '失败' }}
        </span>
      </div>
    </div>
  </div>
</template>
