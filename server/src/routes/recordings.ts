/**
 * 录音路由。
 * // 上传：先入临时目录，生成记录 id 后移入 data/recordings/<id>/source.<ext> 并入库排队；
 * // 列表：多字段排序 + 分组过滤 + 模糊搜索（标题松散匹配 / 逐字稿与总结子串匹配，
 * //   返回命中位置与前后文片段）；
 * // 详情 / 改名 / 换分组 / 删除 / 重试；
 * // media：播放流（sendFile 原生支持 Range，视频优先返回生成的 play.mp4）；
 * // download：m4a 下载。管理员可访问任意用户的录音。
 */
import { Router, Response } from 'express'
import multer from 'multer'
import path from 'node:path'
import fs from 'node:fs'
import crypto from 'node:crypto'
import { db, uid, RecordingRow } from '../db'
import { DATA_DIR } from '../config'
import { authRequired, AuthedRequest } from '../auth'
import { enqueue } from '../jobs'
import { deleteFiles } from '../fileStore'
import { getGlobalSettings } from '../settingsStore'
import { resummarizeWithAttachments } from '../providers'

export const recordingsRouter = Router()
recordingsRouter.use(authRequired)

const VIDEO_EXTS = new Set(['.mp4', '.mov', '.mkv', '.avi', '.webm', '.flv', '.wmv', '.m4v', '.ts'])
const ALLOWED_SORTS: Record<string, string> = {
  name: 'title',
  time: 'file_time',
  size: 'size',
  duration: 'duration',
  created: 'created_at',
}

const storage = multer.diskStorage({
  // 先存临时目录，拿到记录 id 后再移入独立文件夹
  destination: path.join(DATA_DIR, 'tmp'),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname)
    cb(null, `upload-${crypto.randomUUID()}${ext}`)
  },
})
const upload = multer({ storage, limits: { fileSize: 4 * 1024 * 1024 * 1024 } })

// 上传（支持多文件）。meta 为 JSON 字符串：[{ name, fileTime, groupId }]
recordingsRouter.post('/upload', upload.array('files', 50), (req: AuthedRequest, res: Response) => {
  const files = (req.files as Express.Multer.File[]) || []
  let meta: { name: string; fileTime?: number | null; groupId?: string | null }[] = []
  try { meta = JSON.parse(req.body.meta || '[]') } catch { /* ignore */ }

  const insert = db.prepare(`INSERT INTO recordings
    (id, user_id, group_id, title, orig_filename, orig_path, is_video, size, file_time, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`)
  const ids: string[] = []
  files.forEach((f, i) => {
    const m = meta[i] || { name: f.originalname }
    const id = uid()
    // 原始文件名（multer 默认 latin1，修正为 utf8）
    const origName = Buffer.from(f.originalname, 'latin1').toString('utf8')
    const title = (m.name || origName).replace(/\.[^.]+$/, '')
    const isVideo = VIDEO_EXTS.has(path.extname(origName).toLowerCase()) ? 1 : 0
    // 一条录音一个文件夹：data/recordings/<id>/source.<ext>
    const dir = path.join(DATA_DIR, 'recordings', id)
    fs.mkdirSync(dir, { recursive: true })
    const origPath = path.join(dir, `source${path.extname(origName)}`)
    fs.renameSync(f.path, origPath)
    insert.run(id, req.user!.id, m.groupId || null, title, origName, origPath, isVideo, f.size,
      m.fileTime || null, Date.now())
    ids.push(id)
    enqueue(id)
  })
  res.json({ ids })
})

