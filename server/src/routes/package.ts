/**
 * 打包导出/导入（仅管理员）。
 * // 导出：zip = manifest.json（v2，含每条录音的用户名归属、元数据、逐字稿、总结）
 * //   + 各录音 m4a（可选原始文件），流式输出；
 * // 导入：解包后按用户名还原归属（用户不存在则归入导入者），分组按名称复建，
 * //   无逐字稿的记录自动重新入队处理。
 */
import { Router, Response } from 'express'
import path from 'node:path'
import fs from 'node:fs'
import crypto from 'node:crypto'
import archiver from 'archiver'
import unzipper from 'unzipper'
import multer from 'multer'
import { db, uid, RecordingRow } from '../db'
import { DATA_DIR } from '../config'
import { authRequired, adminRequired, AuthedRequest } from '../auth'
import { enqueue } from '../jobs'

export const packageRouter = Router()
// 导入导出仅管理员可用
packageRouter.use(authRequired, adminRequired)

const MANIFEST_VERSION = 2

// 打包导出（管理员）：导出全站所有用户的录音，manifest 记录每条所属用户名
packageRouter.get('/export', async (req: AuthedRequest, res: Response) => {
  const includeOriginal = (req.query as Record<string, string>).includeOriginal === '1'
  const recs = db.prepare('SELECT * FROM recordings').all() as RecordingRow[]
  const users = db.prepare('SELECT id, username FROM users').all() as any[]
  const groups = db.prepare('SELECT * FROM groups').all() as any[]
  const username = (id: string) => users.find((u) => u.id === id)?.username || null
  const groupName = (id: string | null) => groups.find((g) => g.id === id)?.name || null

  const manifest = {
    version: MANIFEST_VERSION,
    exportedAt: Date.now(),
    recordings: recs.map((r, i) => ({
      key: String(i),
      username: username(r.user_id),
      title: r.title,
      origFilename: r.orig_filename,
      isVideo: !!r.is_video,
      size: r.size,
      duration: r.duration,
      fileTime: r.file_time,
      groupName: groupName(r.group_id),
      transcript: r.transcript ? JSON.parse(r.transcript) : null,
      summary: r.summary,
      m4aFile: r.m4a_path && fs.existsSync(r.m4a_path) ? `files/${i}.m4a` : null,
      origFile: includeOriginal && r.orig_path && fs.existsSync(r.orig_path) ? `files/${i}${path.extname(r.orig_filename)}` : null,
    })),
  }

  res.setHeader('Content-Type', 'application/zip')
  res.setHeader('Content-Disposition', `attachment; filename="recordings-export-${Date.now()}.zip"`)
  const archive = archiver('zip', { zlib: { level: 6 } })
  archive.pipe(res)
  archive.append(JSON.stringify(manifest, null, 2), { name: 'manifest.json' })
  manifest.recordings.forEach((m, i) => {
    if (m.m4aFile) archive.file(recs[i].m4a_path!, { name: m.m4aFile })
    if (m.origFile) archive.file(recs[i].orig_path!, { name: m.origFile })
  })
  await archive.finalize()
})

const uploadZip = multer({ dest: path.join(DATA_DIR, 'tmp'), limits: { fileSize: 8 * 1024 * 1024 * 1024 } })

// 打包导入：上传本系统导出的 zip，还原分组 / 录音 / 逐字稿 / 总结
packageRouter.post('/import', uploadZip.single('file'), async (req: AuthedRequest, res: Response) => {
  const zipPath = req.file?.path
  if (!zipPath) return res.status(400).json({ error: '缺少 zip 文件' })
  const extractDir = path.join(DATA_DIR, 'tmp', `import-${crypto.randomUUID()}`)
  try {
    fs.mkdirSync(extractDir, { recursive: true })
    await fs.createReadStream(zipPath).pipe(unzipper.Extract({ path: extractDir })).promise()
    const manifestPath = path.join(extractDir, 'manifest.json')
    if (!fs.existsSync(manifestPath)) return res.status(400).json({ error: '不是有效的导出包（缺少 manifest.json）' })
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    if (manifest.version > MANIFEST_VERSION) return res.status(400).json({ error: '导出包版本过新，无法导入' })

    const findGroup = db.prepare('SELECT id FROM groups WHERE user_id = ? AND name = ?')
    const insGroup = db.prepare('INSERT INTO groups (id, user_id, name, created_at) VALUES (?, ?, ?, ?)')
    const findUser = db.prepare('SELECT id FROM users WHERE username = ?')
    const insRec = db.prepare(`INSERT INTO recordings
      (id, user_id, group_id, title, orig_filename, orig_path, m4a_path, is_video, size, duration, file_time, status, progress, transcript, summary, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)

    let imported = 0
    for (const m of manifest.recordings || []) {
      // v2 包记录所属用户名；用户不存在时归入当前导入的管理员
      let ownerId = req.user!.id
      if (m.username) {
        const u = findUser.get(m.username) as any
        if (u) ownerId = u.id
      }
      let groupId: string | null = null
      if (m.groupName) {
        const g = findGroup.get(ownerId, m.groupName) as any
        groupId = g?.id || (() => { const gid = uid(); insGroup.run(gid, ownerId, m.groupName, Date.now()); return gid })()
      }
      const id = uid()
      const dir = path.join(DATA_DIR, 'recordings', id)
      fs.mkdirSync(dir, { recursive: true })
      let m4aPath: string | null = null
      if (m.m4aFile && fs.existsSync(path.join(extractDir, m.m4aFile))) {
        m4aPath = path.join(dir, 'audio.m4a')
        fs.copyFileSync(path.join(extractDir, m.m4aFile), m4aPath)
      }
      let origPath: string | null = null
      if (m.origFile && fs.existsSync(path.join(extractDir, m.origFile))) {
        origPath = path.join(dir, `source${path.extname(m.origFilename || '.bin')}`)
        fs.copyFileSync(path.join(extractDir, m.origFile), origPath)
      }
      const hasTranscript = !!m.transcript
      const status = hasTranscript ? 'done' : (origPath ? 'pending' : 'error')
      insRec.run(id, ownerId, groupId, m.title || '未命名', m.origFilename || 'unknown',
        origPath, m4aPath, m.isVideo ? 1 : 0, m.size || 0, m.duration ?? null, m.fileTime ?? null,
        status, hasTranscript ? 100 : 0,
        hasTranscript ? JSON.stringify(m.transcript) : null, m.summary ?? null, Date.now())
      if (status === 'pending') enqueue(id)
      imported++
    }
    res.json({ imported })
  } catch (e: any) {
    res.status(500).json({ error: `导入失败: ${e.message}` })
  } finally {
    fs.rmSync(zipPath, { force: true })
    fs.rmSync(extractDir, { recursive: true, force: true })
  }
})
