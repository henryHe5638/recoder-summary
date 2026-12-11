/**
 * 设置路由。
 * // GET/PUT /：全局模型配置（仅管理员）；
 * // POST /models：代理请求目标服务 GET /models 拉取可用模型列表（前端下拉建议）；
 * // GET /usage：当前用户自己的磁盘占用（所有角色）。
 */
import { Router, Response } from 'express'
import { authRequired, adminRequired, AuthedRequest } from '../auth'
import { getGlobalSettings, updateGlobalSettings } from '../settingsStore'
import { diskUsage } from '../usage'

export const settingsRouter = Router()
settingsRouter.use(authRequired)

const FIELDS = ['asr_provider', 'asr_base_url', 'asr_api_key', 'asr_model', 'asr_realtime_model', 'llm_base_url', 'llm_api_key', 'llm_model', 'upload_concurrency'] as const

// 模型配置：仅管理员可读写（全局生效）
settingsRouter.get('/', adminRequired, (_req: AuthedRequest, res: Response) => {
  const s = getGlobalSettings() as any
  const out: Record<string, any> = {}
  for (const f of FIELDS) out[f] = s[f] ?? (f === 'asr_provider' ? 'openai' : f === 'upload_concurrency' ? 2 : f === 'asr_realtime_model' ? 'paraformer-realtime-v2' : '')
  res.json({ settings: out })
})

settingsRouter.put('/', adminRequired, (req: AuthedRequest, res: Response) => {
  updateGlobalSettings(req.body || {})
  res.json({ ok: true })
})

// 从目标服务拉取可用模型列表（OpenAI 兼容的 GET /models）
settingsRouter.post('/models', adminRequired, async (req: AuthedRequest, res: Response) => {
  const { baseUrl, apiKey } = req.body || {}
  if (!baseUrl || !apiKey) return res.status(400).json({ error: '请先填写 Base URL 和 API Key' })
  try {
    const resp = await fetch(`${String(baseUrl).replace(/\/+$/, '')}/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(15000),
    })
    if (!resp.ok) return res.status(400).json({ error: `拉取失败：目标服务返回 ${resp.status}` })
    const data = await resp.json() as any
    const models = (data.data || []).map((m: any) => m.id).filter(Boolean).sort()
    res.json({ models })
  } catch (e: any) {
    res.status(400).json({ error: `拉取失败：${e.message}` })
  }
})

// 当前用户自己的磁盘占用（所有角色可用）
settingsRouter.get('/usage', (req: AuthedRequest, res: Response) => {
  res.json({ usage: diskUsage(req.user!.id) })
})
