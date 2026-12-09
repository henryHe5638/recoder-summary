/**
 * ffmpeg / ffprobe 子进程封装。
 * // probe：读取时长、容器元数据创建时间、是否含视频流；
 * // convertToM4a：提取音轨为 AAC 128k 单声道，解析 stderr 的 time= 汇报进度；
 * // splitAudio：超长音频按固定时长流拷贝切片（规避 OpenAI 兼容接口 25MB 限制）；
 * // remuxToMp4：视频转浏览器可播放的 mp4，先试流拷贝（快），失败则重编码 h264+aac。
 */
import { spawn } from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs'
import { FFMPEG_PATH, FFPROBE_PATH, ASR_CHUNK_SECONDS } from './config'

export interface ProbeResult {
  duration: number | null
  creationTime: number | null
  hasVideo: boolean
}

export function probe(filePath: string): Promise<ProbeResult> {
  return new Promise((resolve) => {
    const args = ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath]
    const proc = spawn(FFPROBE_PATH, args)
    let out = ''
    proc.stdout.on('data', (d) => (out += d))
    proc.on('error', () => resolve({ duration: null, creationTime: null, hasVideo: false }))
    proc.on('close', () => {
      try {
        const info = JSON.parse(out)
        const duration = parseFloat(info.format?.duration) || null
        const ct = info.format?.tags?.creation_time
        const creationTime = ct ? new Date(ct).getTime() : null
        const hasVideo = (info.streams || []).some((s: any) => s.codec_type === 'video')
        resolve({ duration, creationTime: Number.isFinite(creationTime) ? creationTime : null, hasVideo })
      } catch {
        resolve({ duration: null, creationTime: null, hasVideo: false })
      }
    })
  })
}

/** 将视频转为浏览器可播放的 mp4：先尝试流拷贝（快），失败则重编码 h264+aac */
export function remuxToMp4(input: string, output: string, duration: number | null, onProgress: (p: number) => void): Promise<void> {
  const run = (args: string[]) => new Promise<void>((resolve, reject) => {
    const proc = spawn(FFMPEG_PATH, args)
    let errBuf = ''
    proc.stderr.on('data', (d) => {
      const s = d.toString()
      errBuf = (errBuf + s).slice(-4000)
      if (duration && duration > 0) {
        const m = s.match(/time=(\d+):(\d+):([\d.]+)/)
        if (m) {
          const secs = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
          onProgress(Math.min(99, Math.round((secs / duration) * 100)))
        }
      }
    })
    proc.on('error', (e) => reject(new Error(`ffmpeg 启动失败: ${e.message}`)))
    proc.on('close', (code) => {
      if (code === 0) { onProgress(100); resolve() }
      else reject(new Error(errBuf.slice(-500)))
    })
  })
  return run(['-y', '-i', input, '-c', 'copy', '-movflags', '+faststart', output])
    .catch(() => run(['-y', '-i', input, '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '26', '-c:a', 'aac', '-movflags', '+faststart', output]))
}

/** 转码为 m4a（AAC 128k），通过 stderr 的 time= 汇报进度 0-100 */
export function convertToM4a(input: string, output: string, duration: number | null, onProgress: (p: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const args = ['-y', '-i', input, '-vn', '-ac', '1', '-c:a', 'aac', '-b:a', '128k', output]
    const proc = spawn(FFMPEG_PATH, args)
    let errBuf = ''
    proc.stderr.on('data', (d) => {
      const s = d.toString()
      errBuf = (errBuf + s).slice(-4000)
      if (duration && duration > 0) {
        const m = s.match(/time=(\d+):(\d+):([\d.]+)/)
        if (m) {
          const secs = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
          onProgress(Math.min(99, Math.round((secs / duration) * 100)))
        }
      }
    })
    proc.on('error', (e) => reject(new Error(`ffmpeg 启动失败: ${e.message}`)))
    proc.on('close', (code) => {
      if (code === 0) { onProgress(100); resolve() }
      else reject(new Error(`ffmpeg 退出码 ${code}: ${errBuf.slice(-500)}`))
    })
  })
}

/** 将超长 m4a 按固定时长切片（流拷贝），返回分片路径列表 */
export function splitAudio(input: string, outDir: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const pattern = path.join(outDir, 'chunk_%03d.m4a')
    const args = ['-y', '-i', input, '-f', 'segment', '-segment_time', String(ASR_CHUNK_SECONDS), '-c', 'copy', pattern]
    const proc = spawn(FFMPEG_PATH, args)
    let errBuf = ''
    proc.stderr.on('data', (d) => (errBuf = (errBuf + d.toString()).slice(-4000)))
    proc.on('error', (e) => reject(new Error(`ffmpeg 切片失败: ${e.message}`)))
    proc.on('close', (code) => {
      if (code !== 0) return reject(new Error(`ffmpeg 切片退出码 ${code}: ${errBuf.slice(-500)}`))
      const files = fs.readdirSync(outDir).filter((f) => f.startsWith('chunk_')).sort().map((f) => path.join(outDir, f))
      resolve(files)
    })
  })
}
