<!--
  详情页：播放器（流式加载）与逐字稿双向联动（点击跳转、播放高亮、自动滚动）、
   * 说话人着色标签、Markdown 总结渲染、m4a 下载、改名/换分组、重新处理。
-->
<script setup lang="ts">
import { ref, onMounted, onUnmounted, computed, nextTick } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { marked } from 'marked'
import DOMPurify from 'dompurify'
import { getToken, api, fmtDuration } from '../api'

interface Segment { start: number | null; end: number | null; text: string; speaker?: number | null }
interface Rec {
  id: string; title: string; is_video: number; group_id: string | null
  status: string; transcript: { text: string; segments: Segment[] } | null; summary: string | null
}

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
