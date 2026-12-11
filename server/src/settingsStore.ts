/**
 * 全局模型配置读写（仅管理员可改，对全站生效）。
 * // 兼容旧版按用户配置：全局配置为空时自动迁移最近更新的一份。
 */
import { db } from './db'
import { UserSettings } from './providers'

const GLOBAL_ID = 'global'

/** 全局模型配置（仅管理员可改）。兼容旧的按用户配置：自动迁移最近更新的那份。 */
export function getGlobalSettings(): UserSettings {
  db.prepare('INSERT OR IGNORE INTO settings (user_id) VALUES (?)').run(GLOBAL_ID)
  let row = db.prepare('SELECT * FROM settings WHERE user_id = ?').get(GLOBAL_ID) as any
  if (row && !row.asr_api_key && !row.llm_api_key) {
    const legacy = db.prepare(
      "SELECT * FROM settings WHERE user_id != 'global' AND (asr_api_key != '' OR llm_api_key != '') ORDER BY updated_at DESC LIMIT 1",
    ).get() as any
    if (legacy) {
      db.prepare(`UPDATE settings SET asr_base_url=?, asr_api_key=?, asr_model=?, llm_base_url=?, llm_api_key=?, llm_model=?, updated_at=? WHERE user_id=?`)
        .run(legacy.asr_base_url, legacy.asr_api_key, legacy.asr_model, legacy.llm_base_url, legacy.llm_api_key, legacy.llm_model, Date.now(), GLOBAL_ID)
      row = db.prepare('SELECT * FROM settings WHERE user_id = ?').get(GLOBAL_ID)
    }
  }
  return row as UserSettings
}

export function updateGlobalSettings(patch: Partial<UserSettings>) {
  db.prepare('INSERT OR IGNORE INTO settings (user_id) VALUES (?)').run(GLOBAL_ID)
  const fields = ['asr_provider', 'asr_base_url', 'asr_api_key', 'asr_model', 'asr_realtime_model', 'llm_base_url', 'llm_api_key', 'llm_model'] as const
  const updates: string[] = []
  const params: any[] = []
  for (const f of fields) {
    if (patch[f] !== undefined) { updates.push(`${f} = ?`); params.push(String(patch[f])) }
  }
  // 上传并行数（数字列，单独处理）
  const uc = (patch as any).upload_concurrency
  if (uc !== undefined) {
    updates.push('upload_concurrency = ?')
    params.push(Math.max(1, Math.min(10, Number(uc) || 2)))
  }
  if (updates.length) {
    params.push(Date.now(), GLOBAL_ID)
    db.prepare(`UPDATE settings SET ${updates.join(', ')}, updated_at = ? WHERE user_id = ?`).run(...params)
  }
}
