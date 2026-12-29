/**
 * SQLite 数据层（better-sqlite3，WAL 模式）。
 * // 负责：建表与索引、管理员种子账号，以及历次结构迁移
 * //（settings 表去外键以支持 global 行、recordings/settings 新增列、
 * // 旧平铺目录 → 一条录音一个文件夹的文件布局迁移）。
 */
import Database from 'better-sqlite3'
import path from 'node:path'
import crypto from 'node:crypto'
import bcrypt from 'bcryptjs'
import { DATA_DIR, ADMIN_USERNAME, ADMIN_PASSWORD } from './config'

export const db = new Database(path.join(DATA_DIR, 'app.db'))
db.pragma('journal_mode = WAL')

db.exec(`
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  asr_base_url TEXT DEFAULT 'https://api.openai.com/v1',
  asr_api_key TEXT DEFAULT '',
  asr_model TEXT DEFAULT 'whisper-1',
  llm_base_url TEXT DEFAULT 'https://api.openai.com/v1',
  llm_api_key TEXT DEFAULT '',
  llm_model TEXT DEFAULT 'gpt-4o-mini',
  updated_at INTEGER
);
CREATE TABLE IF NOT EXISTS groups (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS recordings (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  group_id TEXT REFERENCES groups(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  orig_filename TEXT NOT NULL,
  orig_path TEXT,
  m4a_path TEXT,
  is_video INTEGER NOT NULL DEFAULT 0,
  size INTEGER NOT NULL DEFAULT 0,
  duration REAL,
  file_time INTEGER,
  status TEXT NOT NULL DEFAULT 'pending',
  progress INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  transcript TEXT,
  summary TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_rec_user ON recordings(user_id);
CREATE INDEX IF NOT EXISTS idx_rec_group ON recordings(group_id);
CREATE TABLE IF NOT EXISTS chat_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  recording_ids TEXT NOT NULL,
  messages TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_user_updated ON chat_sessions(user_id, updated_at DESC);
`)

// settings 表早期版本的 user_id 外键不允许 'global'（全局配置）行，重建去除外键
const settingsFk = db.prepare(`SELECT COUNT(*) AS n FROM pragma_foreign_key_list('settings')`).get() as any
if (settingsFk.n > 0) {
  db.exec(`
    BEGIN;
    CREATE TABLE settings_new (
      user_id TEXT PRIMARY KEY,
      asr_base_url TEXT DEFAULT 'https://api.openai.com/v1',
      asr_api_key TEXT DEFAULT '',
      asr_model TEXT DEFAULT 'whisper-1',
      llm_base_url TEXT DEFAULT 'https://api.openai.com/v1',
      llm_api_key TEXT DEFAULT '',
      llm_model TEXT DEFAULT 'gpt-4o-mini',
      updated_at INTEGER
    );
    INSERT INTO settings_new SELECT * FROM settings;
    DROP TABLE settings;
    ALTER TABLE settings_new RENAME TO settings;
    COMMIT;
  `)
  console.log('[init] settings 表已迁移（去除外键，支持全局配置）')
}

