<!--
  详情页：播放器（流式加载）与逐字稿双向联动（点击跳转、播放高亮、自动滚动）、
   * 说话人着色标签、Markdown 总结渲染与导出、逐字稿导出、m4a 下载、改名/换分组、重新处理。
-->
<script setup lang="ts">
import { ref, onMounted, onUnmounted, computed, nextTick, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { marked } from 'marked'
import DOMPurify from 'dompurify'
import { getToken, api, fmtDuration, fmtSize, uploadWithProgress } from '../api'
import { openChat } from '../chat'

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
const transcriptEl = ref<HTMLElement | null>(null)

// 补充附件
const attachments = ref<Attachment[]>([])
const attInput = ref<HTMLInputElement | null>(null)
const attUploading = ref(false)
const attError = ref('')
const resummarizing = ref(false)

// 附件在线预览
type PreviewKind = 'image' | 'audio' | 'video' | 'text' | 'pdf'
interface PreviewState { name: string; kind: PreviewKind; url: string; attachment: Attachment; text?: string; error?: string }
const preview = ref<PreviewState | null>(null)
const previewLoading = ref(false)

const PREVIEW_EXTS: Record<string, PreviewKind> = {
  '.png': 'image', '.jpg': 'image', '.jpeg': 'image', '.gif': 'image', '.webp': 'image', '.bmp': 'image', '.svg': 'image', '.avif': 'image',
  '.mp3': 'audio', '.wav': 'audio', '.m4a': 'audio', '.aac': 'audio', '.ogg': 'audio', '.flac': 'audio', '.opus': 'audio',
  '.mp4': 'video', '.webm': 'video', '.mov': 'video', '.ogv': 'video',
  '.pdf': 'pdf',
  '.txt': 'text', '.md': 'text', '.markdown': 'text', '.csv': 'text', '.json': 'text', '.log': 'text',
  '.xml': 'text', '.yml': 'text', '.yaml': 'text', '.ini': 'text', '.conf': 'text', '.srt': 'text', '.vtt': 'text',
  '.html': 'text', '.css': 'text', '.js': 'text', '.ts': 'text',
}

function previewKind(filename: string): PreviewKind | null {
  const dot = filename.lastIndexOf('.')
  if (dot < 0) return null
  return PREVIEW_EXTS[filename.slice(dot).toLowerCase()] || null
}

function canPreview(filename: string) { return !!previewKind(filename) }

function attachmentUrl(a: Attachment, inline = false) {
  const base = `/api/recordings/${route.params.id}/attachments/${a.id}/download?token=${encodeURIComponent(getToken() || '')}`
  return inline ? `${base}&inline=1` : base
}

async function openPreview(a: Attachment) {
  const kind = previewKind(a.filename)
  if (!kind) return
  preview.value = { name: a.filename, kind, url: attachmentUrl(a, kind !== 'text'), attachment: a }
  if (kind !== 'text') return
  previewLoading.value = true
  try {
    const resp = await fetch(attachmentUrl(a))
    if (!resp.ok) throw new Error(`加载失败 (${resp.status})`)
    const text = await resp.text()
    if (preview.value) {
      preview.value.text = text.length > 200_000 ? `${text.slice(0, 200_000)}\n\n…（内容过长，仅显示前 200KB）` : text
    }
  } catch (e: any) {
    if (preview.value) preview.value.error = e.message
  } finally {
    previewLoading.value = false
  }
}

function closePreview() {
  preview.value = null
  previewLoading.value = false
}

function onPreviewKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape') closePreview()
}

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

// ---------- 网页实时录制（status === 'recording' 时启用） ----------
const isLive = computed(() => rec.value?.status === 'recording')
const liveState = ref<'idle' | 'capturing' | 'stopping' | 'error'>('idle')
const liveError = ref('')
const liveElapsed = ref(0)
let liveWs: WebSocket | null = null
let liveCtx: AudioContext | null = null
let liveStream: MediaStream | null = null
let livePollTimer: number | undefined
let liveElapsedTimer: number | undefined

// AudioWorklet 处理器（内联为 Blob，避免额外文件）：把采样帧原样转发给主线程
const WORKLET_CODE = `
class PcmCapture extends AudioWorkletProcessor {
  process(inputs) {
    const ch = inputs[0] && inputs[0][0]
    if (ch && ch.length) this.port.postMessage(ch.slice(0))
    return true
  }
}
registerProcessor('pcm-capture', PcmCapture)
`

