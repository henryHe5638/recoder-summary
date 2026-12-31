<!--
  顶栏布局：logo、导航（录音 / 设置 / 用户管理-仅管理员）、当前用户与退出。
-->
<script setup lang="ts">
import { ref, onMounted } from 'vue'
import { useRouter, useRoute } from 'vue-router'
import { api, clearToken } from './api'
import { useTheme } from './theme'
import { uploadState, cancelTask, retryTask, resumeWithFile, recoverable, loadConfig, UploadTask } from './uploads'
import { openChat, closeChat, chatState, syncChatSessions } from './chat'
import ChatPanel from './ChatPanel.vue'

const router = useRouter()
const route = useRoute()
const username = ref('')
const role = ref('')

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
        <img class="logo-mark" src="/favicon.svg" alt="" width="36" height="36" />
        <span class="logo-text">录音转写总结</span>
      </a>
      <nav v-if="username" class="nav">
        <a class="nav-link" :class="{ active: route.path === '/' }" @click="router.push('/')">录音</a>
        <a class="nav-link" :class="{ active: chatState.open }" @click="chatState.open ? closeChat() : openChat()">AI 对话</a>
        <a class="nav-link" :class="{ active: route.path === '/settings' }" @click="router.push('/settings')">设置</a>
        <a v-if="role === 'admin'" class="nav-link" :class="{ active: route.path === '/admin' }" @click="router.push('/admin')">用户管理</a>
        <span class="user">{{ username }}</span>
        <button
          class="icon-btn"
          :title="theme === 'dark' ? '切换到亮色模式' : '切换到暗色模式'"
          :aria-label="theme === 'dark' ? '切换到亮色模式' : '切换到暗色模式'"
          @click="toggleTheme"
        >
          {{ theme === 'dark' ? '☀️' : '🌙' }}
        </button>
        <a class="nav-link" @click="logout">退出</a>
      </nav>
    </header>
    <RouterView />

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
