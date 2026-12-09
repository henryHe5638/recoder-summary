/**
 * 录音文件删除：新布局整文件夹删除，兼容旧布局逐文件删除。
 */
import fs from 'node:fs'
import path from 'node:path'
import { DATA_DIR } from './config'
import { RecordingRow } from './db'

/** 删除录音文件：新布局整文件夹删除，旧布局逐文件删除 */
export function deleteFiles(rec: RecordingRow) {
  for (const p of [rec.orig_path, rec.m4a_path, (rec as any).play_path]) {
    try { if (p && fs.existsSync(p)) fs.unlinkSync(p) } catch { /* ignore */ }
  }
  try { fs.rmSync(path.join(DATA_DIR, 'recordings', rec.id), { recursive: true, force: true }) } catch { /* ignore */ }
}
