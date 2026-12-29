/** AI 对话：默认注入总结，模型通过工具按需读取逐字稿，回复以 SSE 流式返回。 */
import { Router, Response } from 'express'
import { db } from '../db'
import { authRequired, AuthedRequest } from '../auth'
import { getGlobalSettings } from '../settingsStore'
import { chatWithContext } from '../providers'

export const chatRouter = Router()
chatRouter.use(authRequired)

interface TranscriptSegment { start: number | null; text: string }
interface Material {
  id: string
  title: string
  summary: string
  segments: TranscriptSegment[]
}

const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'read_transcript',
      description: '按分段顺序读取一条录音的逐字稿。需要原文、细节或总结中没有的信息时使用；内容较长时用 start 继续翻页。',
      parameters: {
        type: 'object',
        properties: {
          material: { type: 'integer', description: '材料编号，从 1 开始' },
          start: { type: 'integer', description: '起始分段下标，从 0 开始，首次读取可省略' },
          limit: { type: 'integer', description: '最多读取的分段数，默认 60，最大 80' },
        },
        required: ['material'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_transcript',
      description: '在一条录音的逐字稿中搜索关键词，返回匹配分段及相邻上下文。查找特定人物、结论或事项时优先使用。',
      parameters: {
        type: 'object',
        properties: {
          material: { type: 'integer', description: '材料编号，从 1 开始' },
          query: { type: 'string', description: '要搜索的连续文本或关键词' },
        },
        required: ['material', 'query'],
      },
    },
  },
]

