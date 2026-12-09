/**
 * 阿里云百炼语音识别适配（paraformer-v2 等录音文件识别模型）。
 * // 流程：getPolicy 获取临时上传凭证 → OSS 直传（48h 临时 URL）→
 * // 提交异步转写任务（开启说话人分离）→ 轮询任务状态 →
 * // 下载结果并解析为句级时间戳（秒）+ speaker_id 的分段。
 * // 支持最长 12 小时 / 2GB，无 25MB 限制。
 */
import fs from 'node:fs'
import path from 'node:path'
import { UserSettings, Segment } from './providers'

/** 从用户的 ASR base URL 推导 DashScope 原生 API 基地址 */
function nativeBase(baseUrl: string): string {
  const b = baseUrl.replace(/\/+$/, '')
  if (b.endsWith('/compatible-mode/v1')) return b.slice(0, -'/compatible-mode/v1'.length) + '/api/v1'
  if (b.endsWith('/api/v1')) return b
  if (b.endsWith('/v1')) return b.slice(0, -3) + '/api/v1'
  return b + '/api/v1'
}

async function getUploadPolicy(apiBase: string, apiKey: string, model: string) {
  const resp = await fetch(`${apiBase}/uploads?action=getPolicy&model=${encodeURIComponent(model)}`, {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(30000),
  })
  if (!resp.ok) throw new Error(`获取上传凭证失败 (${resp.status}): ${(await resp.text()).slice(0, 200)}`)
  return (await resp.json() as any).data
}

/** 上传本地文件到百炼临时存储，返回 oss:// 临时 URL（48 小时有效） */
async function uploadTemp(apiBase: string, apiKey: string, model: string, filePath: string): Promise<string> {
  const policy = await getUploadPolicy(apiBase, apiKey, model)
  const fileName = path.basename(filePath)
  const key = `${policy.upload_dir}/${fileName}`
  const form = new FormData()
  form.append('OSSAccessKeyId', policy.oss_access_key_id)
  form.append('Signature', policy.signature)
  form.append('policy', policy.policy)
  form.append('x-oss-object-acl', policy.x_oss_object_acl)
  form.append('x-oss-forbid-overwrite', policy.x_oss_forbid_overwrite)
  form.append('key', key)
  form.append('success_action_status', '200')
  form.append('file', new Blob([fs.readFileSync(filePath)]), fileName)
  const resp = await fetch(policy.upload_host, { method: 'POST', body: form, signal: AbortSignal.timeout(10 * 60 * 1000) })
  if (!resp.ok) throw new Error(`上传文件到临时存储失败 (${resp.status}): ${(await resp.text()).slice(0, 200)}`)
  return `oss://${key}`
}

/** 阿里云百炼录音文件识别（paraformer-v2 等）：异步任务 + 说话人分离 */
export async function transcribeAliyun(
  settings: UserSettings,
  filePath: string,
  onProgress?: (msg: string) => void,
): Promise<{ text: string; segments: Segment[] }> {
  if (!settings.asr_api_key) throw new Error('未配置语音识别 API Key（请联系管理员在设置页填写）')
  const apiBase = nativeBase(settings.asr_base_url)
  const key = settings.asr_api_key
  const model = settings.asr_model || 'paraformer-v2'

  // 1. 上传临时文件
  onProgress?.('上传音频到百炼临时存储')
  const ossUrl = await uploadTemp(apiBase, key, model, filePath)

  // 2. 提交异步转写任务（开启说话人分离）
  onProgress?.('提交转写任务')
  const submit = await fetch(`${apiBase}/services/audio/asr/transcription`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      'X-DashScope-Async': 'enable',
      'X-DashScope-OssResourceResolve': 'enable',
    },
    body: JSON.stringify({
      model,
      input: { file_urls: [ossUrl] },
      parameters: { diarization_enabled: true },
    }),
    signal: AbortSignal.timeout(60000),
  })
  if (!submit.ok) throw new Error(`提交转写任务失败 (${submit.status}): ${(await submit.text()).slice(0, 300)}`)
  const taskId = (await submit.json() as any).output?.task_id
  if (!taskId) throw new Error('提交转写任务失败：未返回 task_id')

  // 3. 轮询任务状态（最长 2 小时）
  const deadline = Date.now() + 2 * 3600 * 1000
  let result: any
  for (;;) {
    await new Promise((r) => setTimeout(r, 5000))
    const q = await fetch(`${apiBase}/tasks/${taskId}`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(30000),
    })
    if (!q.ok) throw new Error(`查询转写任务失败 (${q.status})`)
    result = await q.json()
    const status = result.output?.task_status
    onProgress?.(`转写中（${status}）`)
    if (status === 'SUCCEEDED') break
    if (status === 'FAILED' || status === 'CANCELED') {
      throw new Error(`转写任务失败: ${JSON.stringify(result.output).slice(0, 300)}`)
    }
    if (Date.now() > deadline) throw new Error('转写任务超时（2 小时）')
  }

  // 4. 下载并解析结果
  const item = (result.output.results || [])[0]
  if (!item || item.subtask_status !== 'SUCCEEDED') {
    throw new Error(`转写失败: ${JSON.stringify(item || result.output).slice(0, 300)}`)
  }
  const tr = await (await fetch(item.transcription_url, { signal: AbortSignal.timeout(60000) })).json() as any

  const segments: Segment[] = []
  for (const t of tr.transcripts || []) {
    for (const s of t.sentences || []) {
      segments.push({
        start: s.begin_time != null ? s.begin_time / 1000 : null,
        end: s.end_time != null ? s.end_time / 1000 : null,
        text: (s.text || '').trim(),
        speaker: s.speaker_id ?? null,
      })
    }
  }
  segments.sort((a, b) => (a.start ?? 0) - (b.start ?? 0))
  const text = (tr.transcripts || []).map((t: any) => t.text || '').join('\n') || segments.map((s) => s.text).join('')
  return { text, segments: segments.filter((s) => s.text) }
}
