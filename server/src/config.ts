/**
 * 全局配置。所有关键参数（端口、数据目录、JWT 密钥、管理员初始账号、ffmpeg 路径）
 * // 均可通过环境变量覆盖；模块加载时确保数据目录结构存在。
 */
import path from 'node:path'
import fs from 'node:fs'

export const PORT = Number(process.env.PORT || 8080)
export const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), 'data')
export const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-change-me'
export const ADMIN_USERNAME = process.env.ADMIN_USERNAME || 'admin'
export const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123'
export const FFMPEG_PATH = process.env.FFMPEG_PATH || 'ffmpeg'
export const FFPROBE_PATH = process.env.FFPROBE_PATH || 'ffprobe'
// OpenAI 兼容转写接口单文件上限 25MB，留出余量
export const ASR_FILE_LIMIT = 24 * 1024 * 1024
export const ASR_CHUNK_SECONDS = 600
export const WEB_DIST = process.env.WEB_DIST || path.join(process.cwd(), '..', 'web', 'dist')

for (const dir of [DATA_DIR, path.join(DATA_DIR, 'recordings'), path.join(DATA_DIR, 'tmp')]) {
  fs.mkdirSync(dir, { recursive: true })
}
