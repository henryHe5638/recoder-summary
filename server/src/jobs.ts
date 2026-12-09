/**
 * 异步任务队列（进程内、并发数可配）。
 * // 处理流水线：转码 → 转写 → AI 起标题 → AI 总结，
 * // 进度与状态实时写库，前端轮询展示；服务重启后自动恢复中断的任务。
 */
import fs from 'node:fs'
import path from 'node:path'
import { db, RecordingRow } from './db'
import { DATA_DIR, ASR_FILE_LIMIT, ASR_CHUNK_SECONDS } from './config'
import { probe, convertToM4a, splitAudio, remuxToMp4 } from './ffmpeg'
import { transcribeFile, summarizeText, generateTitle, Segment } from './providers'
import { transcribeAliyun } from './aliyunAsr'
import { getGlobalSettings } from './settingsStore'

type Job = { recordingId: string }

const queue: Job[] = []
let running = 0
const CONCURRENCY = Number(process.env.JOB_CONCURRENCY || 1)

export function enqueue(recordingId: string) {
  queue.push({ recordingId })
  void pump()
}

async function pump() {
  while (running < CONCURRENCY && queue.length > 0) {
    const job = queue.shift()!
    running++
    processRecording(job.recordingId)
      .catch((e) => console.error(`[job ${job.recordingId}]`, e))
      .finally(() => { running--; void pump() })
  }
}

function setStatus(id: string, status: string, progress: number, error: string | null = null) {
  db.prepare('UPDATE recordings SET status = ?, progress = ?, error = ? WHERE id = ?')
    .run(status, Math.max(0, Math.min(100, Math.round(progress))), error, id)
}