function formatTime(seconds: number): string {
  const value = Math.max(0, Math.floor(seconds))
  const h = Math.floor(value / 3600)
  const m = Math.floor((value % 3600) / 60)
  const s = value % 60
  return h
    ? `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

function materialAt(materials: Material[], value: any): Material | null {
  const index = Number(value)
  return Number.isInteger(index) && index >= 1 && index <= materials.length ? materials[index - 1] : null
}

function segmentForTool(segment: TranscriptSegment, index: number) {
  return {
    index,
    time: segment.start == null ? null : formatTime(segment.start),
    seconds: segment.start,
    text: segment.text,
  }
}

async function executeTranscriptTool(materials: Material[], name: string, args: any): Promise<string> {
  const material = materialAt(materials, args?.material)
  if (!material) return JSON.stringify({ error: '材料编号无效，请使用系统消息中列出的编号。' })
  if (!material.segments.length) return JSON.stringify({ material: args.material, title: material.title, error: '该录音没有逐字稿。' })

  if (name === 'read_transcript') {
    const start = Math.max(0, Math.min(material.segments.length, Math.floor(Number(args?.start) || 0)))
    const limit = Math.max(1, Math.min(80, Math.floor(Number(args?.limit) || 60)))
    const segments = material.segments.slice(start, start + limit)
    return JSON.stringify({
      material: args.material,
      title: material.title,
      start,
      total_segments: material.segments.length,
      next_start: start + segments.length < material.segments.length ? start + segments.length : null,
      segments: segments.map((segment, i) => segmentForTool(segment, start + i)),
    })
  }

  if (name === 'search_transcript') {
    const query = String(args?.query || '').trim().slice(0, 100).toLowerCase()
    if (!query) return JSON.stringify({ error: 'query 不能为空。' })
    const indexes = new Set<number>()
    material.segments.forEach((segment, index) => {
      if (!segment.text.toLowerCase().includes(query)) return
      for (let i = Math.max(0, index - 1); i <= Math.min(material.segments.length - 1, index + 1); i++) indexes.add(i)
    })
    const matches = [...indexes].sort((a, b) => a - b).slice(0, 30)
    return JSON.stringify({
      material: args.material,
      title: material.title,
      query,
      match_count: matches.length,
      segments: matches.map((index) => segmentForTool(material.segments[index], index)),
    })
  }

  return JSON.stringify({ error: `不支持的工具：${name}` })
}

function readSession(row: any) {
  return {
    id: row.id,
    title: row.title,
    recordingIds: JSON.parse(row.recording_ids),
    messages: JSON.parse(row.messages),
    updatedAt: row.updated_at,
  }
}

chatRouter.get('/chat/sessions', (req: AuthedRequest, res) => {
  const rows = db.prepare('SELECT * FROM chat_sessions WHERE user_id = ? ORDER BY updated_at DESC LIMIT 50')
    .all(req.user!.id)
  res.json({ sessions: rows.map(readSession) })
})

chatRouter.put('/chat/sessions/:id', (req: AuthedRequest, res: Response) => {
  const id = String(req.params.id || '').slice(0, 100)
  const { title, recordingIds, messages, updatedAt } = req.body || {}
  if (!id || !Array.isArray(recordingIds) || recordingIds.length > 20 || !Array.isArray(messages) || messages.length > 200) {
    return res.status(400).json({ error: '会话格式无效' })
  }
  const cleanMessages = messages
    .filter((m: any) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .map((m: any) => ({
      role: m.role,
      content: m.content.slice(0, 100000),
      ...(typeof m.reasoning === 'string' && m.reasoning ? { reasoning: m.reasoning.slice(0, 100000) } : {}),
    }))
  const existing = db.prepare('SELECT user_id FROM chat_sessions WHERE id = ?').get(id) as any
  if (existing && existing.user_id !== req.user!.id) return res.status(409).json({ error: '会话标识冲突' })
  const timestamp = Number.isFinite(updatedAt) ? Number(updatedAt) : Date.now()
  db.prepare(`INSERT INTO chat_sessions (id, user_id, title, recording_ids, messages, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET title = excluded.title, recording_ids = excluded.recording_ids,
      messages = excluded.messages, updated_at = excluded.updated_at
    WHERE excluded.updated_at >= chat_sessions.updated_at`)
    .run(id, req.user!.id, String(title || '新对话').slice(0, 100), JSON.stringify([...new Set(recordingIds.map(String))]), JSON.stringify(cleanMessages), timestamp)
  res.json({ ok: true })
})

chatRouter.delete('/chat/sessions/:id', (req: AuthedRequest, res) => {
  db.prepare('DELETE FROM chat_sessions WHERE id = ? AND user_id = ?').run(req.params.id, req.user!.id)
  res.json({ ok: true })
})

chatRouter.post('/chat', async (req: AuthedRequest, res: Response) => {
  const { recordingIds, messages } = req.body || {}
  if (!Array.isArray(recordingIds) || !recordingIds.length) {
    return res.status(400).json({ error: '请先选择至少一条录音作为对话上下文' })
  }
  if (recordingIds.length > 20) return res.status(400).json({ error: '一次最多选择 20 条录音' })
  if (!Array.isArray(messages) || !messages.length) return res.status(400).json({ error: '消息不能为空' })

  const cond = req.user!.role === 'admin' ? '' : 'AND user_id = ?'
  const params: any[] = req.user!.role === 'admin' ? [] : [req.user!.id]
  const placeholders = recordingIds.map(() => '?').join(',')
  const rows = db.prepare(
    `SELECT id, title, summary, transcript FROM recordings WHERE id IN (${placeholders}) ${cond}`,
  ).all(...recordingIds, ...params) as any[]
  if (rows.length !== recordingIds.length) return res.status(404).json({ error: '部分所选录音不存在或无权限' })

  const byId = new Map(rows.map((row) => [row.id, row]))
  const materials: Material[] = recordingIds.map((id: string, index: number) => {
    const row = byId.get(id)
    let transcript: any = {}
    try { transcript = JSON.parse(row.transcript || '{}') } catch { /* ignore */ }
    let segments: TranscriptSegment[] = Array.isArray(transcript.segments)
      ? transcript.segments.filter((s: any) => s?.text).map((s: any) => ({ start: s.start ?? null, text: String(s.text) }))
      : []
    if (!segments.length && transcript.text) {
      segments = String(transcript.text).split(/(?<=[。！？!?\n])/).filter((s: string) => s.trim())
        .map((text: string) => ({ start: null, text }))
    }
    return { id: row.id, title: row.title || `材料 ${index + 1}`, summary: row.summary || '', segments }
  })

  const context = materials.map((material, index) => {
    const summary = material.summary
      ? material.summary.split(/\n\s*\n/).map((block, i) => `【总结段落 ${i + 1}】\n${block}`).join('\n\n')
      : '（暂无总结，需要时可调用工具读取逐字稿）'
    return `【材料 ${index + 1}：${material.title}】\n${summary}`
  }).join('\n\n')
  const systemPrompt = `你是录音内容讨论助手。用户选择了 ${materials.length} 条录音材料，请基于材料回答问题、对比分析、归纳讨论。
默认只提供总结。需要原文、具体细节或总结未覆盖的信息时，必须调用 read_transcript 或 search_transcript 获取逐字稿，不要假装已经读过逐字稿。
如果问题超出材料范围，请明确说明，不要编造。回答使用中文，可使用 Markdown。
回答中的事实性结论应附来源，且只能使用以下引用格式：总结用 [[材料1:总结#2]]，# 后的数字必须取自对应的总结段落编号；逐字稿用 [[材料1:逐字稿@12:30]]，时间必须取自工具返回的 time。若 time 为 null，则用 [[材料1:逐字稿]]。将引用放在对应句子或段落末尾，不要虚构引用。

${context}`

  const history = messages
    .filter((m: any) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .slice(-20)
    .map((m: any) => ({ role: m.role, content: m.content.slice(0, 4000) }))

  res.status(200)
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
  res.setHeader('Cache-Control', 'no-cache, no-transform')
  res.setHeader('Connection', 'keep-alive')
  res.setHeader('X-Accel-Buffering', 'no')
  res.flushHeaders()
  const send = (event: any) => res.write(`data: ${JSON.stringify(event)}\n\n`)

  try {
    const settings = getGlobalSettings()
    const reply = await chatWithContext(
      settings,
      systemPrompt,
      history,
      TOOLS,
      (name, args) => executeTranscriptTool(materials, name, args),
      {
        onContent: (delta) => send({ type: 'content', delta }),
        onReasoning: (delta) => send({ type: 'reasoning', delta }),
        onStatus: (message) => send({ type: 'status', message }),
      },
    )
    if (!reply) send({ type: 'content', delta: '（模型未返回内容）' })
    send({ type: 'done' })
  } catch (e: any) {
    send({ type: 'error', error: e.message || '对话失败' })
  } finally {
    res.end()
  }
})
