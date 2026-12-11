/**
 * 网页实时录音（live）核心。
 * // 浏览器 getUserMedia 采集 16kHz PCM，经本站 WebSocket 推流；
 * // 服务端把 PCM 实时转发给阿里云百炼 realtime ASR（WebSocket 双工），
 * // 句级结果即时追加到逐字稿并周期性落库；音频同时写成 wav 文件；
 * // 每 5 分钟用 LLM 刷新一次总结；停止时转 m4a、AI 起名、跑最终总结。
 * // 浏览器断线可重连续录（120s 内），超时自动收尾。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import http from 'node:http'
import jwt from 'jsonwebtoken'
import WebSocket, { WebSocketServer } from 'ws'
import { db, uid } from './db'
import { DATA_DIR, JWT_SECRET } from './config'
import { getGlobalSettings } from './settingsStore'
import { summarizeText, generateTitle, Segment } from './providers'
import { convertToM4a } from './ffmpeg'

const SUMMARY_INTERVAL_MS = 5 * 60 * 1000 // 每 5 分钟刷新一次总结
const IDLE_FINISH_MS = 2 * 60 * 1000      // 浏览器断线 2 分钟未重连自动收尾
const BYTES_PER_MS = 32                   // 16kHz * 16bit 单声道 = 32000 B/s

interface LiveSession {
  id: string
  userId: string
  wavPath: string
  bytes: number              // 已写入的 PCM 字节数
  segments: Segment[]
  text: string
  client: WebSocket | null   // 浏览器侧连接
  asr: WebSocket | null      // 阿里云 realtime 连接
  asrOffsetMs: number        // 当前 ASR 会话起始时的音频偏移（断线重连累加）
  finishing: boolean
  idleTimer: NodeJS.Timeout | null
  summaryTimer: NodeJS.Timeout | null
  persistTimer: NodeJS.Timeout | null
}

const sessions = new Map<string, LiveSession>()

/** 生成 44 字节 WAV 头（dataLen 未知时先写占位，收尾时回填） */
function wavHeader(dataLen: number): Buffer {
  const h = Buffer.alloc(44)
  h.write('RIFF', 0); h.writeUInt32LE(36 + dataLen, 4); h.write('WAVE', 8)
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22)
  h.writeUInt32LE(16000, 24); h.writeUInt32LE(32000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34)
  h.write('data', 36); h.writeUInt32LE(dataLen, 40)
  return h
}

/** 开始一个实时录音会话：建记录、建 wav 文件、启动定时总结 */
export function startLive(userId: string, groupId: string | null): string {
  const id = uid()
  const dir = path.join(DATA_DIR, 'recordings', id)
  fs.mkdirSync(dir, { recursive: true })
  const wavPath = path.join(dir, 'source.wav')
  fs.writeFileSync(wavPath, wavHeader(0))

  const now = Date.now()
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).formatToParts(new Date(now))
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]))
  const title = `${p.year}${p.month}${p.day}${p.hour}${p.minute}${p.second}_网页录制`

  db.prepare(`INSERT INTO recordings
    (id, user_id, group_id, title, orig_filename, orig_path, is_video, size, file_time, status, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, 'recording', ?)`)
    .run(id, userId, groupId, title, 'live.wav', wavPath, now, now)

  const s: LiveSession = {
    id, userId, wavPath, bytes: 0, segments: [], text: '',
    client: null, asr: null, asrOffsetMs: 0, finishing: false,
    idleTimer: null, summaryTimer: null, persistTimer: null,
  }
  sessions.set(id, s)
  // 周期性把逐字稿落库（前端轮询详情接口即可看到实时更新）
  s.persistTimer = setInterval(() => persist(s), 2000)
  // 每 5 分钟刷新一次总结
  s.summaryTimer = setInterval(() => void refreshSummary(s), SUMMARY_INTERVAL_MS)
  return id
}

export function getSession(id: string): LiveSession | undefined {
  return sessions.get(id)
}

/** 把当前逐字稿/进度落库 */
function persist(s: LiveSession) {
  try {
    db.prepare('UPDATE recordings SET transcript = ?, size = ? WHERE id = ?')
      .run(JSON.stringify({ text: s.text, segments: s.segments }), s.bytes + 44, s.id)
  } catch { /* ignore */ }
}

