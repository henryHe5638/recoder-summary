<!--
  详情页：播放器（流式加载）与逐字稿双向联动（点击跳转、播放高亮、自动滚动）、
   * 说话人着色标签、Markdown 总结渲染、m4a 下载、改名/换分组、重新处理。
-->
<script setup lang="ts">
import { ref, onMounted, onUnmounted, computed, nextTick } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { marked } from 'marked'
import DOMPurify from 'dompurify'
import { getToken, api, fmtDuration, fmtSize, uploadWithProgress } from '../api'

interface Segment { start: number | null; end: number | null; text: string; speaker?: number | null }
interface Rec {
  id: string; title: string; is_video: number; group_id: string | null
  status: string; transcript: { text: string; segments: Segment[] } | null; summary: string | null
}
interface Attachment { id: string; filename: string; size: number; created_at: number }

const route = useRoute()
const router = useRouter()
const rec = ref<Rec | null>(null)
const groups = ref<{ id: string; name: string }[]>([])
const player = ref<HTMLVideoElement | HTMLAudioElement | null>(null)
const currentTime = ref(0)
const autoScroll = ref(true)
const editingTitle = ref(false)
const titleDraft = ref('')
const reprocessing = ref(false)
const summaryOpen = ref(false)
const creatingGroup = ref(false)
const newGroupName = ref('')
const groupInput = ref<HTMLInputElement | null>(null)

// 补充附件
const attachments = ref<Attachment[]>([])
const attInput = ref<HTMLInputElement | null>(null)
const attUploading = ref(false)
const attError = ref('')
const resummarizing = ref(false)

async function loadAttachments() {
  const { attachments: list } = await api.get(`/recordings/${route.params.id}/attachments`)
  attachments.value = list
}

async function pickAttachments(e: Event) {
  const input = e.target as HTMLInputElement
  const files = Array.from(input.files || [])
  input.value = ''
  if (!files.length) return
  const form = new FormData()
  files.forEach((f) => form.append('files', f))
  attUploading.value = true
  attError.value = ''
  try {
    await uploadWithProgress(`/recordings/${route.params.id}/attachments`, form, () => {})
    await loadAttachments()
  } catch (err: any) {
    attError.value = err.message
  } finally {
    attUploading.value = false
  }
}

function downloadAttachment(a: Attachment) {
  const el = document.createElement('a')
  el.href = `/api/recordings/${route.params.id}/attachments/${a.id}/download?token=${encodeURIComponent(getToken() || '')}`
  el.download = a.filename
  el.click()
}

async function removeAttachment(a: Attachment) {
  if (!confirm(`删除附件「${a.filename}」？`)) return
  await api.del(`/recordings/${route.params.id}/attachments/${a.id}`)
  loadAttachments()
}

// 结合附件重新总结：LLM 把附件信息整合进现有总结
async function resummarize() {
  if (!attachments.value.length) return
  if (!confirm('将结合所有可读取的附件内容重新生成总结，现有总结会被更新。继续？')) return
  resummarizing.value = true
  attError.value = ''
  try {
    const { summary } = await api.post(`/recordings/${route.params.id}/resummarize`, {})
    rec.value!.summary = summary
  } catch (err: any) {
    attError.value = err.message
  } finally {
    resummarizing.value = false
  }
}

const mediaUrl = ref('')
const mediaType = ref<'video' | 'audio'>('audio')

const summaryHtml = computed(() =>
  rec.value?.summary ? DOMPurify.sanitize(marked.parse(rec.value.summary, { async: false })) : '',
)

const activeSeg = computed(() => {
  const segs = rec.value?.transcript?.segments || []
  return segs.findIndex((s) => s.start != null && s.end != null && currentTime.value >= s.start && currentTime.value < s.end)
})

async function load() {
  const { recording } = await api.get(`/recordings/${route.params.id}`)
  rec.value = recording
  titleDraft.value = recording.title
  mediaType.value = recording.is_video ? 'video' : 'audio'
  // 直连媒体接口（query 带 token），浏览器 Range 请求边下边播，不再整文件下载
  const type = recording.is_video ? 'play' : 'm4a'
  mediaUrl.value = `/api/recordings/${recording.id}/media?type=${type}&token=${encodeURIComponent(getToken() || '')}`
}

