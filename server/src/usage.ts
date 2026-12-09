/**
 * 磁盘占用统计：按用户汇总源文件与转码文件的实际大小。
 */
import fs from 'node:fs'
import { db } from './db'

/** 统计某用户的录音文件实际占用磁盘大小（原始文件 + m4a） */
export function diskUsage(userId: string): { count: number; bytes: number } {
  const recs = db.prepare('SELECT orig_path, m4a_path FROM recordings WHERE user_id = ?').all(userId) as any[]
  let bytes = 0
  for (const r of recs) {
    for (const p of [r.orig_path, r.m4a_path]) {
      try { if (p && fs.existsSync(p)) bytes += fs.statSync(p).size } catch { /* ignore */ }
    }
  }
  return { count: recs.length, bytes }
}
