<!--
  管理页（仅管理员）：用户管理（新建/删除/重置密码/磁盘占用）、
   * 全站打包导入导出、全部录音列表与删除。
-->
<script setup lang="ts">
import { ref, onMounted } from 'vue'
import { api, uploadWithProgress, fmtSize, fmtTime, fmtDuration, getToken } from '../api'

interface UserRow {
  id: string; username: string; role: string; created_at: number
  usage?: { count: number; bytes: number }
}
interface RecRow {
  id: string; title: string; orig_filename: string; is_video: number
  size: number; duration: number | null; file_time: number | null
  status: string; created_at: number; owner: string
}

const STATUS_TEXT: Record<string, string> = {
  recording: '录制中', pending: '排队中', transcoding: '转码中', transcribing: '转写中',
  summarizing: '总结中', done: '完成', error: '失败',
}

const users = ref<UserRow[]>([])
const recordings = ref<RecRow[]>([])
const newUser = ref({ username: '', password: '', role: 'user' })
const error = ref('')
const importing = ref(false)
const importInput = ref<HTMLInputElement | null>(null)
const exportIncludeOriginal = ref(false)

async function load() {
  users.value = (await api.get('/admin/disk-usage')).users
  recordings.value = (await api.get('/admin/recordings')).recordings
}

async function createUser() {
  error.value = ''
  try {
    await api.post('/admin/users', newUser.value)
    newUser.value = { username: '', password: '', role: 'user' }
    load()
  } catch (e: any) {
    error.value = e.message
  }
}

async function removeUser(u: UserRow) {
  if (!confirm(`删除用户「${u.username}」？其所有数据将一并删除。`)) return
  await api.del(`/admin/users/${u.id}`)
  load()
}

async function resetPassword(u: UserRow) {
  // 管理员重置他人密码无需原密码
  const password = prompt(`为「${u.username}」设置新密码（至少 6 位）：`)
  if (!password) return
  try {
    await api.post(`/admin/users/${u.id}/reset-password`, { password })
    alert('已重置')
  } catch (e: any) {
    alert(e.message)
  }
}

async function removeRec(r: RecRow) {
  if (!confirm(`删除「${r.title}」（属于 ${r.owner}）？相关文件将一并删除。`)) return
  await api.del(`/admin/recordings/${r.id}`)
  load()
}

function doExport() {
  const params = new URLSearchParams({ token: getToken() || '' })
  if (exportIncludeOriginal.value) params.set('includeOriginal', '1')
  const a = document.createElement('a')
  a.href = `/api/export?${params}`
  a.click()
}

async function pickImport(e: Event) {
  const file = (e.target as HTMLInputElement).files?.[0]
  if (importInput.value) importInput.value.value = ''
  if (!file) return
  const form = new FormData()
  form.append('file', file)
  importing.value = true
  error.value = ''
  try {
    const { imported } = await uploadWithProgress('/import', form, () => {})
    alert(`成功导入 ${imported} 条录音`)
    load()
  } catch (e: any) {
    error.value = e.message
  } finally {
    importing.value = false
  }
}

onMounted(load)
</script>

<template>
  <div class="page wide">
    <div class="stack">
      <div class="card">
        <h2 class="card-title">用户管理</h2>
        <div class="table-wrap">
          <table class="data">
            <thead>
              <tr>
                <th>用户名</th><th>角色</th><th>磁盘占用</th><th>创建时间</th><th></th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="u in users" :key="u.id">
                <td>{{ u.username }}</td>
                <td><span class="badge" :class="{ ok: u.role === 'admin' }">{{ u.role === 'admin' ? '管理员' : '用户' }}</span></td>
                <td class="muted">{{ u.usage ? `${u.usage.count} 条 / ${fmtSize(u.usage.bytes)}` : '-' }}</td>
                <td class="muted">{{ fmtTime(u.created_at) }}</td>
                <td class="actions">
                  <button class="ghost small" @click="resetPassword(u)">重置密码</button>
                  <button class="danger-ghost small" style="margin-left: 8px" @click="removeUser(u)">删除</button>
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        <div class="form-section">
          <h3>新建用户</h3>
          <div class="row" style="flex-wrap: wrap">
            <input v-model="newUser.username" placeholder="用户名" />
            <input v-model="newUser.password" type="password" placeholder="密码（至少 6 位）" />
            <select v-model="newUser.role">
              <option value="user">用户</option>
              <option value="admin">管理员</option>
            </select>
            <button @click="createUser">创建</button>
          </div>
        </div>
      </div>

      <div class="card">
        <h2 class="card-title">导入导出</h2>
        <div class="row" style="flex-wrap: wrap; margin-bottom: 10px">
          <button class="ghost" @click="doExport">导出全站打包</button>
          <label class="muted row" style="gap: 6px">
            <input type="checkbox" v-model="exportIncludeOriginal" /> 包含原始视频（体积较大）
          </label>
          <input ref="importInput" type="file" accept=".zip" style="display: none" @change="pickImport" />
          <button class="ghost" :disabled="importing" @click="importInput?.click()">
            {{ importing ? '导入中…' : '导入打包' }}
          </button>
        </div>
        <p class="muted" style="margin: 0">导出包含所有用户的录音、逐字稿、总结与分组；导入时按用户名还原归属，用户不存在则归入当前管理员。</p>
      </div>

      <div class="card">
        <h2 class="card-title">全部录音</h2>
        <div class="table-wrap">
          <table class="data">
            <thead>
              <tr>
                <th>标题</th><th>所属用户</th><th>时间</th><th>大小</th><th>时长</th><th>状态</th><th></th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="r in recordings" :key="r.id">
                <td class="cell-title" :title="r.title">{{ r.is_video ? '🎬' : '🎵' }} {{ r.title }}</td>
                <td>{{ r.owner }}</td>
                <td class="muted">{{ fmtTime(r.file_time || r.created_at) }}</td>
                <td class="muted">{{ fmtSize(r.size) }}</td>
                <td class="muted">{{ fmtDuration(r.duration) }}</td>
                <td><span class="badge" :class="{ ok: r.status === 'done', err: r.status === 'error' }">{{ STATUS_TEXT[r.status] || r.status }}</span></td>
                <td class="actions"><button class="danger-ghost small" @click="removeRec(r)">删除</button></td>
              </tr>
              <tr v-if="!recordings.length">
                <td colspan="7" class="empty-cell">暂无录音</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <p v-if="error" class="error-text" style="margin: 0">{{ error }}</p>
    </div>
  </div>
</template>