function onTimeUpdate(e: Event) {
  currentTime.value = (e.target as HTMLMediaElement).currentTime
  if (autoScroll.value && activeSeg.value >= 0) {
    nextTick(() => {
      document.querySelector('.seg.active')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    })
  }
}

function seek(seg: Segment) {
  if (seg.start == null || !player.value) return
  player.value.currentTime = seg.start + 0.01
  player.value.play()
}

async function saveTitle() {
  await api.patch(`/recordings/${rec.value!.id}`, { title: titleDraft.value })
  rec.value!.title = titleDraft.value
  editingTitle.value = false
}

async function moveGroup(e: Event) {
  const groupId = (e.target as HTMLSelectElement).value || null
  if (groupId === '__new__') {
    startCreateGroup()
    return
  }
  await api.patch(`/recordings/${rec.value!.id}`, { groupId })
  rec.value!.group_id = groupId
}

function startCreateGroup() {
  creatingGroup.value = true
  newGroupName.value = ''
  nextTick(() => groupInput.value?.focus())
}

function cancelCreateGroup() {
  creatingGroup.value = false
  newGroupName.value = ''
}

async function createGroupAndMove() {
  const name = newGroupName.value.trim()
  if (!name) return
  try {
    const { id } = await api.post('/groups', { name })
    await api.patch(`/recordings/${rec.value!.id}`, { groupId: id })
    rec.value!.group_id = id
    groups.value = (await api.get('/groups')).groups
    creatingGroup.value = false
    newGroupName.value = ''
  } catch (e: any) {
    alert(e.message)
  }
}

function downloadM4a() {
  const a = document.createElement('a')
  a.href = `/api/recordings/${rec.value!.id}/download?token=${encodeURIComponent(getToken() || '')}`
  a.download = `${rec.value!.title}.m4a`
  a.click()
}

let pollTimer: number | undefined

async function reprocess() {
  if (!confirm('将重新转码、转写并生成总结，现有逐字稿和总结会被覆盖。继续？')) return
  await api.post(`/recordings/${rec.value!.id}/retry`)
  reprocessing.value = true
  pollTimer = window.setInterval(async () => {
    const { recording } = await api.get(`/recordings/${route.params.id}`)
    rec.value = { ...rec.value!, ...recording }
    if (['done', 'error'].includes(recording.status)) {
      clearInterval(pollTimer)
      reprocessing.value = false
      if (recording.status === 'error') alert(`处理失败：${recording.error || '未知错误'}`)
    }
  }, 3000)
}

onMounted(async () => {
  await load()
  groups.value = (await api.get('/groups')).groups
  loadAttachments()
})
onUnmounted(() => clearInterval(pollTimer))
</script>