/** 用 LLM 刷新总结（5 分钟定时 + 停止时最终收尾） */
async function refreshSummary(s: LiveSession) {
  const text = s.text.trim()
  if (text.length < 30) return
  try {
    const settings = getGlobalSettings()
    if (!settings.llm_api_key) return
    const summary = await summarizeText(settings, text)
    db.prepare('UPDATE recordings SET summary = ? WHERE id = ?').run(summary, s.id)
  } catch (e) {
    console.error(`[live ${s.id}] 定时总结失败:`, e)
  }
}

/** 连接阿里云 realtime ASR，返回事件结果实时追加到会话 */
function openAsr(s: LiveSession) {
  if (s.asr && s.asr.readyState === WebSocket.OPEN) return
  const settings = getGlobalSettings()
  if (!settings.asr_api_key) { notifyClient(s, { type: 'error', error: '未配置语音识别 API Key' }); return }
  const model = settings.asr_realtime_model || 'paraformer-realtime-v2'
  const ws = new WebSocket('wss://dashscope.aliyuncs.com/api-ws/v1/inference', {
    headers: { Authorization: `bearer ${settings.asr_api_key}` },
  })
  s.asr = ws
  s.asrOffsetMs = Math.floor(s.bytes / BYTES_PER_MS)
  const taskId = crypto.randomUUID()

  ws.on('open', () => {
    ws.send(JSON.stringify({
      header: { action: 'run-task', task_id: taskId, streaming: 'duplex' },
      payload: {
        task_group: 'audio', task: 'asr', function: 'recognition',
        model,
        parameters: { format: 'pcm', sample_rate: 16000, disfluency_removal_enabled: false },
        input: {},
      },
    }))
  })
  ws.on('message', (data: WebSocket.RawData) => {
    let msg: any
    try { msg = JSON.parse(data.toString()) } catch { return }
    const event = msg?.header?.event
    if (event === 'task-started') {
      notifyClient(s, { type: 'asr-ready' })
    } else if (event === 'result-generated') {
      const sen = msg?.payload?.output?.sentence
      // 只收 sentence_end=true 的整句终稿（中间结果是累积文本，直接 append 会重复）
      if (sen?.sentence_end === true && sen.text) {
        const start = (s.asrOffsetMs + (sen.begin_time ?? 0)) / 1000
        const end = (s.asrOffsetMs + (sen.end_time ?? sen.begin_time ?? 0)) / 1000
        s.segments.push({
          start, end,
          text: String(sen.text).trim(),
          speaker: sen.speaker_id != null ? Number(sen.speaker_id) : null,
        })
        s.text += String(sen.text).trim()
        notifyClient(s, { type: 'sentence' })
      }
    } else if (event === 'task-failed') {
      console.error(`[live ${s.id}] ASR 任务失败:`, msg?.header?.error_message)
      notifyClient(s, { type: 'error', error: `实时转写失败：${msg?.header?.error_message || '未知错误'}` })
    }
  })
  ws.on('close', () => { if (s.asr === ws) s.asr = null })
  ws.on('error', (e) => {
    console.error(`[live ${s.id}] ASR 连接错误:`, e.message)
    notifyClient(s, { type: 'error', error: `实时转写连接错误：${e.message}` })
  })
  ;(ws as any)._taskId = taskId
}

function notifyClient(s: LiveSession, msg: Record<string, any>) {
  try { s.client?.send(JSON.stringify(msg)) } catch { /* ignore */ }
}

