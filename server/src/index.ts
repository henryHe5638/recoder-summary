/**
 * 服务入口。挂载 API 路由、生产模式下静态托管前端构建产物、统一错误处理。
 * // 启动时恢复上次中断（非 done/error 状态）的任务。
 */
import express from 'express'
import cors from 'cors'
import path from 'node:path'
import fs from 'node:fs'
import http from 'node:http'
import { PORT, WEB_DIST } from './config'
import { authRouter, adminRouter } from './auth'
import { recordingsRouter } from './routes/recordings'
import { groupsRouter } from './routes/groups'
import { settingsRouter } from './routes/settings'
import { packageRouter } from './routes/package'
import { uploadsRouter } from './routes/uploads'
import { liveRouter } from './routes/live'
import { chatRouter } from './routes/chat'
import { resumeInterrupted } from './jobs'
import { attachLiveWs, interruptAllLive } from './live'

const app = express()
app.use(cors())
app.use(express.json({ limit: '10mb' }))

app.get('/api/health', (_req, res) => res.json({ ok: true }))

app.use('/api/auth', authRouter)
app.use('/api/admin', adminRouter)
app.use('/api/recordings', recordingsRouter)
app.use('/api/recordings', liveRouter)
app.use('/api/groups', groupsRouter)
app.use('/api/settings', settingsRouter)
app.use('/api/uploads', uploadsRouter)
app.use('/api', chatRouter)
app.use('/api', packageRouter)

// 生产模式：托管前端构建产物
if (fs.existsSync(WEB_DIST)) {
  app.use(express.static(WEB_DIST))
  app.get(/^(?!\/api\/).*/, (_req, res) => res.sendFile(path.join(WEB_DIST, 'index.html')))
}

// 统一错误处理（含 multer 报错）
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error(err)
  res.status(err.status || 500).json({ error: err.message || '服务器错误' })
})

resumeInterrupted()
interruptAllLive() // 服务重启后，录制中的会话标记为中断
// 用 http.Server 包装以支持 WebSocket（实时录音推流）
const server = http.createServer(app)
attachLiveWs(server)
server.listen(PORT, () => console.log(`服务已启动: http://localhost:${PORT}`))
