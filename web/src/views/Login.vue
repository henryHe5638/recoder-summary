<!--
  登录页：用户名密码登录，成功后写入 token 并进入主页。
-->
<script setup lang="ts">
import { ref } from 'vue'
import { useRouter } from 'vue-router'
import { api, setToken } from '../api'
import { syncChatSessions } from '../chat'

const router = useRouter()
const username = ref('')
const password = ref('')
const error = ref('')
const loading = ref(false)

async function login() {
  error.value = ''
  loading.value = true
  try {
    const data = await api.post('/auth/login', { username: username.value, password: password.value })
    setToken(data.token)
    syncChatSessions()
    router.push('/')
  } catch (e: any) {
    error.value = e.message
  } finally {
    loading.value = false
  }
}
</script>

<template>
  <div class="login-page">
    <div class="card login-box">
      <img class="login-brand" src="/favicon.svg" alt="" width="58" height="58" />
      <h1>登录</h1>
      <p class="login-sub">录音转写总结</p>
      <input v-model="username" placeholder="用户名" autocomplete="username" @keyup.enter="login" />
      <input v-model="password" type="password" placeholder="密码" autocomplete="current-password" @keyup.enter="login" />
      <p v-if="error" class="error-text" style="margin: 0 0 10px">{{ error }}</p>
      <button :disabled="loading" @click="login">{{ loading ? '登录中…' : '登录' }}</button>
    </div>
  </div>
</template>