// 列表：groupId（'all' 或具体 id 或 'none'），sort=name|time|size|duration|created，order=asc|desc
recordingsRouter.get('/', (req: AuthedRequest, res: Response) => {
  const { groupId = 'all', sort = 'time', order = 'desc', q = '' } = req.query as Record<string, string>
  const sortCol = ALLOWED_SORTS[sort] || 'file_time'
  const dir = order === 'asc' ? 'ASC' : 'DESC'
  const conds = ['user_id = ?']
  const params: any[] = [req.user!.id]
  if (groupId === 'none') conds.push('group_id IS NULL')
  else if (groupId !== 'all') { conds.push('group_id = ?'); params.push(groupId) }
  let matchSelect = ''
  const matchParams: any[] = []
  if (q) {
    // 模糊搜索：标题按字符顺序松散匹配（如「数推」命中「数据推送」），逐字稿/总结按子串匹配
    const loose = `%${q.split('').join('%')}%`
    const exact = `%${q}%`
    conds.push('(title LIKE ? OR transcript LIKE ? OR summary LIKE ?)')
    params.push(loose, exact, exact)
    matchSelect = ", CASE WHEN title LIKE ? THEN 'title' ELSE 'content' END AS match_in, transcript, summary"
    matchParams.push(loose)
  }
  // file_time 可能为 null，按 COALESCE 兜底
  const orderExpr = sortCol === 'file_time' ? `COALESCE(file_time, created_at) ${dir}` : `${sortCol} ${dir}`
  const rows = db.prepare(`SELECT id, group_id, title, orig_filename, is_video, size, duration, file_time, status, progress, error, created_at${matchSelect}
    FROM recordings WHERE ${conds.join(' AND ')} ORDER BY ${orderExpr}`).all(...matchParams, ...params) as any[]
  // 内容命中时截取关键词前后片段返回（不带回完整逐字稿）
  if (q) {
    for (const r of rows) {
      r.snippet = null
      if (r.match_in === 'content') {
        let source = ''
        try { source = JSON.parse(r.transcript || '{}').text || '' } catch { /* ignore */ }
        let idx = source.indexOf(q)
        if (idx < 0) { source = r.summary || ''; idx = source.indexOf(q) }
        if (idx >= 0) {
          const start = Math.max(0, idx - 30)
          r.snippet = (start > 0 ? '…' : '') + source.slice(start, idx + q.length + 30).replace(/\s+/g, ' ') + '…'
        }
      }
      delete r.transcript
      delete r.summary
    }
  }
  res.json({ recordings: rows })
})

function getOwned(req: AuthedRequest, res: Response): RecordingRow | null {
  // 管理员可访问任意用户的录音（用于全站管理）
  const rec = (req.user!.role === 'admin'
    ? db.prepare('SELECT * FROM recordings WHERE id = ?').get(req.params.id)
    : db.prepare('SELECT * FROM recordings WHERE id = ? AND user_id = ?').get(req.params.id, req.user!.id)) as RecordingRow | undefined
  if (!rec) { res.status(404).json({ error: '记录不存在' }); return null }
  return rec
}

recordingsRouter.get('/:id', (req: AuthedRequest, res: Response) => {
  const rec = getOwned(req, res)
  if (!rec) return
  res.json({ recording: { ...rec, transcript: rec.transcript ? JSON.parse(rec.transcript) : null } })
})

recordingsRouter.patch('/:id', (req: AuthedRequest, res: Response) => {
  const rec = getOwned(req, res)
  if (!rec) return
  const { title, groupId, fileTime } = req.body || {}
  if (title !== undefined) db.prepare('UPDATE recordings SET title = ? WHERE id = ?').run(String(title).slice(0, 200) || rec.title, rec.id)
  if (groupId !== undefined) db.prepare('UPDATE recordings SET group_id = ? WHERE id = ?').run(groupId || null, rec.id)
  if (fileTime !== undefined) {
    if (fileTime !== null && (!Number.isFinite(fileTime) || fileTime <= 0)) return res.status(400).json({ error: '文件时间格式不正确' })
    db.prepare('UPDATE recordings SET file_time = ? WHERE id = ?').run(fileTime, rec.id)
  }
  res.json({ ok: true })
})

