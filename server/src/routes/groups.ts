/**
 * 分组 CRUD。删除分组时组内录音自动转为未分组（数据库 ON DELETE SET NULL 之外手动兜底）。
 */
import { Router, Response } from 'express'
import { db, uid } from '../db'
import { authRequired, AuthedRequest } from '../auth'

export const groupsRouter = Router()
groupsRouter.use(authRequired)

groupsRouter.get('/', (req: AuthedRequest, res: Response) => {
  const groups = db.prepare(`
    SELECT g.*, (SELECT COUNT(*) FROM recordings r WHERE r.group_id = g.id) AS count
    FROM groups g WHERE g.user_id = ? ORDER BY g.created_at`).all(req.user!.id)
  res.json({ groups })
})

groupsRouter.post('/', (req: AuthedRequest, res: Response) => {
  const { name } = req.body || {}
  if (!name?.trim()) return res.status(400).json({ error: '分组名必填' })
  const id = uid()
  db.prepare('INSERT INTO groups (id, user_id, name, created_at) VALUES (?, ?, ?, ?)')
    .run(id, req.user!.id, name.trim().slice(0, 100), Date.now())
  res.json({ id })
})

groupsRouter.patch('/:id', (req: AuthedRequest, res: Response) => {
  const { name } = req.body || {}
  if (!name?.trim()) return res.status(400).json({ error: '分组名必填' })
  db.prepare('UPDATE groups SET name = ? WHERE id = ? AND user_id = ?').run(name.trim().slice(0, 100), req.params.id, req.user!.id)
  res.json({ ok: true })
})

groupsRouter.delete('/:id', (req: AuthedRequest, res: Response) => {
  db.prepare('UPDATE recordings SET group_id = NULL WHERE group_id = ? AND user_id = ?').run(req.params.id, req.user!.id)
  db.prepare('DELETE FROM groups WHERE id = ? AND user_id = ?').run(req.params.id, req.user!.id)
  res.json({ ok: true })
})