// Float32 重采样到 16kHz 并转 Int16 PCM
function resampleTo16k(input: Float32Array, srcRate: number): Int16Array {
  const ratio = srcRate / 16000
  const outLen = Math.floor(input.length / ratio)
  const out = new Int16Array(outLen)
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio
    const idx = Math.floor(pos)
    const frac = pos - idx
    const a = input[idx] || 0
    const b = input[idx + 1] ?? a
    const v = Math.max(-1, Math.min(1, a + (b - a) * frac))
    out[i] = v < 0 ? v * 0x8000 : v * 0x7fff
  }
  return out
}

async function startCapture() {
  liveError.value = ''
  liveState.value = 'capturing'
  try {
    liveStream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
    })
  } catch (e: any) {
    liveState.value = 'error'
    liveError.value = '无法访问麦克风：需要 HTTPS，或在浏览器 chrome://flags 的 insecure-origins 中把本站地址加入安全源白名单后重试'
    return
  }
  try {
    liveCtx = new AudioContext()
    const url = URL.createObjectURL(new Blob([WORKLET_CODE], { type: 'application/javascript' }))
    await liveCtx.audioWorklet.addModule(url)
    URL.revokeObjectURL(url)
    const src = liveCtx.createMediaStreamSource(liveStream)
    const node = new AudioWorkletNode(liveCtx, 'pcm-capture')
    src.connect(node)
    // 缓冲攒批后重采样发送（约每 0.25s 一批）
    let buf: number[] = []
    const rate = liveCtx.sampleRate
    node.port.onmessage = (e) => {
      const chunk = e.data as Float32Array
      for (let i = 0; i < chunk.length; i++) buf.push(chunk[i])
      if (buf.length >= Math.floor(rate / 4)) {
        const pcm = resampleTo16k(Float32Array.from(buf), rate)
        buf = []
        if (liveWs?.readyState === WebSocket.OPEN) liveWs.send(pcm.buffer)
      }
    }
    const wsProto = location.protocol === 'https:' ? 'wss' : 'ws'
    liveWs = new WebSocket(`${wsProto}://${location.host}/api/live/${route.params.id}/stream?token=${encodeURIComponent(getToken() || '')}`)
    liveWs.binaryType = 'arraybuffer'
    liveWs.onmessage = (e) => {
      try {
        const msg = JSON.parse(e.data)
        if (msg.type === 'error') liveError.value = msg.error
      } catch { /* ignore */ }
    }
    liveWs.onclose = () => {
      // 录制中连接断开：尝试重连续录（服务端保留 2 分钟会话）
      if (isLive.value && liveState.value === 'capturing') {
        setTimeout(() => { if (isLive.value && liveState.value === 'capturing') reconnectWs() }, 2000)
      }
    }
  } catch (e: any) {
    liveState.value = 'error'
    liveError.value = `音频采集初始化失败：${e.message || e}`
  }
}

function reconnectWs() {
  const wsProto = location.protocol === 'https:' ? 'wss' : 'ws'
  liveWs = new WebSocket(`${wsProto}://${location.host}/api/live/${route.params.id}/stream?token=${encodeURIComponent(getToken() || '')}`)
  liveWs.binaryType = 'arraybuffer'
  liveWs.onclose = () => {
    if (isLive.value && liveState.value === 'capturing') {
      setTimeout(() => { if (isLive.value && liveState.value === 'capturing') reconnectWs() }, 2000)
    }
  }
}

async function stopLive() {
  if (liveState.value === 'stopping') return
  liveState.value = 'stopping'
  // 通知服务端收尾（转码、起名、最终总结在服务端异步执行）
  try { liveWs?.send(JSON.stringify({ type: 'stop' })) } catch { /* ignore */ }
  try { await api.post(`/recordings/${route.params.id}/live/stop`, {}) } catch { /* ignore */ }
  stopCapture()
}

function stopCapture() {
  try { liveWs?.close() } catch { /* ignore */ }
  liveWs = null
  liveStream?.getTracks().forEach((t) => t.stop())
  liveStream = null
  liveCtx?.close().catch(() => {})
  liveCtx = null
}