const admin = db.prepare('SELECT id FROM users WHERE username = ?').get(ADMIN_USERNAME)
if (!admin) {
  db.prepare('INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(crypto.randomUUID(), ADMIN_USERNAME, bcrypt.hashSync(ADMIN_PASSWORD, 10), 'admin', Date.now())
  console.log(`[init] 已创建管理员账号 ${ADMIN_USERNAME}`)
}

// settings 表新增服务商类型列
try { db.exec("ALTER TABLE settings ADD COLUMN asr_provider TEXT DEFAULT 'openai'") } catch { /* 已存在 */ }
// 上传并行数（管理员可配）
try { db.exec('ALTER TABLE settings ADD COLUMN upload_concurrency INTEGER DEFAULT 2') } catch { /* 已存在 */ }
// 实时转写模型（网页录音用，阿里云百炼 realtime 系列）
try { db.exec("ALTER TABLE settings ADD COLUMN asr_realtime_model TEXT DEFAULT 'paraformer-realtime-v2'") } catch { /* 已存在 */ }
// 后期新增列的迁移
try { db.exec('ALTER TABLE recordings ADD COLUMN play_path TEXT') } catch { /* 已存在 */ }

// 附件表：一个录音可挂多个补充附件，文件存在 data/recordings/<录音id>/attachments/
db.exec(`
CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  recording_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  filename TEXT NOT NULL,
  path TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_att_rec ON attachments(recording_id);
`)

// 文件布局迁移：旧的 uploads/ m4a/ play/ 平铺目录 → 一条录音一个文件夹 data/recordings/<id>/
{
  const fs = require('node:fs')
  const recs = db.prepare('SELECT id, orig_filename, orig_path, m4a_path, play_path FROM recordings').all() as any[]
  const moveInto = (rec: any) => {
    const dir = path.join(DATA_DIR, 'recordings', rec.id)
    if (rec.orig_path && path.basename(path.dirname(rec.orig_path)) === rec.id) return // 已是新布局
    fs.mkdirSync(dir, { recursive: true })
    let { orig_path, m4a_path, play_path } = rec
    const mv = (src: string | null, dest: string) => {
      if (src && src !== dest && fs.existsSync(src)) { fs.renameSync(src, dest); return dest }
      if (src && fs.existsSync(dest)) return dest
      return null
    }
    const ext = path.extname(rec.orig_filename || '')
    if (orig_path) orig_path = mv(orig_path, path.join(dir, `source${ext}`))
    if (m4a_path) m4a_path = mv(m4a_path, path.join(dir, 'audio.m4a'))
    if (play_path) play_path = mv(play_path, path.join(dir, 'play.mp4'))
    db.prepare('UPDATE recordings SET orig_path = ?, m4a_path = ?, play_path = ? WHERE id = ?')
      .run(orig_path, m4a_path, play_path, rec.id)
  }
  for (const r of recs) {
    try { moveInto(r) } catch (e) { console.error(`[migrate] 录音 ${r.id} 文件迁移失败:`, e) }
  }
}

// 路径前缀迁移：数据从其他机器（如开发机）复制过来时，数据库里的绝对路径带有旧机器的
// 数据目录前缀（如 /Volumes/.../data），本机 DATA_DIR 不同导致文件找不到。
// 规则：路径不存在时，截取 recordings/<id>/... 或旧平铺目录（uploads|m4a|play）之后的部分，
// 重拼到当前 DATA_DIR 下；重拼后文件存在才更新。
{
  const fs = require('node:fs')
  const cols = ['orig_path', 'm4a_path', 'play_path'] as const
  const relocate = (p: string | null): string | null => {
    if (!p || fs.existsSync(p)) return p
    const tail = p.match(/(?:^|\/)(recordings|uploads|m4a|play)\/.+$/)
    if (!tail) return p
    const np = path.join(DATA_DIR, tail[0])
    return fs.existsSync(np) ? np : p
  }
  const recs = db.prepare('SELECT id, orig_path, m4a_path, play_path FROM recordings').all() as any[]
  for (const r of recs) {
    const fixed = cols.map((c) => relocate(r[c]))
    if (fixed.some((f, i) => f !== r[cols[i]])) {
      db.prepare('UPDATE recordings SET orig_path = ?, m4a_path = ?, play_path = ? WHERE id = ?')
        .run(fixed[0], fixed[1], fixed[2], r.id)
      console.log(`[migrate] 录音 ${r.id} 路径前缀已重写`)
    }
  }
}

export function uid(): string {
  return crypto.randomUUID()
}

export interface RecordingRow {
  id: string
  user_id: string
  group_id: string | null
  title: string
  orig_filename: string
  orig_path: string | null
  m4a_path: string | null
  play_path: string | null
  is_video: number
  size: number
  duration: number | null
  file_time: number | null
  status: string
  progress: number
  error: string | null
  transcript: string | null
  summary: string | null
  created_at: number
}
