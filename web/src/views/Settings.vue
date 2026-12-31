<!--
  设置页：修改密码（需原密码）、我的磁盘占用、
   * 全局模型配置（仅管理员：服务商类型 / Base URL / Key / 模型，可拉取模型列表）。
-->
<script setup lang="ts">
import { ref, onMounted } from 'vue'
import { api, fmtSize } from '../api'

const role = ref('')
const form = ref({
  asr_provider: 'openai',
  asr_base_url: '', asr_api_key: '', asr_model: '', asr_realtime_model: 'paraformer-realtime-v2',
  llm_base_url: '', llm_api_key: '', llm_model: '',
  upload_concurrency: 2 as number | string,
})
const saved = ref(false)
const error = ref('')
const usage = ref<{ count: number; bytes: number } | null>(null)
const asrModels = ref<string[]>([])
const llmModels = ref<string[]>([])
const fetching = ref({ asr: false, llm: false })
const fetchMsg = ref({ asr: '', llm: '' })

async function fetchModels(kind: 'asr' | 'llm') {
  const baseUrl = kind === 'asr' ? form.value.asr_base_url : form.value.llm_base_url
  const apiKey = kind === 'asr' ? form.value.asr_api_key : form.value.llm_api_key
  fetching.value[kind] = true
  fetchMsg.value[kind] = ''
  try {
    const { models } = await api.post('/settings/models', { baseUrl, apiKey })
    if (kind === 'asr') asrModels.value = models
    else llmModels.value = models
    fetchMsg.value[kind] = models.length ? `已获取 ${models.length} 个模型` : '该服务未返回模型列表，请手动填写'
  } catch (e: any) {
    fetchMsg.value[kind] = e.message
  } finally {
    fetching.value[kind] = false
  }
}

const pwd = ref({ oldPassword: '', newPassword: '', confirm: '' })
const pwdMsg = ref('')
const pwdErr = ref('')

onMounted(async () => {
  try {
    const { user } = await api.get('/auth/me')
    role.value = user.role
    if (user.role === 'admin') {
      form.value = (await api.get('/settings')).settings
    }
    usage.value = (await api.get('/settings/usage')).usage
  } catch (e: any) {
    error.value = e.message
  }
})

async function save() {
  saved.value = false
  error.value = ''
  try {
    await api.put('/settings', form.value)
    saved.value = true
    setTimeout(() => (saved.value = false), 3000)
  } catch (e: any) {
    error.value = e.message
  }
}

async function changePassword() {
  pwdMsg.value = ''
  pwdErr.value = ''
  if (pwd.value.newPassword !== pwd.value.confirm) {
    pwdErr.value = '两次输入的新密码不一致'
    return
  }
  try {
    await api.post('/auth/change-password', { oldPassword: pwd.value.oldPassword, newPassword: pwd.value.newPassword })
    pwdMsg.value = '密码已修改'
    pwd.value = { oldPassword: '', newPassword: '', confirm: '' }
  } catch (e: any) {
    pwdErr.value = e.message
  }
}
</script>