function startLiveTimers() {
  const createdAt = (rec.value as any)?.created_at || Date.now()
  liveElapsedTimer = window.setInterval(() => {
    liveElapsed.value = Math.floor((Date.now() - createdAt) / 1000)
  }, 1000)
  // 录制中轮询详情：逐字稿实时增长，总结每 5 分钟刷新
  livePollTimer = window.setInterval(async () => {
    try {
      const { recording } = await api.get(`/recordings/${route.params.id}`)
      rec.value = { ...rec.value!, ...recording }
      if (recording.status !== 'recording') {
        clearInterval(livePollTimer)
        clearInterval(liveElapsedTimer)
        stopCapture()
        liveState.value = 'idle'
        await load() // 完成后加载媒体地址
      }
    } catch { /* ignore */ }
  }, 2500)
}

// 离开/刷新页面前提示：录制会中断（已上传部分会保留，2 分钟内重开可续录）
function beforeUnload(e: BeforeUnloadEvent) {
  if (isLive.value && liveState.value === 'capturing') {
    e.preventDefault()
    // 现代浏览器忽略自定义文案，但必须设置 returnValue 才会弹出原生确认框
    e.returnValue = '正在录制中，离开页面将中断录制（已录内容会保留）。确定离开吗？'
    return e.returnValue
  }
}

const summaryHtml = computed(() => {
  if (!rec.value?.summary) return ''
  const blocks = rec.value.summary.split(/\n\s*\n/).map((block, index) =>
    `<section data-summary-block="${index}">${marked.parse(block, { async: false })}</section>`,
  ).join('')
  return DOMPurify.sanitize(blocks)
})

const activeSeg = computed(() => {
  const segs = rec.value?.transcript?.segments || []
  return segs.findIndex((s) => s.start != null && s.end != null && currentTime.value >= s.start && currentTime.value < s.end)
})
const citedSegment = ref(-1)

function seekFromCitation() {
  const seconds = Number(route.query.seek)
  if (route.query.source === 'transcript' && Number.isFinite(seconds) && player.value) {
    player.value.currentTime = Math.max(0, seconds) + 0.01
    currentTime.value = Math.max(0, seconds)
  }
}

async function locateCitation() {
  const source = route.query.source
  if (!source) return
  await nextTick()
  if (source === 'summary') {
    summaryOpen.value = true
    await nextTick()
    const block = Number(route.query.block)
    const target = Number.isInteger(block) && block > 0
      ? document.querySelector<HTMLElement>(`[data-summary-block="${block - 1}"]`)
      : document.querySelector<HTMLElement>('.summary-card')
    target?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    target?.classList.add('citation-target')
    window.setTimeout(() => target?.classList.remove('citation-target'), 2500)
    return
  }
  if (source !== 'transcript') return
  autoScroll.value = false
  const seconds = Number(route.query.seek)
  const segments = rec.value?.transcript?.segments || []
  if (Number.isFinite(seconds)) {
    citedSegment.value = segments.reduce((found, segment, index) =>
      segment.start != null && segment.start <= seconds ? index : found, 0)
  }
  seekFromCitation()
  await nextTick()
  const target = citedSegment.value >= 0
    ? transcriptEl.value?.querySelector<HTMLElement>(`.seg[data-index="${citedSegment.value}"]`)
    : document.querySelector<HTMLElement>('.transcript-card')
  target?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  window.setTimeout(() => { citedSegment.value = -1 }, 2500)
}

async function load() {
  const { recording } = await api.get(`/recordings/${route.params.id}`)
  rec.value = recording
  titleDraft.value = recording.title
  mediaType.value = recording.is_video ? 'video' : 'audio'
  // 直连媒体接口（query 带 token），浏览器 Range 请求边下边播，不再整文件下载
  const type = recording.is_video ? 'play' : 'm4a'
  mediaUrl.value = `/api/recordings/${recording.id}/media?type=${type}&token=${encodeURIComponent(getToken() || '')}`
  await locateCitation()
}

