/**
 * 鉴权与账号体系。
 * // JWT 签发/校验中间件（媒体流等无法带 header 的场景支持 query token）；
 * // authRouter：登录、查询当前用户、修改密码（需原密码）；
 * // adminRouter（仅管理员）：用户增删/重置密码（免原密码）、各用户磁盘占用、
 * // 全站录音列表与删除。
 */
import { Request, Response, NextFunction, Router } from 'express'
import jwt from 'jsonwebtoken'
import bcrypt from 'bcryptjs'
import { db, uid } from './db'
import { JWT_SECRET } from './config'
import { diskUsage } from './usage'
import { deleteFiles } from './fileStore'

export interface AuthedRequest extends Request {
  user?: { id: string; username: string; role: string }
}

export function signToken(user: { id: string; username: string; role: string }): string {
  return jwt.sign(user, JWT_SECRET, { expiresIn: '30d' })
}

export function authRequired(req: AuthedRequest, res: Response, next: NextFunction) {
  const header = req.headers.authorization || ''
  // 媒体流/下载等无法带 header 的场景允许 query 传 token
  const token = header.startsWith('Bearer ') ? header.slice(7) : (req.query.token as string) || null
  if (!token) return res.status(401).json({ error: '未登录' })
  try {
    req.user = jwt.verify(token, JWT_SECRET) as AuthedRequest['user']
    next()
  } catch {
    res.status(401).json({ error: '登录已过期' })
  }
}

export function adminRequired(req: AuthedRequest, res: Response, next: NextFunction) {
  if (req.user?.role !== 'admin') return res.status(403).json({ error: '需要管理员权限' })
  next()
}

export const authRouter = Router()

authRouter.post('/login', (req, res) => {
  const { username, password } = req.body || {}
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(username) as any
  if (!user || !bcrypt.compareSync(password || '', user.password_hash)) {
    return res.status(401).json({ error: '用户名或密码错误' })
  }
  res.json({ token: signToken({ id: user.id, username: user.username, role: user.role }), user: { id: user.id, username: user.username, role: user.role } })
})

authRouter.get('/me', authRequired, (req: AuthedRequest, res) => {
  res.json({ user: req.user })
})

authRouter.post('/change-password', authRequired, (req: AuthedRequest, res) => {
  const { oldPassword, newPassword } = req.body || {}
  if (!newPassword || newPassword.length < 6) return res.status(400).json({ error: '新密码至少 6 位' })
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user!.id) as any
  if (!bcrypt.compareSync(oldPassword || '', user.password_hash)) return res.status(400).json({ error: '原密码错误' })
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(bcrypt.hashSync(newPassword, 10), req.user!.id)
  res.json({ ok: true })
})

export const adminRouter = Router()
adminRouter.use(authRequired, adminRequired)

adminRouter.get('/users', (_req, res) => {
  const users = db.prepare('SELECT id, username, role, created_at FROM users ORDER BY created_at').all()
  res.json({ users })
})

adminRouter.post('/users', (req, res) => {
  const { username, password, role } = req.body || {}
  if (!username || !password || password.length < 6) return res.status(400).json({ error: '用户名必填，密码至少 6 位' })
  const exists = db.prepare('SELECT id FROM users WHERE username = ?').get(username)
  if (exists) return res.status(409).json({ error: '用户名已存在' })
  const id = uid()
  db.prepare('INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, username, bcrypt.hashSync(password, 10), role === 'admin' ? 'admin' : 'user', Date.now())
  db.prepare('INSERT OR IGNORE INTO settings (user_id) VALUES (?)').run(id)
  res.json({ id })
})

adminRouter.delete('/users/:id', (req: AuthedRequest, res) => {
  if (req.params.id === req.user!.id) return res.status(400).json({ error: '不能删除自己' })
  db.prepare('DELETE FROM users WHERE id = ?').run(req.params.id)
  res.json({ ok: true })
})

adminRouter.post('/users/:id/reset-password', (req, res) => {
  const { password } = req.body || {}
  if (!password || password.length < 6) return res.status(400).json({ error: '密码至少 6 位' })
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(bcrypt.hashSync(password, 10), req.params.id)
  res.json({ ok: true })
})

// 各用户磁盘占用
adminRouter.get('/disk-usage', (_req, res) => {
  const users = db.prepare('SELECT id, username, role, created_at FROM users ORDER BY created_at').all() as any[]
  res.json({ users: users.map((u) => ({ ...u, usage: diskUsage(u.id) })) })
})

// 全站录音列表（管理员）
adminRouter.get('/recordings', (_req, res) => {
  const rows = db.prepare(`
    SELECT r.id, r.title, r.orig_filename, r.is_video, r.size, r.duration, r.file_time, r.status, r.created_at,
           u.username AS owner
    FROM recordings r JOIN users u ON u.id = r.user_id
    ORDER BY COALESCE(r.file_time, r.created_at) DESC`).all()
  res.json({ recordings: rows })
})

// 管理员可删除任意用户的录音
adminRouter.delete('/recordings/:id', (req, res) => {
  const rec = db.prepare('SELECT * FROM recordings WHERE id = ?').get(req.params.id) as any
  if (!rec) return res.status(404).json({ error: '记录不存在' })
  db.prepare('DELETE FROM recordings WHERE id = ?').run(rec.id)
  deleteFiles(rec)
  res.json({ ok: true })
})
