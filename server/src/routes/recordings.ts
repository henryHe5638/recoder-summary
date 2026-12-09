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
  const { title, groupId } = req.body || {}
  if (title !== undefined) db.prepare('UPDATE recordings SET title = ? WHERE id = ?').run(String(title).slice(0, 200) || rec.title, rec.id)
  if (groupId !== undefined) db.prepare('UPDATE recordings SET group_id = ? WHERE id = ?').run(groupId || null, rec.id)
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