/** 浏览器 WebSocket 接入：鉴权 → 绑定会话 → 接收 PCM 帧转发给 ASR */
export function attachLiveWs(server: http.Server) {
  const wss = new WebSocketServer({ noServer: true })
  server.on('upgrade', (req, socket, head) => {
    const m = (req.url || '').match(/^\/api\/live\/([0-9a-f-]+)\/stream/)
    if (!m) { socket.destroy(); return }
    const url = new URL(req.url!, 'http://localhost')
    const token = url.searchParams.get('token') || ''
    let user: { id: string; role: string }
    try { user = jwt.verify(token, JWT_SECRET) as any } catch { socket.destroy(); return }
    const s = sessions.get(m[1])
    if (!s || (s.userId !== user.id && user.role !== 'admin')) { socket.destroy(); return }

    wss.handleUpgrade(req, socket, head, (ws) => {
      s.client = ws
      if (s.idleTimer) { clearTimeout(s.idleTimer); s.idleTimer = null }
      openAsr(s)
      ws.send(JSON.stringify({ type: 'ready', bytes: s.bytes }))

      ws.on('message', (data: WebSocket.RawData, isBinary: boolean) => {
        if (s.finishing) return
        if (isBinary) {
          // PCM 音频帧：写盘 + 转发 ASR
          const buf = data as Buffer
          try { fs.appendFileSync(s.wavPath, buf); s.bytes += buf.length } catch { /* ignore */ }
          if (s.asr && s.asr.readyState === WebSocket.OPEN) {
            try { s.asr.send(buf) } catch { /* ignore */ }
          }
        } else {
          // 文本控制帧
          try {
            const ctrl = JSON.parse(data.toString())
            if (ctrl.type === 'stop') void finish(s, 'user')
          } catch { /* ignore */ }
        }
      })
      ws.on('close', () => {
        if (s.client === ws) s.client = null
        // 浏览器断开：2 分钟内可重连续录，超时自动收尾
        if (!s.finishing && sessions.has(s.id)) {
          s.idleTimer = setTimeout(() => void finish(s, 'idle'), IDLE_FINISH_MS)
        }
      })
    })
  })
}

/** 收尾：关闭 ASR、回填 WAV 头、转 m4a、AI 起名、最终总结、状态置完成 */
export async function finish(s: LiveSession, _reason: 'user' | 'idle') {
  if (s.finishing) return
  s.finishing = true
  if (s.idleTimer) { clearTimeout(s.idleTimer); s.idleTimer = null }
  if (s.summaryTimer) { clearInterval(s.summaryTimer); s.summaryTimer = null }
  try { s.client?.close() } catch { /* ignore */ }

  // 通知 ASR 收尾，等待残余结果
  if (s.asr && s.asr.readyState === WebSocket.OPEN) {
    try {
      s.asr.send(JSON.stringify({
        header: { action: 'finish-task', task_id: (s.asr as any)._taskId, streaming: 'duplex' },
        payload: { input: {} },
      }))
      await new Promise((r) => setTimeout(r, 3000))
    } catch { /* ignore */ }
  }
  try { s.asr?.close() } catch { /* ignore */ }
  s.asr = null

  // 回填 WAV 头中的真实长度
  try {
    const fd = fs.openSync(s.wavPath, 'r+')
    fs.writeSync(fd, wavHeader(s.bytes), 0, 44, 0)
    fs.closeSync(fd)
  } catch { /* ignore */ }

  persist(s)
  db.prepare("UPDATE recordings SET status = 'summarizing', progress = 90 WHERE id = ?").run(s.id)

  try {
    // wav → m4a（供播放和下载）
    const m4aPath = path.join(path.dirname(s.wavPath), 'audio.m4a')
    const duration = s.bytes / 32000
    await convertToM4a(s.wavPath, m4aPath, duration, () => {})
    db.prepare('UPDATE recordings SET m4a_path = ?, duration = ? WHERE id = ?').run(m4aPath, duration, s.id)

    // AI 起名（失败不阻塞）
    if (s.text.trim()) {
      const settings = getGlobalSettings()
      const aiName = await generateTitle(settings, s.text)
      if (aiName) {
        const rec = db.prepare('SELECT title FROM recordings WHERE id = ?').get(s.id) as any
        if (rec?.title?.endsWith('_网页录制')) {
          db.prepare('UPDATE recordings SET title = ? WHERE id = ?')
            .run(rec.title.replace(/_网页录制$/, `_${aiName}`), s.id)
        }
      }
    }

    // 最终总结
    await refreshSummary(s)

    db.prepare("UPDATE recordings SET status = 'done', progress = 100 WHERE id = ?").run(s.id)
  } catch (e: any) {
    console.error(`[live ${s.id}] 收尾失败:`, e)
    db.prepare("UPDATE recordings SET status = 'error', error = ? WHERE id = ?").run(e.message || String(e), s.id)
  } finally {
    if (s.persistTimer) { clearInterval(s.persistTimer); s.persistTimer = null }
    persist(s)
    sessions.delete(s.id)
  }
}

/** 服务重启时：尚在录制的会话无法恢复音频流，标记为中断 */
export function interruptAllLive() {
  const n = db.prepare("UPDATE recordings SET status = 'error', error = '录制中断（服务重启）' WHERE status = 'recording'").run()
  if (n.changes) console.log(`[live] ${n.changes} 个录制中会话标记为中断`)
}
