/**
 * 云端模型调用（OpenAI 兼容接口）。
 * // transcribeFile：转写，verbose_json + 三级兜底（句级 → 词级聚合 → 纯文本分段）；
 * // generateTitle：根据逐字稿生成简短标题（失败不阻塞主流程）；
 * // summarizeText：长文按标点分段后 map-reduce 总结，输出 Markdown。
 */
import fs from 'node:fs'
import OpenAI from 'openai'

export interface UserSettings {
  asr_provider: string // 'openai' | 'aliyun'
  asr_base_url: string
  asr_api_key: string
  asr_model: string
  asr_realtime_model?: string // 网页录音实时转写模型（阿里云 realtime 系列）
  llm_base_url: string
  llm_api_key: string
  llm_model: string
}

export interface Segment {
  start: number | null
  end: number | null
  text: string
  speaker?: number | null
}

export interface TranscriptResult {
  text: string
  segments: Segment[]
}

/** 调用 OpenAI 兼容的 /audio/transcriptions 接口，返回带时间戳的分段 */
export async function transcribeFile(settings: UserSettings, filePath: string): Promise<TranscriptResult> {
  if (!settings.asr_api_key) throw new Error('未配置语音识别 API Key（请联系管理员在设置页填写）')
  const client = new OpenAI({ baseURL: settings.asr_base_url, apiKey: settings.asr_api_key })
  const resp = await client.audio.transcriptions.create({
    file: fs.createReadStream(filePath),
    model: settings.asr_model,
    response_format: 'verbose_json',
    // 同时请求词级时间戳：不少兼容服务不返回 segments，但会返回 words
    timestamp_granularities: ['segment', 'word'],
  } as any)
  const anyResp = resp as any
  const text: string = anyResp.text || ''
  let segments: Segment[] = (anyResp.segments || []).map((s: any) => ({
    start: s.start ?? null,
    end: s.end ?? null,
    text: (s.text || '').trim(),
  })).filter((s: Segment) => s.text)

  // 兜底 1：没有 segments 但有词级时间戳 → 按标点/间隔聚合成句
  if (!segments.length && Array.isArray(anyResp.words) && anyResp.words.length) {
    const words = anyResp.words as { word: string; start: number; end: number }[]
    let cur: Segment = { start: words[0].start, end: words[0].end, text: '' }
    for (const w of words) {
      cur.text += w.word
      cur.end = w.end
      if (/[。！？!?\n]$/.test(cur.text) || (w.end - (cur.start ?? 0)) > 30) {
        segments.push({ ...cur, text: cur.text.trim() })
        cur = { start: w.end, end: w.end, text: '' }
      }
    }
    if (cur.text.trim()) segments.push({ ...cur, text: cur.text.trim() })
  }

  // 兜底 2：完全没有时间戳 → 按标点切成纯文本段（前端展示但不支持点击跳转）
  if (!segments.length && text) {
    segments = text.split(/(?<=[。！？!?\n])/).map((s) => s.trim()).filter(Boolean)
      .map((s) => ({ start: null, end: null, text: s }))
  }

  return { text: text || segments.map((s) => s.text).join(''), segments }
}