recordingsRouter.delete('/:id', (req: AuthedRequest, res: Response) => {
  const rec = getOwned(req, res)
  if (!rec) return
  db.prepare('DELETE FROM recordings WHERE id = ?').run(rec.id)
  deleteFiles(rec)
  res.json({ ok: true })
})

recordingsRouter.post('/:id/retry', (req: AuthedRequest, res: Response) => {
  const rec = getOwned(req, res)
  if (!rec) return
  if (!rec.orig_path || !fs.existsSync(rec.orig_path)) return res.status(400).json({ error: '原始文件已不存在，无法重试' })
  db.prepare("UPDATE recordings SET status = 'pending', progress = 0, error = NULL WHERE id = ?").run(rec.id)
  enqueue(rec.id)
  res.json({ ok: true })
})

// 播放流（支持 Range）/ 下载
recordingsRouter.get('/:id/media', (req: AuthedRequest, res: Response) => {
  const rec = getOwned(req, res)
  if (!rec) return
  const type = req.query.type
  // type=play 返回网页可播放版本（视频优先生成的 mp4，缺失时回退原文件）
  const which = type === 'original' ? rec.orig_path
    : type === 'play' ? ((rec as any).play_path && fs.existsSync((rec as any).play_path) ? (rec as any).play_path : rec.orig_path)
    : rec.m4a_path
  if (!which || !fs.existsSync(which)) return res.status(404).json({ error: '文件不存在' })
  res.sendFile(path.resolve(which))
})

recordingsRouter.get('/:id/download', (req: AuthedRequest, res: Response) => {
  const rec = getOwned(req, res)
  if (!rec) return
  if (!rec.m4a_path || !fs.existsSync(rec.m4a_path)) return res.status(404).json({ error: 'm4a 尚未生成' })
  res.download(rec.m4a_path, `${rec.title}.m4a`)
})

// ---------- 补充附件 ----------
// 一个录音可挂多个附件，文件存在 data/recordings/<录音id>/attachments/；
// 文本类附件（或可被 UTF-8 读取的文件）可参与「结合附件重新总结」。

interface AttachmentRow {
  id: string; recording_id: string; user_id: string
  filename: string; path: string; size: number; created_at: number
}

const attStorage = multer.diskStorage({
  destination: path.join(DATA_DIR, 'tmp'),
  filename: (_req, file, cb) => cb(null, `att-${crypto.randomUUID()}${path.extname(file.originalname)}`),
})
const attUpload = multer({ storage: attStorage, limits: { fileSize: 50 * 1024 * 1024 } })

// 附件列表
recordingsRouter.get('/:id/attachments', (req: AuthedRequest, res: Response) => {
  const rec = getOwned(req, res)
  if (!rec) return
  const rows = db.prepare('SELECT id, filename, size, created_at FROM attachments WHERE recording_id = ? ORDER BY created_at DESC')
    .all(rec.id) as Partial<AttachmentRow>[]
  res.json({ attachments: rows })
})