<template>
  <div class="page" v-if="rec">
    <div class="card detail-head">
      <div class="detail-title-row">
        <a class="back-link" @click="router.push('/')">← 返回</a>
        <template v-if="!editingTitle">
          <h1 class="detail-title">{{ rec.title }}</h1>
          <a class="title-edit" @click="editingTitle = true">改名</a>
        </template>
        <template v-else>
          <input v-model="titleDraft" class="title-input" @keyup.enter="saveTitle" />
          <button class="small" @click="saveTitle">保存</button>
        </template>
      </div>
      <div class="detail-actions">
        <select v-if="!creatingGroup" :value="rec.group_id || ''" @change="moveGroup">
          <option value="">未分组</option>
          <option v-for="g in groups" :key="g.id" :value="g.id">{{ g.name }}</option>
          <option value="__new__">＋ 新建分组</option>
        </select>
        <div v-else class="group-create">
          <input
            ref="groupInput"
            v-model="newGroupName"
            class="group-new-input"
            placeholder="新分组名称"
            @keyup.enter="createGroupAndMove"
            @keyup.esc="cancelCreateGroup"
          />
          <button class="small" @click="createGroupAndMove">创建</button>
          <button class="ghost small" @click="cancelCreateGroup">取消</button>
        </div>
        <button class="ghost small" @click="downloadM4a">下载 m4a</button>
        <button class="ghost small" :disabled="reprocessing" @click="reprocess">
          {{ reprocessing ? '重新处理中…' : '重新处理' }}
        </button>
      </div>
      <p v-if="reprocessing" class="muted" style="margin: 12px 0 0">
        当前状态：{{ rec.status }} {{ rec.status === 'done' || rec.status === 'error' ? '' : `${(rec as any).progress ?? ''}%` }}
      </p>
    </div>

    <div class="detail-grid" :class="{ 'video-grid': mediaType === 'video' }">
      <div class="card player-box">
        <video v-if="mediaType === 'video'" :src="mediaUrl" controls ref="player" @timeupdate="onTimeUpdate"></video>
        <audio v-else :src="mediaUrl" controls ref="player" @timeupdate="onTimeUpdate"></audio>
      </div>

      <div class="card summary-card">
        <div
          class="section-head summary-toggle"
          :class="{ open: summaryOpen }"
          role="button"
          :aria-expanded="summaryOpen"
          @click="summaryOpen = !summaryOpen"
        >
          <h3>AI 总结</h3>
          <span class="toggle-hint">
            {{ summaryOpen ? '收起' : '展开' }}
            <span class="chevron">▾</span>
          </span>
        </div>
        <template v-if="rec.summary">
          <div class="summary-wrap" :class="{ collapsed: !summaryOpen }">
            <div class="summary-body">
              <div class="markdown" v-html="summaryHtml"></div>
            </div>
            <div
              v-if="!summaryOpen"
              class="summary-glass"
              role="button"
              tabindex="0"
              @click="summaryOpen = true"
              @keydown.enter="summaryOpen = true"
            >
              <span class="glass-btn">展开全文</span>
            </div>
          </div>
        </template>
        <p v-else class="muted" style="margin: 14px 0 0">暂无总结</p>
      </div>

      <div class="card attachment-card">
        <div class="section-head">
          <h3>补充附件</h3>
          <div class="row" style="gap: 8px">
            <input ref="attInput" type="file" multiple style="display: none" @change="pickAttachments" />
            <button class="ghost small" :disabled="attUploading" @click="attInput?.click()">
              {{ attUploading ? '上传中…' : '＋ 添加附件' }}
            </button>
            <button
              class="ghost small"
              :disabled="!attachments.length || resummarizing"
              title="结合附件内容更新 AI 总结（文本类与图片附件可参与，图片需模型支持视觉能力）"
              @click="resummarize"
            >
              {{ resummarizing ? '总结更新中…' : '结合附件重新总结' }}
            </button>
          </div>
        </div>
        <p v-if="attError" class="error-text">{{ attError }}</p>
        <p v-if="!attachments.length" class="muted" style="margin: 10px 0 0">
          暂无附件。可上传补充材料（文本类附件和图片可参与重新总结，图片需模型支持视觉能力、单张不超过 5MB），单个不超过 50MB。
        </p>
        <div v-for="a in attachments" :key="a.id" class="attachment-item">
          <span class="attachment-name" :title="a.filename">📎 {{ a.filename }}</span>
          <span class="muted">{{ fmtSize(a.size) }}</span>
          <span class="row" style="gap: 6px">
            <button class="ghost small" @click="downloadAttachment(a)">下载</button>
            <button class="danger small" @click="removeAttachment(a)">删除</button>
          </span>
        </div>
      </div>

      <div class="card transcript-card">
        <div class="section-head">
          <h3>逐字稿</h3>
          <label class="muted row" style="gap: 6px">
            <input type="checkbox" v-model="autoScroll" /> 跟随播放滚动
          </label>
        </div>
        <div class="transcript">
          <template v-if="rec.transcript?.segments?.length">
            <div v-for="(seg, i) in rec.transcript.segments" :key="i" class="seg"
                 :class="{ active: i === activeSeg, untimed: seg.start == null }" @click="seek(seg)">
              <span class="t">{{ seg.start == null ? '--:--' : fmtDuration(seg.start) }}</span>
              <span v-if="seg.speaker != null" class="speaker" :class="`spk-${seg.speaker % 6}`">说话人{{ seg.speaker + 1 }}</span>
              <span>{{ seg.text }}</span>
            </div>
          </template>
          <p v-else class="muted" style="margin: 0">暂无逐字稿</p>
        </div>
      </div>
    </div>
  </div>
</template>