/** 根据逐字稿生成简短标题 */
export async function generateTitle(settings: UserSettings, transcript: string): Promise<string | null> {
  if (!settings.llm_api_key) return null
  try {
    const client = new OpenAI({ baseURL: settings.llm_base_url, apiKey: settings.llm_api_key })
    const resp = await client.chat.completions.create({
      model: settings.llm_model,
      messages: [{
        role: 'user',
        content: `根据以下录音逐字稿的开头部分，生成一个简短的中文标题（不超过 20 个字，只输出标题本身，不要引号和标点结尾）：\n\n${transcript.slice(0, 2000)}`,
      }],
    })
    const title = (resp.choices[0]?.message?.content || '').trim().replace(/[\n"「」『』《》]/g, '').slice(0, 50)
    return title || null
  } catch {
    return null // 标题生成失败不阻塞主流程
  }
}

/**
 * 结合补充附件重新生成总结：把附件文本与逐字稿/原总结一起交给 LLM，
 * 图片附件以 base64 data URL 形式走多模态输入（需模型支持视觉能力），
 * 输出更新后的 Markdown 总结（附件信息标注「附件补充」来源）。
 */
export interface SummaryAttachment {
  name: string
  text?: string | null
  image?: { mime: string; base64: string } | null
}

export async function resummarizeWithAttachments(
  settings: UserSettings,
  transcript: string,
  prevSummary: string,
  attachments: SummaryAttachment[],
): Promise<string> {
  if (!settings.llm_api_key) throw new Error('未配置大模型 API Key（请联系管理员在设置页填写）')
  const client = new OpenAI({ baseURL: settings.llm_base_url, apiKey: settings.llm_api_key })
  const texts = attachments.filter((a) => a.text)
  const images = attachments.filter((a) => a.image)
  const attText = texts
    .map((a, i) => `【附件${i + 1}：${a.name}】\n${(a.text || '').slice(0, 8000)}`)
    .join('\n\n')
  const imageNote = images.length
    ? `\n\n另附 ${images.length} 张图片附件（${images.map((a) => a.name).join('、')}），请阅读图片内容并纳入总结。`
    : ''
  const prompt = `请结合以下信息，输出一份更新后的中文总结（Markdown 格式，含主题、要点、结论/待办）。

【原总结】
${prevSummary.slice(0, 4000) || '（无）'}

【录音逐字稿（节选）】
${transcript.slice(0, 6000) || '（无）'}

${attText}${imageNote}

要求：将附件（含图片）中与录音内容相关的新信息整合进总结，来自附件的内容请标注「（附件补充）」；若附件与录音无关，简要说明即可。`
  // 多模态消息：文本 + 图片（OpenAI 兼容 vision 格式）
  const content: any[] = [{ type: 'text', text: prompt }]
  for (const a of images) {
    content.push({ type: 'image_url', image_url: { url: `data:${a.image!.mime};base64,${a.image!.base64}` } })
  }
  const resp = await client.chat.completions.create({
    model: settings.llm_model,
    messages: [{ role: 'user', content }],
  })
  return (resp.choices[0]?.message?.content || '').trim() || prevSummary
}

export interface ChatStreamHandlers {
  onContent: (delta: string) => void
  onReasoning: (delta: string) => void
  onStatus: (message: string) => void
}

/** 流式多轮对话；模型可通过工具按需读取材料，工具结果不会直接展示给用户。 */
export async function chatWithContext(
  settings: UserSettings,
  systemPrompt: string,
  messages: { role: 'user' | 'assistant'; content: string }[],
  tools: any[],
  executeTool: (name: string, args: any) => Promise<string>,
  handlers: ChatStreamHandlers,
): Promise<string> {
  if (!settings.llm_api_key) throw new Error('未配置大模型 API Key（请联系管理员在设置页填写）')
  const client = new OpenAI({ baseURL: settings.llm_base_url, apiKey: settings.llm_api_key })
  const requestMessages: any[] = [{ role: 'system', content: systemPrompt }, ...messages]
  let answer = ''

  for (let round = 0; round < 6; round++) {
    handlers.onStatus(round ? '正在整理材料并生成回答…' : '正在思考…')
    const stream: any = await client.chat.completions.create({
      model: settings.llm_model,
      messages: requestMessages,
      tools: round < 5 ? tools : undefined,
      stream: true,
    } as any)
    let content = ''
    const toolCalls = new Map<number, { id: string; name: string; arguments: string }>()

    for await (const chunk of stream) {
      const delta = chunk.choices?.[0]?.delta
      if (!delta) continue
      const text = delta.content || ''
      const reasoning = delta.reasoning_content || delta.reasoning || ''
      if (text) {
        content += text
        answer += text
        handlers.onContent(text)
      }
      if (reasoning) handlers.onReasoning(reasoning)
      for (const call of delta.tool_calls || []) {
        const index = call.index ?? 0
        const current = toolCalls.get(index) || { id: '', name: '', arguments: '' }
        if (call.id) current.id = call.id
        if (call.function?.name) current.name += call.function.name
        if (call.function?.arguments) current.arguments += call.function.arguments
        toolCalls.set(index, current)
      }
    }

    if (!toolCalls.size) return answer.trim()
    const calls = [...toolCalls.values()].filter((call) => call.id && call.name)
    requestMessages.push({
      role: 'assistant',
      content: content || null,
      tool_calls: calls.map((call) => ({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: call.arguments || '{}' },
      })),
    })
    for (const call of calls) {
      let args: any = {}
      try { args = JSON.parse(call.arguments || '{}') } catch { /* 工具内会返回参数错误 */ }
      const result = await executeTool(call.name, args)
      requestMessages.push({ role: 'tool', tool_call_id: call.id, name: call.name, content: result })
    }
  }
  return answer.trim()
}

const CHUNK_CHARS = 6000

function splitText(text: string): string[] {
  if (text.length <= CHUNK_CHARS) return [text]
  const chunks: string[] = []
  let rest = text
  while (rest.length > CHUNK_CHARS) {
    let cut = rest.lastIndexOf('。', CHUNK_CHARS)
    if (cut < CHUNK_CHARS / 2) cut = rest.lastIndexOf('\n', CHUNK_CHARS)
    if (cut < CHUNK_CHARS / 2) cut = CHUNK_CHARS
    chunks.push(rest.slice(0, cut + 1))
    rest = rest.slice(cut + 1)
  }
  if (rest.trim()) chunks.push(rest)
  return chunks
}

/** 调用 OpenAI 兼容的 chat completions 进行总结；长文分段 map-reduce */
export async function summarizeText(settings: UserSettings, transcript: string, onProgress?: (done: number, total: number) => void): Promise<string> {
  if (!settings.llm_api_key) throw new Error('未配置大模型 API Key（请在设置页填写）')
  const client = new OpenAI({ baseURL: settings.llm_base_url, apiKey: settings.llm_api_key })
  const chunks = splitText(transcript)
  const partials: string[] = []
  for (let i = 0; i < chunks.length; i++) {
    const prompt = chunks.length > 1
      ? `以下是一段录音逐字稿的第 ${i + 1}/${chunks.length} 部分，请用中文提炼这部分的要点，使用 Markdown 格式：\n\n${chunks[i]}`
      : `以下是一段录音的逐字稿，请用中文做一份结构化总结，使用 Markdown 格式（含标题、分节、列表：主题、要点、结论/待办）：\n\n${chunks[i]}`
    const resp = await client.chat.completions.create({
      model: settings.llm_model,
      messages: [{ role: 'user', content: prompt }],
    })
    partials.push(resp.choices[0]?.message?.content || '')
    onProgress?.(i + 1, chunks.length + (chunks.length > 1 ? 1 : 0))
  }
  if (chunks.length === 1) return partials[0]
  const resp = await client.chat.completions.create({
    model: settings.llm_model,
    messages: [{
      role: 'user',
      content: `以下是一段录音各部分的要点，请整合成一份完整的中文总结（主题、要点、结论/待办）：\n\n${partials.join('\n\n---\n\n')}`,
    }],
  })
  onProgress?.(chunks.length + 1, chunks.length + 1)
  return resp.choices[0]?.message?.content || partials.join('\n\n')
}
