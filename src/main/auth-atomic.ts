import fs from 'fs'
import path from 'path'
import { randomUUID } from 'crypto'

export function backupLiveAuthIfExists(livePath: string): string | null {
  const dir = path.dirname(livePath)
  if (!fs.existsSync(livePath)) return null
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  const ts = Date.now()
  const backupPath = path.join(dir, `auth.json.bak.${ts}`)
  fs.copyFileSync(livePath, backupPath)
  return backupPath
}

export function atomicWriteAuthJson(livePath: string, contentUtf8: string): void {
  writeFileWithReplacement(livePath, contentUtf8, true)
}

export function atomicWriteFile(livePath: string, content: string | Buffer): void {
  writeFileWithReplacement(livePath, content, false)
}

function writeFileWithReplacement(livePath: string, content: string | Buffer, allowCopy: boolean): void {
  const dir = path.dirname(livePath)
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  const tmp = path.join(dir, `.${path.basename(livePath)}.tmp.${randomUUID()}`)
  try {
    fs.writeFileSync(tmp, content, 'utf8')
    try {
      fs.renameSync(tmp, livePath)
    } catch (error) {
      if (!allowCopy) throw error
      fs.copyFileSync(tmp, livePath)
      fs.unlinkSync(tmp)
    }
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {
      /* 保留原始寫入錯誤。 */
    }
    throw error
  }
}