function onTimeUpdate(e: Event) {
  currentTime.value = (e.target as HTMLMediaElement).currentTime
  if (!autoScroll.value || activeSeg.value < 0) return
  nextTick(() => {
    // 只滚动逐字稿容器本身，避免 scrollIntoView 连带滚动整个页面
    const box = transcriptEl.value
    const el = box?.querySelector('.seg.active') as HTMLElement | null
    if (!box || !el) return
    const boxRect = box.getBoundingClientRect()
    const elRect = el.getBoundingClientRect()
    if (elRect.top < boxRect.top) {
      box.scrollTo({ top: box.scrollTop + elRect.top - boxRect.top - 8, behavior: 'smooth' })
    } else if (elRect.bottom > boxRect.bottom) {
      box.scrollTo({ top: box.scrollTop + elRect.bottom - boxRect.bottom + 8, behavior: 'smooth' })
    }
  })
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

function downloadMarkdown(kind: 'summary' | 'transcript' | 'all') {
  const recording = rec.value!
  const summary = recording.summary?.trim() || ''
  const transcript = recording.transcript?.segments?.length
    ? recording.transcript.segments.map((seg) => {
      const time = seg.start == null ? '--:--' : fmtDuration(seg.start)
      const speaker = seg.speaker == null ? '' : ` 说话人 ${seg.speaker + 1}`
      return `**[${time}]${speaker}** ${seg.text}`
    }).join('\n\n')
    : ''
  if (kind === 'summary' && !summary) return
  if (kind === 'transcript' && !transcript) return
  if (kind === 'all' && !summary && !transcript) return

  const label = kind === 'all' ? '总结与逐字稿' : kind === 'summary' ? '总结' : '逐字稿'
  const content = kind === 'all'
    ? `# ${recording.title}\n\n---\n\n## AI 总结\n\n---\n\n${summary || '暂无总结'}\n\n---\n\n## 逐字稿\n\n---\n\n${transcript || '暂无逐字稿'}\n`
    : `# ${recording.title}\n\n## ${kind === 'summary' ? 'AI 总结' : '逐字稿'}\n\n${kind === 'summary' ? summary : transcript}\n`
  const url = URL.createObjectURL(new Blob([content], { type: 'text/markdown;charset=utf-8' }))
  const a = document.createElement('a')
  a.href = url
  a.download = `${recording.title.replace(/[\\/:*?"<>|\r\n]/g, '_')}-${label}.md`
  document.body.appendChild(a)
  a.click()
  a.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 0)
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

watch(() => route.fullPath, async () => {
  if (rec.value?.id !== route.params.id) {
    await load()
    loadAttachments()
  } else await locateCitation()
})

onMounted(async () => {
  await load()
  groups.value = (await api.get('/groups')).groups
  loadAttachments()
  // 录制中的记录：自动开始采集与轮询
  if (rec.value?.status === 'recording') {
    startLiveTimers()
    window.addEventListener('beforeunload', beforeUnload)
    startCapture()
  }
  window.addEventListener('keydown', onPreviewKeydown)
})
onUnmounted(() => {
  clearInterval(pollTimer)
  clearInterval(livePollTimer)
  clearInterval(liveElapsedTimer)
  window.removeEventListener('beforeunload', beforeUnload)
  window.removeEventListener('keydown', onPreviewKeydown)
  // 组件卸载只断开本地采集连接，服务端会话保留 2 分钟可重连续录
  stopCapture()
})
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
        <button class="ghost small" title="带着本录音的上下文与 AI 讨论" @click="openChat(rec.id)">AI 讨论</button>
        <button class="ghost small" :disabled="!rec.summary && !rec.transcript?.segments?.length" @click="downloadMarkdown('all')">导出全部 MD</button>
        <button class="ghost small" @click="downloadM4a">下载 m4a</button>
        <button class="ghost small" :disabled="reprocessing" @click="reprocess">
          {{ reprocessing ? '重新处理中…' : '重新处理' }}
        </button>
      </div>
      <p v-if="reprocessing" class="muted" style="margin: 12px 0 0">
        当前状态：{{ rec.status }} {{ rec.status === 'done' || rec.status === 'error' ? '' : `${(rec as any).progress ?? ''}%` }}
      </p>
    </div>

    <div v-if="isLive" class="card live-panel">
      <div class="live-status">
        <span class="live-dot"></span>
        <strong>录制中</strong>
        <span class="muted">{{ fmtDuration(liveElapsed) }}</span>
        <span v-if="liveState === 'capturing'" class="muted">正在采集并实时转写，总结每 5 分钟自动刷新</span>
        <span v-else-if="liveState === 'stopping'" class="muted">正在收尾（转码、最终总结）…</span>
      </div>
      <p v-if="liveError" class="error-text">{{ liveError }}</p>
      <div class="row" style="gap: 8px">
        <button v-if="liveState === 'error' || liveState === 'idle'" @click="startCapture">开始采集</button>
        <button v-if="liveState === 'capturing'" class="danger" @click="stopLive">■ 停止录制</button>
      </div>
    </div>

    <div class="detail-grid" :class="{ 'video-grid': mediaType === 'video' }">
      <div v-if="!isLive" class="card player-box">
        <video v-if="mediaType === 'video'" :src="mediaUrl" controls ref="player" @loadedmetadata="seekFromCitation" @timeupdate="onTimeUpdate"></video>
        <audio v-else :src="mediaUrl" controls ref="player" @loadedmetadata="seekFromCitation" @timeupdate="onTimeUpdate"></audio>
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
          <div class="row" style="gap: 10px">
            <button class="ghost small" :disabled="!rec.summary" @click.stop="downloadMarkdown('summary')">导出 MD</button>
            <span class="toggle-hint">
              {{ summaryOpen ? '收起' : '展开' }}
              <span class="chevron">▾</span>
            </span>
          </div>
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

      <div class="card transcript-card">
        <div class="section-head">
          <h3>逐字稿</h3>
          <div class="row" style="gap: 10px">
            <label class="muted row" style="gap: 6px">
              <input type="checkbox" v-model="autoScroll" /> 跟随播放滚动
            </label>
            <button class="ghost small" :disabled="!rec.transcript?.segments?.length" @click="downloadMarkdown('transcript')">导出 MD</button>
          </div>
        </div>
        <div class="transcript" ref="transcriptEl">
          <template v-if="rec.transcript?.segments?.length">
            <div v-for="(seg, i) in rec.transcript.segments" :key="i" class="seg" :data-index="i"
                 :class="{ active: i === activeSeg, cited: i === citedSegment, 'citation-target': i === citedSegment, untimed: seg.start == null }" @click="seek(seg)">
              <span class="t">{{ seg.start == null ? '--:--' : fmtDuration(seg.start) }}</span>
              <span v-if="seg.speaker != null" class="speaker" :class="`spk-${seg.speaker % 6}`">说话人{{ seg.speaker + 1 }}</span>
              <span>{{ seg.text }}</span>
            </div>
          </template>
          <p v-else class="muted" style="margin: 0">暂无逐字稿</p>
        </div>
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
        <div
          v-for="a in attachments"
          :key="a.id"
          class="attachment-item"
          :class="{ previewable: canPreview(a.filename) }"
          @click="canPreview(a.filename) && openPreview(a)"
        >
          <span class="attachment-name" :title="a.filename">📎 {{ a.filename }}</span>
          <span class="muted">{{ fmtSize(a.size) }}</span>
          <span class="row" style="gap: 6px" @click.stop>
            <button class="ghost small" @click="downloadAttachment(a)">下载</button>
            <button class="danger-ghost small" @click="removeAttachment(a)">删除</button>
          </span>
        </div>
      </div>
    </div>
  </div>

  <Teleport to="body">
    <div v-if="preview" class="preview-mask" @click.self="closePreview">
      <div class="preview-dialog" role="dialog" aria-modal="true">
        <div class="preview-head">
          <span class="preview-title" :title="preview.name">📎 {{ preview.name }}</span>
          <div class="row" style="gap: 8px">
            <button class="ghost small" @click="downloadAttachment(preview.attachment)">下载</button>
            <button class="ghost small" @click="closePreview">✕</button>
          </div>
        </div>
        <div class="preview-body">
          <img v-if="preview.kind === 'image'" :src="preview.url" :alt="preview.name" />
          <audio v-else-if="preview.kind === 'audio'" :src="preview.url" controls></audio>
          <video v-else-if="preview.kind === 'video'" :src="preview.url" controls></video>
          <iframe v-else-if="preview.kind === 'pdf'" :src="preview.url" :title="preview.name"></iframe>
          <template v-else>
            <div v-if="previewLoading" class="preview-loading"><span class="spinner"></span> 正在加载…</div>
            <p v-else-if="preview.error" class="error-text preview-loading">{{ preview.error }}</p>
            <pre v-else class="preview-text">{{ preview.text }}</pre>
          </template>
        </div>
      </div>
    </div>
  </Teleport>
</template>
