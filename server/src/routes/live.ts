/**
 * 网页实时录音路由。
 * // POST /live/start 创建录制会话（需配置阿里云百炼 ASR）；
 * // POST /live/:id/stop 手动停止并收尾（转码、起名、最终总结）。
 */
import { Router, Response } from 'express'
import { db } from '../db'
import { authRequired, AuthedRequest } from '../auth'
import { getGlobalSettings } from '../settingsStore'
import { startLive, getSession, finish } from '../live'

export const liveRouter = Router()
liveRouter.use(authRequired)

// 创建录制会话
liveRouter.post('/live/start', (req: AuthedRequest, res: Response) => {
  const settings = getGlobalSettings()
  if (!settings.asr_api_key) {
    return res.status(400).json({ error: '未配置语音识别 API Key（实时转写需要阿里云百炼 ASR，请联系管理员在设置页填写）' })
  }
  const groupId = req.body?.groupId || null
  const id = startLive(req.user!.id, groupId)
  res.json({ id })
})

// 手动停止录制
liveRouter.post('/live/:id/stop', (req: AuthedRequest, res: Response) => {
  const s = getSession(req.params.id)
  const rec = db.prepare('SELECT user_id FROM recordings WHERE id = ?').get(req.params.id) as any
  if (!rec || (rec.user_id !== req.user!.id && req.user!.role !== 'admin')) {
    return res.status(404).json({ error: '记录不存在' })
  }
  if (s) void finish(s, 'user')
  res.json({ ok: true })
})