// 上传附件（多文件）
recordingsRouter.post('/:id/attachments', attUpload.array('files', 20), (req: AuthedRequest, res: Response) => {
  const rec = getOwned(req, res)
  if (!rec) return
  const files = (req.files as Express.Multer.File[]) || []
  if (!files.length) return res.status(400).json({ error: '没有文件' })
  const dir = path.join(DATA_DIR, 'recordings', rec.id, 'attachments')
  fs.mkdirSync(dir, { recursive: true })
  const insert = db.prepare('INSERT INTO attachments (id, recording_id, user_id, filename, path, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
  const saved: { id: string; filename: string; size: number }[] = []
  for (const f of files) {
    const id = uid()
    const filename = Buffer.from(f.originalname, 'latin1').toString('utf8')
    const dest = path.join(dir, `${id}${path.extname(filename)}`)
    fs.renameSync(f.path, dest)
    insert.run(id, rec.id, req.user!.id, filename, dest, f.size, Date.now())
    saved.push({ id, filename, size: f.size })
  }
  res.json({ attachments: saved })
})

// 下载附件
recordingsRouter.get('/:id/attachments/:attId/download', (req: AuthedRequest, res: Response) => {
  const rec = getOwned(req, res)
  if (!rec) return
  const att = db.prepare('SELECT * FROM attachments WHERE id = ? AND recording_id = ?').get(req.params.attId, rec.id) as AttachmentRow | undefined
  if (!att || !fs.existsSync(att.path)) return res.status(404).json({ error: '附件不存在' })
  if (req.query.inline === '1') {
    // 供图片/音视频/PDF 在线预览：inline 而非触发下载
    res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(att.filename)}`)
    return res.sendFile(path.resolve(att.path))
  }
  res.download(att.path, att.filename)
})

// 删除附件
recordingsRouter.delete('/:id/attachments/:attId', (req: AuthedRequest, res: Response) => {
  const rec = getOwned(req, res)
  if (!rec) return
  const att = db.prepare('SELECT * FROM attachments WHERE id = ? AND recording_id = ?').get(req.params.attId, rec.id) as AttachmentRow | undefined
  if (!att) return res.status(404).json({ error: '附件不存在' })
  db.prepare('DELETE FROM attachments WHERE id = ?').run(att.id)
  try { fs.unlinkSync(att.path) } catch { /* ignore */ }
  res.json({ ok: true })
})

/** 读取附件文本内容：文本类直接读 UTF-8；二进制文件返回 null（不参与总结） */
function extractAttachmentText(filePath: string): string | null {
  try {
    const buf = fs.readFileSync(filePath)
    if (buf.includes(0)) return null // 含 NUL 字节视为二进制
    const text = buf.toString('utf8').trim()
    if (!text) return null
    return text.slice(0, 15000)
  } catch {
    return null
  }
}

// 图片附件走多模态输入；超过 5MB 的图片跳过（base64 后请求体过大）
const IMAGE_EXTS: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp',
}
const IMAGE_MAX_BYTES = 5 * 1024 * 1024

function extractAttachmentImage(filePath: string, filename: string): { mime: string; base64: string } | null {
  const mime = IMAGE_EXTS[path.extname(filename).toLowerCase()]
  if (!mime) return null
  try {
    const stat = fs.statSync(filePath)
    if (stat.size > IMAGE_MAX_BYTES) return null
    return { mime, base64: fs.readFileSync(filePath).toString('base64') }
  } catch {
    return null
  }
}

// 结合附件重新总结：原总结 + 逐字稿 + 附件文本/图片 → LLM 输出更新后的总结
recordingsRouter.post('/:id/resummarize', async (req: AuthedRequest, res: Response) => {
  const rec = getOwned(req, res)
  if (!rec) return
  const settings = getGlobalSettings()
  if (!settings.llm_api_key) return res.status(400).json({ error: '未配置大模型 API Key（请联系管理员在设置页填写）' })
  const atts = db.prepare('SELECT * FROM attachments WHERE recording_id = ?').all(rec.id) as AttachmentRow[]
  const readable = atts
    .map((a) => ({ name: a.filename, text: extractAttachmentText(a.path), image: extractAttachmentImage(a.path, a.filename) }))
    .filter((a) => a.text || a.image)
  if (!readable.length) return res.status(400).json({ error: '没有可用的附件（支持文本类和 5MB 以内的图片附件参与总结）' })
  let transcriptText = ''
  try { transcriptText = JSON.parse(rec.transcript || '{}').text || '' } catch { /* ignore */ }
  try {
    const summary = await resummarizeWithAttachments(settings, transcriptText, rec.summary || '', readable)
    db.prepare('UPDATE recordings SET summary = ? WHERE id = ?').run(summary, rec.id)
    res.json({ summary })
  } catch (e: any) {
    res.status(500).json({ error: e.message || '总结失败' })
  }
})