<template>
  <div class="page narrow">
    <div class="stack">
      <div class="card">
        <h2 class="card-title">修改密码</h2>
        <label class="field">
          <span>原密码</span>
          <input v-model="pwd.oldPassword" type="password" autocomplete="current-password" />
        </label>
        <label class="field">
          <span>新密码（至少 6 位）</span>
          <input v-model="pwd.newPassword" type="password" autocomplete="new-password" />
        </label>
        <label class="field">
          <span>确认新密码</span>
          <input v-model="pwd.confirm" type="password" autocomplete="new-password" @keyup.enter="changePassword" />
        </label>
        <div class="save-row" style="margin-top: 6px">
          <button @click="changePassword">修改</button>
          <span v-if="pwdMsg" class="success-text">{{ pwdMsg }}</span>
          <span v-if="pwdErr" class="error-text">{{ pwdErr }}</span>
        </div>
      </div>

      <div class="card" v-if="usage">
        <h2 class="card-title">我的磁盘占用</h2>
        <div class="stat-grid">
          <div class="stat">
            <span class="stat-label">录音条数</span>
            <strong class="stat-value">{{ usage.count }}</strong>
          </div>
          <div class="stat">
            <span class="stat-label">占用空间</span>
            <strong class="stat-value">{{ fmtSize(usage.bytes) }}</strong>
          </div>
        </div>
      </div>

      <div class="card" v-if="role === 'admin'">
        <h2 class="card-title">模型配置（全局，仅管理员）</h2>
        <p class="card-subtitle">
          均为 OpenAI 兼容接口，对全站所有用户生效。语音识别可用 OpenAI Whisper API、Groq、硅基流动等；
          大模型可用 OpenAI、DeepSeek、通义、Kimi 等任何兼容 chat completions 的服务。
        </p>

        <div class="form-section">
          <h3>语音识别（转写）</h3>
          <label class="field">
            <span>服务商类型</span>
            <select v-model="form.asr_provider">
              <option value="openai">OpenAI 兼容接口（whisper 等，部分支持时间戳）</option>
              <option value="aliyun">阿里云百炼（paraformer 等，支持时间戳 + 说话人分离）</option>
            </select>
          </label>
          <p v-if="form.asr_provider === 'aliyun'" class="warn-text" style="margin-top: -4px">
            阿里云百炼：Base URL 填兼容模式地址（如 https://dashscope.aliyuncs.com/compatible-mode/v1 或你的业务空间地址），
            模型填 paraformer-v2 / fun-asr / qwen3-asr-flash-filetrans 等。转写自动开启说话人分离，建议音频不超过 2 小时。
          </p>
          <label class="field">
            <span>Base URL</span>
            <input v-model="form.asr_base_url" placeholder="https://api.openai.com/v1" />
          </label>
          <label class="field">
            <span>API Key</span>
            <input v-model="form.asr_api_key" type="password" placeholder="sk-..." />
          </label>
          <div class="field">
            <span>模型</span>
            <div class="row">
              <input v-model="form.asr_model" list="asr-models" style="flex: 1; min-width: 0" placeholder="whisper-1" />
              <button class="ghost" :disabled="fetching.asr" @click="fetchModels('asr')">
                {{ fetching.asr ? '拉取中…' : '拉取模型列表' }}
              </button>
            </div>
          </div>
          <datalist id="asr-models">
            <option v-for="m in asrModels" :key="m" :value="m" />
          </datalist>
          <p v-if="fetchMsg.asr" class="muted" style="margin-top: -6px">{{ fetchMsg.asr }}</p>
          <label v-if="form.asr_provider === 'aliyun'" class="field">
            <span>实时转写模型（网页录制用）</span>
            <input v-model="form.asr_realtime_model" placeholder="paraformer-realtime-v2" />
          </label>
          <p v-if="form.asr_provider === 'aliyun'" class="muted" style="margin-top: -8px">
            网页「● 录制」功能的实时转写模型，填阿里云百炼 realtime 系列（如 paraformer-realtime-v2）。
          </p>
        </div>

        <div class="form-section">
          <h3>大模型（总结）</h3>
          <label class="field">
            <span>Base URL</span>
            <input v-model="form.llm_base_url" placeholder="https://api.openai.com/v1" />
          </label>
          <label class="field">
            <span>API Key</span>
            <input v-model="form.llm_api_key" type="password" placeholder="sk-..." />
          </label>
          <div class="field">
            <span>模型</span>
            <div class="row">
              <input v-model="form.llm_model" list="llm-models" style="flex: 1; min-width: 0" placeholder="gpt-4o-mini" />
              <button class="ghost" :disabled="fetching.llm" @click="fetchModels('llm')">
                {{ fetching.llm ? '拉取中…' : '拉取模型列表' }}
              </button>
            </div>
          </div>
          <datalist id="llm-models">
            <option v-for="m in llmModels" :key="m" :value="m" />
          </datalist>
          <p v-if="fetchMsg.llm" class="muted" style="margin-top: -6px">{{ fetchMsg.llm }}</p>

          <h3 style="margin-top: 24px">上传</h3>
          <label class="field">
            <span>并行上传数（1-10）</span>
            <input v-model.number="form.upload_concurrency" type="number" min="1" max="10" style="width: 120px" />
          </label>
          <p class="muted" style="margin-top: -6px">同时上传的文件数，对全站用户生效。带宽有限时建议保持 2。</p>
        </div>

        <div class="save-row">
          <button @click="save">保存</button>
          <span v-if="saved" class="success-text">已保存</span>
          <span v-if="error" class="error-text">{{ error }}</span>
        </div>
      </div>
    </div>
  </div>
</template>
