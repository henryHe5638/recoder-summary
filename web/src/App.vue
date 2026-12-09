<!--
  顶栏布局：logo、导航（录音 / 设置 / 用户管理-仅管理员）、当前用户与退出。
-->
<script setup lang="ts">
import { ref, onMounted } from 'vue'
import { useRouter, useRoute } from 'vue-router'
import { api, clearToken } from './api'
import { useTheme } from './theme'

const router = useRouter()
const route = useRoute()
const username = ref('')
const role = ref('')

const { theme, toggle: toggleTheme } = useTheme()

onMounted(async () => {
  if (router.currentRoute.value.path === '/login') return
  try {
    const { user } = await api.get('/auth/me')
    username.value = user.username
    role.value = user.role
  } catch { /* 未登录时路由守卫会跳转 */ }
})

function logout() {
  clearToken()
  router.push('/login')
}
</script>

<template>
  <div class="layout">
    <header class="topbar">
      <a class="logo" @click="router.push('/')">
        <span class="logo-mark">🎙</span>
        <span class="logo-text">录音转写总结</span>
      </a>
      <nav v-if="username" class="nav">
        <a class="nav-link" :class="{ active: route.path === '/' }" @click="router.push('/')">录音</a>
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
  </div>
</template>
