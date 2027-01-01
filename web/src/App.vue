<!--
  顶栏布局：logo、导航（录音 / 设置 / 用户管理-仅管理员）、当前用户与退出。
  AI 对话入口为全局右下角悬浮按钮，各页面共用。
-->
<script setup lang="ts">
import { ref, computed, onMounted } from 'vue'
import { useRouter, useRoute } from 'vue-router'
import { api, clearToken } from './api'
import { useTheme } from './theme'
import { uploadState, cancelTask, retryTask, resumeWithFile, recoverable, loadConfig, UploadTask } from './uploads'
import { openChat, chatState, syncChatSessions } from './chat'
import ChatPanel from './ChatPanel.vue'

const router = useRouter()
const route = useRoute()
const username = ref('')
const role = ref('')
const initial = computed(() => (username.value || '?').slice(0, 1).toUpperCase())
const detailRecId = computed(() =>
  route.path.startsWith('/recording/') && route.params.id ? String(route.params.id) : '',
)

const { theme, toggle: toggleTheme } = useTheme()

// 全局上传面板：恢复刷前遗留会话时需要用户重新选择同名文件
const resumeInput = ref<HTMLInputElement | null>(null)
let pendingDesc: { uploadId: string; name: string; size: number; lastModified: number; groupId: string | null } | null = null

function percent(t: UploadTask): number {
  return t.totalChunks ? Math.round((t.done / t.totalChunks) * 100) : 0
}

function pickResume(desc: (typeof recoverable)[number]) {
  pendingDesc = desc
  resumeInput.value?.click()
}

function onResumePick(e: Event) {
  const file = (e.target as HTMLInputElement).files?.[0]
  ;(e.target as HTMLInputElement).value = ''
  if (!file || !pendingDesc) return
  const err = resumeWithFile(file, pendingDesc)
  if (err) alert(err)
  pendingDesc = null
}

function statusText(t: UploadTask): string {
  switch (t.status) {
    case 'queued': return '排队中'
    case 'init': return '初始化…'
    case 'uploading': return `${percent(t)}% (${t.done}/${t.totalChunks} 片)`
    case 'merging': return '合并中…'
    case 'done': return '✓ 完成'
    case 'error': return '失败'
    default: return t.status
  }
}

onMounted(async () => {
  loadConfig()  // 上传并行数（管理员配置）
  if (router.currentRoute.value.path === '/login') return
  try {
    const { user } = await api.get('/auth/me')
    username.value = user.username
    role.value = user.role
    syncChatSessions()
  } catch { /* 未登录时路由守卫会跳转 */ }
})

function logout() {
  clearToken()
  router.push('/login')
}
</script>

<template>
  <div class="layout">
    <header v-if="route.path !== '/login'" class="topbar">
      <a class="logo" @click="router.push('/')">
        <img class="logo-mark" src="/favicon.svg" alt="" width="40" height="40" />
        <span class="logo-text">
          <span class="logo-title">录音转写总结</span>
          <span class="logo-sub">录音转写，智能总结</span>
        </span>
      </a>
      <nav v-if="username" class="nav">
        <div class="nav-links">
        <a class="nav-link" :class="{ active: route.path === '/' }" @click="router.push('/')">
          <svg class="nav-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0"/><path d="M12 17v4M8 21h8"/></svg>
          录音
        </a>
        <a class="nav-link" :class="{ active: route.path === '/settings' }" @click="router.push('/settings')">
          <svg class="nav-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/></svg>
          设置
        </a>
        <a v-if="role === 'admin'" class="nav-link" :class="{ active: route.path === '/admin' }" @click="router.push('/admin')">
          <svg class="nav-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>
          用户管理
        </a>
        </div>
        <div class="nav-right">
          <button
            class="icon-btn"
            :title="theme === 'dark' ? '切换到亮色模式' : '切换到暗色模式'"
            :aria-label="theme === 'dark' ? '切换到亮色模式' : '切换到暗色模式'"
            @click="toggleTheme"
          >
            <svg v-if="theme === 'dark'" class="nav-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>
            <svg v-else class="nav-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>
          </button>
          <div class="user-chip">
            <span class="avatar">{{ initial }}</span>
            <span class="user-meta">
              <span class="user-name">{{ username }}</span>
              <span class="user-role">{{ role === 'admin' ? '管理员' : '用户' }}</span>
            </span>
          </div>
          <button class="ghost small logout-btn" @click="logout">退出登录</button>
        </div>
      </nav>
    </header>
    <RouterView />

    <!-- AI 对话悬浮入口（全局，各页面共用） -->
    <button
      v-if="route.path !== '/login' && username && !chatState.open"
      class="chat-fab"
      title="AI 对话"
      aria-label="打开 AI 对话"
      @click="detailRecId ? openChat(detailRecId) : openChat()"
    >
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
      <span>AI 对话</span>
    </button>

    <!-- 全局上传面板：切页不中断，显示在每个页面右下角 -->
    <div v-if="uploadState.tasks.length || recoverable.length" class="upload-panel">
      <input ref="resumeInput" type="file" style="display: none" @change="onResumePick" />
      <div v-for="t in uploadState.tasks" :key="t.key" class="upload-item">
        <div class="upload-name" :title="t.name">{{ t.name }}</div>
        <div class="progress-outer" style="flex: 1">
          <div class="progress-inner" :class="{ err: t.status === 'error' }" :style="{ width: percent(t) + '%' }"></div>
        </div>
        <span class="upload-status" :class="{ err: t.status === 'error' }" :title="t.error">{{ statusText(t) }}</span>
        <button v-if="t.status === 'error'" class="ghost small" title="继续（补传缺失分片）" @click="retryTask(t)">继续</button>
        <button v-if="['queued','init','uploading','merging'].includes(t.status)" class="ghost small" title="停止上传" @click="cancelTask(t)">✕</button>
      </div>
      <div v-for="d in recoverable" :key="d.uploadId" class="upload-item recoverable">
        <div class="upload-name" :title="d.name">{{ d.name }}</div>
        <span class="upload-status" style="color: #b45309">刷新中断</span>
        <button class="ghost small" @click="pickResume(d)">选择文件续传</button>
        <button class="ghost small" title="放弃该会话" @click="cancelTask({ uploadId: d.uploadId, key: d.uploadId, status: 'cancelled' } as UploadTask)">✕</button>
      </div>
    </div>

    <!-- AI 对话右侧抽屉（全局） -->
    <ChatPanel />
  </div>
</template>