async function processRecording(recordingId: string) {
  const rec = db.prepare('SELECT * FROM recordings WHERE id = ?').get(recordingId) as RecordingRow | undefined
  if (!rec || !rec.orig_path) return
  const settings = getGlobalSettings()
  const tmpDir = path.join(DATA_DIR, 'tmp', recordingId)
  fs.mkdirSync(tmpDir, { recursive: true })

  try {
    // 1. 探测 + 转码
    setStatus(recordingId, 'transcoding', 1)
    const info = await probe(rec.orig_path)
    if (info.duration) db.prepare('UPDATE recordings SET duration = ? WHERE id = ?').run(info.duration, recordingId)
    // 前端未提供文件时间时，用容器内的创建时间兜底
    if (!rec.file_time && info.creationTime) {
      db.prepare('UPDATE recordings SET file_time = ? WHERE id = ?').run(info.creationTime, recordingId)
    }

    let m4aPath = path.join(path.dirname(rec.orig_path), 'audio.m4a')
    if (path.extname(rec.orig_filename).toLowerCase() === '.m4a') {
      fs.copyFileSync(rec.orig_path, m4aPath)
      setStatus(recordingId, 'transcoding', 30)
    } else {
      await convertToM4a(rec.orig_path, m4aPath, info.duration, (p) => {
        setStatus(recordingId, 'transcoding', Math.min(30, Math.round(p * 0.3)))
      })
    }
    db.prepare('UPDATE recordings SET m4a_path = ? WHERE id = ?').run(m4aPath, recordingId)

    // 1b. 视频额外生成浏览器可播放的 mp4（MKV 等容器浏览器无法直接播放）
    if (rec.is_video) {
      const playPath = path.join(path.dirname(rec.orig_path), 'play.mp4')
      try {
        await remuxToMp4(rec.orig_path, playPath, info.duration, (p) => {
          setStatus(recordingId, 'transcoding', Math.min(30, 15 + Math.round(p * 0.15)))
        })
        db.prepare('UPDATE recordings SET play_path = ? WHERE id = ?').run(playPath, recordingId)
      } catch (e) {
        console.error(`[job ${recordingId}] 生成播放用 mp4 失败，将尝试直接播放原文件:`, e)
      }
    }

    // 2. 转写（超限自动切片；阿里云百炼走异步任务，支持说话人分离）
    setStatus(recordingId, 'transcribing', 30)
    let allSegments: Segment[] = []
    let fullText = ''
    if ((settings.asr_provider || 'openai') === 'aliyun') {
      const r = await transcribeAliyun(settings, m4aPath, (msg) => {
        // 轮询期间缓慢推进进度，让用户知道任务活着
        const cur = db.prepare('SELECT progress FROM recordings WHERE id = ?').get(recordingId) as any
        setStatus(recordingId, 'transcribing', Math.min(78, (cur?.progress || 30) + 1))
        console.log(`[job ${recordingId}] ${msg}`)
      })
      allSegments = r.segments
      fullText = r.text
    } else {
      const { size } = fs.statSync(m4aPath)
      if (size > ASR_FILE_LIMIT) {
        const chunks = await splitAudio(m4aPath, tmpDir)
        for (let i = 0; i < chunks.length; i++) {
          const r = await transcribeFile(settings, chunks[i])
          const offset = i * ASR_CHUNK_SECONDS
          allSegments.push(...r.segments.map((s) => ({
            ...s,
            start: s.start == null ? null : s.start + offset,
            end: s.end == null ? null : s.end + offset,
          })))
          fullText += r.text
          setStatus(recordingId, 'transcribing', 30 + Math.round(((i + 1) / chunks.length) * 50))
        }
      } else {
        const r = await transcribeFile(settings, m4aPath)
        allSegments = r.segments
        fullText = r.text
      }
    }
    db.prepare('UPDATE recordings SET transcript = ? WHERE id = ?')
      .run(JSON.stringify({ text: fullText, segments: allSegments }), recordingId)

    // 带说话人标签的文本（用于起标题和总结）
    const hasSpeaker = allSegments.some((s) => s.speaker != null)
    const labeledText = hasSpeaker
      ? allSegments.map((s) => `说话人${(s.speaker ?? 0) + 1}：${s.text}`).join('\n')
      : fullText

    // 2b. 用 AI 生成标题：YYYYMMDDhhmmss_<AI命名>（时间取文件时间，失败不阻塞）
    if (fullText.trim()) {
      const aiName = await generateTitle(settings, labeledText)
      if (aiName) {
        const ts = rec.file_time || Date.now()
        // 固定用 Asia/Shanghai 时区，避免 Docker 容器默认 UTC 导致时间差 8 小时
        const parts = new Intl.DateTimeFormat('en-CA', {
          timeZone: 'Asia/Shanghai',
          year: 'numeric', month: '2-digit', day: '2-digit',
          hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
        }).formatToParts(new Date(ts))
        const p = Object.fromEntries(parts.map((x) => [x.type, x.value]))
        const prefix = `${p.year}${p.month}${p.day}${p.hour}${p.minute}${p.second}`
        db.prepare('UPDATE recordings SET title = ? WHERE id = ?').run(`${prefix}_${aiName}`, recordingId)
      }
    }

    // 3. 总结
    setStatus(recordingId, 'summarizing', 82)
    const summary = await summarizeText(settings, labeledText, (done, total) => {
      setStatus(recordingId, 'summarizing', 82 + Math.round((done / total) * 17))
    })
    db.prepare('UPDATE recordings SET summary = ? WHERE id = ?').run(summary, recordingId)

    setStatus(recordingId, 'done', 100)
  } catch (e: any) {
    console.error(`[job ${recordingId}] 处理失败:`, e)
    setStatus(recordingId, 'error', 0, e.message || String(e))
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

/** 服务重启后，把中断的任务重新排队 */
export function resumeInterrupted() {
  const stuck = db.prepare("SELECT id FROM recordings WHERE status IN ('pending','transcoding','transcribing','summarizing')").all() as { id: string }[]
  for (const r of stuck) {
    setStatus(r.id, 'pending', 0)
    enqueue(r.id)
  }
  if (stuck.length) console.log(`[jobs] 恢复 ${stuck.length} 个中断任务`)
}
