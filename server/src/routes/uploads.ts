/**
 * 分片断点续传上传协议。
 * 流程：POST /init 创建会话（返回 uploadId、chunkSize、totalChunks）
 *   → PUT /:id/chunk?index=N 逐片上传（可乱序、可重复，重传同片覆盖）
 *   → GET /:id/status 查询已收到哪些片（用于续传时跳过）
 *   → POST /:id/complete 校验完整性后合并落盘、入库并进入处理队列
 *   → DELETE /:id 取消并清理临时文件
 * 会话持久化在 data/tmp/uploads/<id>/（session.json + chunks/），服务重启不丢。
 */
import { Router, Response } from 'express'
import express from 'express'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { db, uid } from '../db'
import { DATA_DIR } from '../config'
import { authRequired, AuthedRequest } from '../auth'
import { enqueue } from '../jobs'
import { getGlobalSettings } from '../settingsStore'

export const uploadsRouter = Router()
uploadsRouter.use(authRequired)

const CHUNK_SIZE = 4 * 1024 * 1024
const SESSIONS_DIR = path.join(DATA_DIR, 'tmp', 'uploads')
fs.mkdirSync(SESSIONS_DIR, { recursive: true })
const VIDEO_EXTS = new Set(['.mp4', '.mov', '.mkv', '.avi', '.webm', '.flv', '.wmv', '.m4v', '.ts'])

interface Session {
  id: string; userId: string; name: string; size: number
  fileTime: number | null; groupId: string | null
  chunkSize: number; totalChunks: number; createdAt: number
}

const dirOf = (id: string) => path.join(SESSIONS_DIR, id)

function loadSession(id: string): Session | null {
  try { return JSON.parse(fs.readFileSync(path.join(dirOf(id), 'session.json'), 'utf8')) } catch { return null }
}

function saveSession(s: Session) {
  fs.mkdirSync(path.join(dirOf(s.id), 'chunks'), { recursive: true })
  fs.writeFileSync(path.join(dirOf(s.id), 'session.json'), JSON.stringify(s))
}

function receivedIndexes(id: string): number[] {
  try {
    return fs.readdirSync(path.join(dirOf(id), 'chunks')).map((f) => Number(f)).filter((n) => Number.isInteger(n))
  } catch { return [] }
}

function owned(req: AuthedRequest, res: Response): Session | null {
  const s = loadSession(req.params.id)
  if (!s || s.userId !== req.user!.id) { res.status(404).json({ error: '上传会话不存在' }); return null }
  return s
}

// 创建上传会话
uploadsRouter.post('/init', (req: AuthedRequest, res: Response) => {
  const { name, size, fileTime, groupId } = req.body || {}
  if (!name || !size || size <= 0) return res.status(400).json({ error: '文件名和大小必填' })
  if (size > 4 * 1024 * 1024 * 1024) return res.status(400).json({ error: '文件超过 4GB 限制' })
  const s: Session = {
    id: crypto.randomUUID(), userId: req.user!.id, name: String(name), size: Number(size),
    fileTime: fileTime || null, groupId: groupId || null,
    chunkSize: CHUNK_SIZE, totalChunks: Math.ceil(Number(size) / CHUNK_SIZE), createdAt: Date.now(),
  }
  saveSession(s)
  res.json({ uploadId: s.id, chunkSize: s.chunkSize, totalChunks: s.totalChunks })
})

// 上传单个分片（重复上传同 index 直接覆盖，天然支持重试）
// type 用函数匹配一切：浏览器对某些扩展名（如 m4a）嗅不出 MIME 时 fetch 不会带 Content-Type，
// 默认的 '*/*' 匹配会因缺 Content-Type 跳过解析，导致 req.body 变成 {}
uploadsRouter.put('/:id/chunk', express.raw({ type: () => true, limit: '8mb' }), (req: AuthedRequest, res: Response) => {
  const s = owned(req, res)
  if (!s) return
  const index = Number(req.query.index)
  if (!Number.isInteger(index) || index < 0 || index >= s.totalChunks) return res.status(400).json({ error: '分片序号非法' })
  const body = req.body
  if (!Buffer.isBuffer(body) || body.length === 0) return res.status(400).json({ error: '分片内容为空' })
  fs.writeFileSync(path.join(dirOf(s.id), 'chunks', String(index)), body)
  res.json({ received: receivedIndexes(s.id) })
})

// 查询已收到的分片（前端续传时调用，跳过这些片）
uploadsRouter.get('/:id/status', (req: AuthedRequest, res: Response) => {
  const s = owned(req, res)
  if (!s) return
  res.json({ received: receivedIndexes(s.id), totalChunks: s.totalChunks, chunkSize: s.chunkSize })
})

// 合并完成：校验齐全 → 按序拼接 → 移入录音文件夹、入库、入队处理
uploadsRouter.post('/:id/complete', (req: AuthedRequest, res: Response) => {
  const s = owned(req, res)
  if (!s) return
  const received = receivedIndexes(s.id)
  const missing = Array.from({ length: s.totalChunks }, (_, i) => i).filter((i) => !received.includes(i))
  if (missing.length) return res.status(400).json({ error: `缺少 ${missing.length} 个分片`, missing })

  const tmpFile = path.join(dirOf(s.id), 'assembled')
  fs.writeFileSync(tmpFile, '')
  for (let i = 0; i < s.totalChunks; i++) {
    fs.appendFileSync(tmpFile, fs.readFileSync(path.join(dirOf(s.id), 'chunks', String(i))))
  }

  const id = uid()
  const origName = Buffer.from(s.name, 'latin1').toString('utf8')
  const title = origName.replace(/\.[^.]+$/, '')
  const isVideo = VIDEO_EXTS.has(path.extname(origName).toLowerCase()) ? 1 : 0
  const dir = path.join(DATA_DIR, 'recordings', id)
  fs.mkdirSync(dir, { recursive: true })
  const origPath = path.join(dir, `source${path.extname(origName)}`)
  fs.renameSync(tmpFile, origPath)
  db.prepare(`INSERT INTO recordings
    (id, user_id, group_id, title, orig_filename, orig_path, is_video, size, file_time, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`)
    .run(id, s.userId, s.groupId, title, origName, origPath, isVideo, s.size, s.fileTime, Date.now())
  fs.rmSync(dirOf(s.id), { recursive: true, force: true })
  enqueue(id)
  res.json({ id })
})

// 取消上传：清理临时分片
uploadsRouter.delete('/:id', (req: AuthedRequest, res: Response) => {
  const s = owned(req, res)
  if (!s) return
  fs.rmSync(dirOf(s.id), { recursive: true, force: true })
  res.json({ ok: true })
})

// 上传配置（所有登录用户可读）：并行数由管理员在设置页配置
uploadsRouter.get('/config', (_req: AuthedRequest, res: Response) => {
  const concurrency = Number((getGlobalSettings() as any).upload_concurrency) || 2
  res.json({ concurrency: Math.max(1, Math.min(10, concurrency)) })
})
