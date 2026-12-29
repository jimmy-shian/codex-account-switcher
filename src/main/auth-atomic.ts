import fs from 'fs'
import path from 'path'
import { randomUUID } from 'crypto'

const DEFAULT_AUTH_BACKUP_KEEP = 5
const AUTH_BACKUP_PREFIX = 'auth.json.bak.'

export function pruneAuthBackups(dir: string, keepCount = DEFAULT_AUTH_BACKUP_KEEP): number {
  const keep = Math.max(0, Math.floor(keepCount))
  let entries: string[]
  try {
    entries = fs.readdirSync(dir)
  } catch {
    return 0
  }
  const backups = entries
    .filter((name) => name.startsWith(AUTH_BACKUP_PREFIX))
    .map((name) => {
      const fullPath = path.join(dir, name)
      const suffixTs = Number(name.slice(AUTH_BACKUP_PREFIX.length))
      let sortKey = Number.isFinite(suffixTs) && suffixTs > 0 ? suffixTs : 0
      if (sortKey === 0) {
        try {
          sortKey = fs.statSync(fullPath).mtimeMs
        } catch {
          sortKey = 0
        }
      }
      return { fullPath, sortKey }
    })
    .sort((a, b) => b.sortKey - a.sortKey)

  let removed = 0
  for (const item of backups.slice(keep)) {
    try {
      fs.unlinkSync(item.fullPath)
      removed += 1
    } catch {
      continue
    }
  }
  return removed
}

export function backupLiveAuthIfExists(
  livePath: string,
  keepCount = DEFAULT_AUTH_BACKUP_KEEP
): string | null {
  const dir = path.dirname(livePath)
  if (!fs.existsSync(livePath)) return null
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  const ts = Date.now()
  const backupPath = path.join(dir, `${AUTH_BACKUP_PREFIX}${ts}`)
  fs.copyFileSync(livePath, backupPath)
  pruneAuthBackups(dir, keepCount)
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
