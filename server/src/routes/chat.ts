/**
 * AI 对话路由。
 * // 用户多选若干录音作为上下文，与 LLM 多轮对话讨论；
 * // 上下文 = 各录音的标题 + 总结 + 逐字稿（总量超预算时按比例压缩逐字稿）。
 */
import { Router, Response } from 'express'
import { db } from '../db'
import { authRequired, AuthedRequest } from '../auth'
import { getGlobalSettings } from '../settingsStore'
import { chatWithContext } from '../providers'

export const chatRouter = Router()
chatRouter.use(authRequired)

// 逐字稿上下文的字符预算（每条录音的基础配额，总量再按比例压缩）
const PER_REC_CHARS = 10000
const TOTAL_CHARS = 30000

chatRouter.post('/chat', async (req: AuthedRequest, res: Response) => {
  const { recordingIds, messages } = req.body || {}
  if (!Array.isArray(recordingIds) || !recordingIds.length) {
    return res.status(400).json({ error: '请先选择至少一条录音作为对话上下文' })
  }
  if (recordingIds.length > 20) return res.status(400).json({ error: '一次最多选择 20 条录音' })
  if (!Array.isArray(messages) || !messages.length) {
    return res.status(400).json({ error: '消息不能为空' })
  }

  // 权限：只能引用自己的录音（管理员不限）
  const cond = req.user!.role === 'admin' ? '' : 'AND user_id = ?'
  const params: any[] = req.user!.role === 'admin' ? [] : [req.user!.id]
  const placeholders = recordingIds.map(() => '?').join(',')
  const rows = db.prepare(
    `SELECT id, title, summary, transcript, status FROM recordings WHERE id IN (${placeholders}) ${cond}`,
  ).all(...recordingIds, ...params) as any[]
  if (!rows.length) return res.status(404).json({ error: '所选录音不存在或无权限' })

  // 组装每条录音的上下文（标题 + 总结 + 逐字稿）
  const parts = rows.map((r) => {
    let text = ''
    try { text = JSON.parse(r.transcript || '{}').text || '' } catch { /* ignore */ }
    return {
      title: r.title,
      summary: (r.summary || '').slice(0, 2000),
      text,
    }
  })
  // 逐字稿总量超预算时按比例压缩
  const totalText = parts.reduce((n, p) => n + Math.min(p.text.length, PER_REC_CHARS), 0)
  const scale = totalText > TOTAL_CHARS ? TOTAL_CHARS / totalText : 1
  const context = parts.map((p, i) => {
    const budget = Math.floor(Math.min(p.text.length, PER_REC_CHARS) * scale)
    return `【材料 ${i + 1}：${p.title}】\n${p.summary ? `摘要：${p.summary}\n` : ''}逐字稿（节选）：${p.text.slice(0, budget) || '（无）'}`
  }).join('\n\n')

  const systemPrompt = `你是录音内容讨论助手。用户选择了 ${rows.length} 条录音材料作为讨论上下文，请基于这些材料回答问题、对比分析、归纳讨论。
如果问题超出材料范围，请明确说明材料中没有相关信息，不要编造。回答使用中文，可使用 Markdown 格式。

${context}`

  // 只保留最近 20 条消息，防止历史过长
  const history = messages
    .filter((m: any) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
    .slice(-20)
    .map((m: any) => ({ role: m.role, content: m.content.slice(0, 4000) }))

  try {
    const settings = getGlobalSettings()
    const reply = await chatWithContext(settings, systemPrompt, history)
    res.json({ reply: reply || '（模型未返回内容）' })
  } catch (e: any) {
    res.status(500).json({ error: e.message || '对话失败' })
  }
})
