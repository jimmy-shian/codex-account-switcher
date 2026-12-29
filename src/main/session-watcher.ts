import fs from 'fs'
import path from 'path'

export type SessionQuotaSignal =
  | {
      kind: 'usage_limit_exceeded'
      tsMs: number
      filePath: string
    }
  | {
      kind: 'quota_exhausted'
      tsMs: number
      filePath: string
      primaryUsedPercent: number | null
      secondaryUsedPercent: number | null
    }

function parseTimestampMs(raw: unknown, fallbackMs: number): number {
  if (typeof raw === 'string') {
    const ms = Date.parse(raw)
    if (Number.isFinite(ms) && ms > 0) return ms
  }
  return fallbackMs
}

export function parseSessionLineSignal(
  line: string,
  filePath = '',
  fallbackTsMs = Date.now()
): SessionQuotaSignal | null {
  const trimmed = line.trim()
  if (!trimmed) return null
  let obj: {
    timestamp?: unknown
    type?: unknown
    payload?: {
      type?: unknown
      error?: { codex_error_info?: unknown; message?: unknown } | string | null
      rate_limits?: {
        primary?: { used_percent?: unknown } | null
        secondary?: { used_percent?: unknown } | null
        rate_limit_reached_type?: unknown
      } | null
    } | null
  }
  try {
    obj = JSON.parse(trimmed)
  } catch {
    return null
  }
  const payload = obj?.payload
  if (!payload || typeof payload !== 'object') return null
  const tsMs = parseTimestampMs(obj.timestamp, fallbackTsMs)

  const errObj = typeof payload.error === 'object' && payload.error ? payload.error : null
  if (errObj?.codex_error_info === 'usage_limit_exceeded') {
    return { kind: 'usage_limit_exceeded', tsMs, filePath }
  }

  if (obj.type === 'event_msg' && payload.type === 'token_count' && payload.rate_limits) {
    const rl = payload.rate_limits
    const primaryUsed = typeof rl.primary?.used_percent === 'number' ? rl.primary.used_percent : null
    const secondaryUsed = typeof rl.secondary?.used_percent === 'number' ? rl.secondary.used_percent : null
    const reached = rl.rate_limit_reached_type != null
    if (reached || (primaryUsed != null && primaryUsed >= 100) || (secondaryUsed != null && secondaryUsed >= 100)) {
      return {
        kind: 'quota_exhausted',
        tsMs,
        filePath,
        primaryUsedPercent: primaryUsed,
        secondaryUsedPercent: secondaryUsed
      }
    }
  }
  return null
}

function getDateFolder(baseDir: string, date: Date): string {
  const y = String(date.getFullYear())
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return path.join(baseDir, y, m, d)
}

interface TailState {
  offset: number
  pending: string
}

export interface SessionQuotaWatcherOptions {
  sessionsRoot: string
  onSignal: (signal: SessionQuotaSignal) => void
  pollIntervalMs?: number
}

export class SessionQuotaWatcher {
  private readonly fileStates = new Map<string, TailState>()
  private readonly watchers = new Map<string, fs.FSWatcher>()
  private pollTimer: NodeJS.Timeout | null = null
  private started = false
  private lastScanDay = ''

  constructor(private readonly options: SessionQuotaWatcherOptions) {}

  start(): void {
    if (this.started) return
    this.started = true
    this.refreshWatchedDirs(true)
    const intervalMs = this.options.pollIntervalMs ?? 2000
    this.pollTimer = setInterval(() => {
      this.refreshWatchedDirs(false)
      this.scanActiveDirs(false)
    }, intervalMs)
  }

  stop(): void {
    this.started = false
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
    for (const watcher of this.watchers.values()) {
      try {
        watcher.close()
      } catch {
        continue
      }
    }
    this.watchers.clear()
    this.fileStates.clear()
    this.lastScanDay = ''
  }

  private getTargetDirs(): string[] {
    const now = new Date()
    const yesterday = new Date(now.getTime() - 86_400_000)
    return [getDateFolder(this.options.sessionsRoot, yesterday), getDateFolder(this.options.sessionsRoot, now)]
  }

  private refreshWatchedDirs(initial: boolean): void {
    const now = new Date()
    const dayKey = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`
    const dirs = this.getTargetDirs()
    const dirSet = new Set(dirs)

    for (const [watchedDir, watcher] of this.watchers) {
      if (!dirSet.has(watchedDir)) {
        try {
          watcher.close()
        } catch {
          continue
        }
        this.watchers.delete(watchedDir)
      }
    }

    for (const dir of dirs) {
      if (!fs.existsSync(dir)) continue
      if (!this.watchers.has(dir)) {
        try {
          const watcher = fs.watch(dir, (_event, filename) => {
            if (!filename || !filename.endsWith('.jsonl')) return
            this.readAppendedLines(path.join(dir, filename), false)
          })
          this.watchers.set(dir, watcher)
        } catch {
          continue
        }
      }
    }

    if (initial || dayKey !== this.lastScanDay) {
      this.lastScanDay = dayKey
      this.scanActiveDirs(initial)
      this.pruneFileStates(dirSet)
    }
  }

  private pruneFileStates(validDirs: Set<string>): void {
    for (const filePath of this.fileStates.keys()) {
      if (!validDirs.has(path.dirname(filePath))) {
        this.fileStates.delete(filePath)
      }
    }
  }

  private scanActiveDirs(seekToEndOnly: boolean): void {
    for (const dir of this.getTargetDirs()) {
      if (!fs.existsSync(dir)) continue
      let names: string[]
      try {
        names = fs.readdirSync(dir)
      } catch {
        continue
      }
      for (const name of names) {
        if (!name.endsWith('.jsonl')) continue
        this.readAppendedLines(path.join(dir, name), seekToEndOnly)
      }
    }
  }

  readAppendedLines(filePath: string, seekToEndOnly: boolean): void {
    let stat: fs.Stats
    try {
      stat = fs.statSync(filePath)
    } catch {
      return
    }
    if (!stat.isFile()) return

    const existing = this.fileStates.get(filePath)
    if (!existing && seekToEndOnly) {
      this.fileStates.set(filePath, { offset: stat.size, pending: '' })
      return
    }

    let offset = existing?.offset ?? 0
    let pending = existing?.pending ?? ''
    if (stat.size < offset) {
      offset = 0
      pending = ''
    }
    if (stat.size === offset) {
      if (!existing) this.fileStates.set(filePath, { offset, pending })
      return
    }

    const toRead = stat.size - offset
    const buffer = Buffer.alloc(toRead)
    let fd: number | null = null
    let bytesRead = 0
    try {
      fd = fs.openSync(filePath, 'r')
      bytesRead = fs.readSync(fd, buffer, 0, toRead, offset)
    } catch {
      return
    } finally {
      if (fd != null) {
        try {
          fs.closeSync(fd)
        } catch {
          void 0
        }
      }
    }

    if (bytesRead <= 0) return
    const chunk = pending + buffer.subarray(0, bytesRead).toString('utf8')
    const lines = chunk.split(/\r?\n/)
    const nextPending = lines.pop() ?? ''
    this.fileStates.set(filePath, { offset: offset + bytesRead, pending: nextPending })

    for (const line of lines) {
      const signal = parseSessionLineSignal(line, filePath, stat.mtimeMs)
      if (signal) {
        this.options.onSignal(signal)
      }
    }
  }
}
