import fs from 'fs'
import path from 'path'

export interface SessionRateLimitWindow {
  usedPercent: number | null
  windowDurationMins: number | null
  resetsAt: number | null
}

export interface SessionFileMeta {
  accountWorkspaceId: string | null
  sessionStartedAtMs: number | null
}

export type SessionQuotaSignal =
  | {
      kind: 'usage_limit_exceeded'
      tsMs: number
      filePath: string
      accountWorkspaceId: string | null
      sessionStartedAtMs: number | null
    }
  | {
      kind: 'quota_exhausted'
      tsMs: number
      filePath: string
      accountWorkspaceId: string | null
      sessionStartedAtMs: number | null
      limitId: string | null
      planType: string | null
      primary: SessionRateLimitWindow | null
      secondary: SessionRateLimitWindow | null
      primaryUsedPercent: number | null
      secondaryUsedPercent: number | null
      rateLimitReachedType: string | null
    }
  | {
      kind: 'quota_update'
      tsMs: number
      filePath: string
      accountWorkspaceId: string | null
      sessionStartedAtMs: number | null
      limitId: string | null
      planType: string | null
      primary: SessionRateLimitWindow | null
      secondary: SessionRateLimitWindow | null
      primaryUsedPercent: number | null
      secondaryUsedPercent: number | null
    }

const HEADER_CHUNK_BYTES = 8192
const HEADER_MAX_BYTES = 65536
const READ_CHUNK_BYTES = 262_144
const MAX_LINE_BYTES = 262_144
const HOT_FILE_IDLE_MS = 3 * 60_000
const WATCH_COALESCE_MS = 100
const MAINTENANCE_INTERVAL_MS = 60_000

const BUF_SESSION_META = Buffer.from('session_meta')
const BUF_USAGE_LIMIT = Buffer.from('usage_limit_exceeded')
const BUF_TOKEN_COUNT = Buffer.from('token_count')
const BUF_RATE_LIMITS = Buffer.from('rate_limits')
const EMPTY_BUF = Buffer.alloc(0)

function hasNonWhitespaceByte(buf: Buffer): boolean {
  for (let i = 0; i < buf.length; i += 1) {
    const b = buf[i]
    if (b !== 0x20 && b !== 0x09 && b !== 0x0d && b !== 0x0a) return true
  }
  return false
}

function parseTimestampMs(raw: unknown, fallbackMs: number): number {
  if (typeof raw === 'string') {
    const ms = Date.parse(raw)
    if (Number.isFinite(ms) && ms > 0) return ms
  }
  return fallbackMs
}

function asNonEmptyString(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : null
}

function toNullableNumber(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const n = Number(raw)
    return Number.isFinite(n) ? n : null
  }
  return null
}

function normalizeUsedPercent(raw: unknown): number | null {
  const n = toNullableNumber(raw)
  if (n == null) return null
  if (n > 0 && n < 1) return Math.round(n * 10000) / 100
  return n
}

function parseSessionWindow(raw: unknown): SessionRateLimitWindow | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const usedPercent = normalizeUsedPercent(obj.used_percent ?? obj.usedPercent)
  const windowDurationMins = toNullableNumber(obj.window_minutes ?? obj.windowDurationMins)
  const resetsAt = toNullableNumber(obj.resets_at ?? obj.resetsAt)
  if (usedPercent == null && windowDurationMins == null && resetsAt == null) return null
  return { usedPercent, windowDurationMins, resetsAt }
}

function isUsageLimitErrorInfo(raw: unknown): boolean {
  if (raw === 'usage_limit_exceeded') return true
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return 'usage_limit_exceeded' in (raw as Record<string, unknown>)
  }
  return false
}

export function parseSessionMetaLine(line: string): SessionFileMeta | null {
  const trimmed = line.trim()
  if (!trimmed) return null
  let obj: {
    timestamp?: unknown
    type?: unknown
    payload?: {
      creator_account_id?: unknown
      timestamp?: unknown
    } | null
  }
  try {
    obj = JSON.parse(trimmed)
  } catch {
    return null
  }
  if (obj?.type !== 'session_meta') return null
  const payload = obj.payload && typeof obj.payload === 'object' ? obj.payload : null
  const accountWorkspaceId = asNonEmptyString(payload?.creator_account_id)
  const parsedTs = parseTimestampMs(payload?.timestamp ?? obj.timestamp, 0)
  return {
    accountWorkspaceId,
    sessionStartedAtMs: parsedTs > 0 ? parsedTs : null
  }
}

export function parseSessionLineSignal(
  line: string,
  filePath = '',
  fallbackTsMs = Date.now(),
  meta?: SessionFileMeta
): SessionQuotaSignal | null {
  const trimmed = line.trim()
  if (!trimmed) return null
  if (
    !trimmed.includes('usage_limit_exceeded') &&
    !(trimmed.includes('token_count') && trimmed.includes('rate_limits'))
  ) {
    return null
  }
  let obj: {
    timestamp?: unknown
    type?: unknown
    payload?: {
      type?: unknown
      codex_error_info?: unknown
      error?: { codex_error_info?: unknown; message?: unknown } | string | null
      rate_limits?: {
        limit_id?: unknown
        limitId?: unknown
        plan_type?: unknown
        planType?: unknown
        primary?: unknown
        secondary?: unknown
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
  const accountWorkspaceId = meta?.accountWorkspaceId ?? null
  const sessionStartedAtMs = meta?.sessionStartedAtMs ?? null

  const errObj = typeof payload.error === 'object' && payload.error ? payload.error : null
  if (isUsageLimitErrorInfo(errObj?.codex_error_info) || isUsageLimitErrorInfo(payload.codex_error_info)) {
    return { kind: 'usage_limit_exceeded', tsMs, filePath, accountWorkspaceId, sessionStartedAtMs }
  }

  if (obj.type === 'event_msg' && payload.type === 'token_count' && payload.rate_limits) {
    const rl = payload.rate_limits
    const primary = parseSessionWindow(rl.primary)
    const secondary = parseSessionWindow(rl.secondary)
    const primaryUsed = primary?.usedPercent ?? null
    const secondaryUsed = secondary?.usedPercent ?? null
    const limitId = asNonEmptyString(rl.limit_id ?? rl.limitId)
    const planType = asNonEmptyString(rl.plan_type ?? rl.planType)
    const reachedType =
      rl.rate_limit_reached_type == null ? null : String(rl.rate_limit_reached_type)
    const reached = reachedType != null
    if (reached || (primaryUsed != null && primaryUsed >= 100) || (secondaryUsed != null && secondaryUsed >= 100)) {
      return {
        kind: 'quota_exhausted',
        tsMs,
        filePath,
        accountWorkspaceId,
        sessionStartedAtMs,
        limitId,
        planType,
        primary,
        secondary,
        primaryUsedPercent: primaryUsed,
        secondaryUsedPercent: secondaryUsed,
        rateLimitReachedType: reachedType
      }
    }
    if (primary != null || secondary != null) {
      return {
        kind: 'quota_update',
        tsMs,
        filePath,
        accountWorkspaceId,
        sessionStartedAtMs,
        limitId,
        planType,
        primary,
        secondary,
        primaryUsedPercent: primaryUsed,
        secondaryUsedPercent: secondaryUsed
      }
    }
  }
  return null
}

function readFirstLineFromFd(fd: number): string | null {
  const chunks: Buffer[] = []
  let total = 0
  let position = 0
  while (total < HEADER_MAX_BYTES) {
    const buf = Buffer.alloc(HEADER_CHUNK_BYTES)
    const n = fs.readSync(fd, buf, 0, HEADER_CHUNK_BYTES, position)
    if (n <= 0) break
    const slice = buf.subarray(0, n)
    const nlIndex = slice.indexOf(0x0a)
    if (nlIndex >= 0) {
      chunks.push(slice.subarray(0, nlIndex))
      return Buffer.concat(chunks).toString('utf8')
    }
    chunks.push(slice)
    total += n
    position += n
  }
  return chunks.length > 0 ? Buffer.concat(chunks).toString('utf8') : null
}

function getDateFolder(baseDir: string, date: Date): string {
  const y = String(date.getFullYear())
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return path.join(baseDir, y, m, d)
}

interface TailState {
  offset: number
  pendingBuf: Buffer
  discardingLongLine: boolean
  metaLoaded: boolean
  accountWorkspaceId: string | null
  sessionStartedAtMs: number | null
}

export interface SessionQuotaWatcherOptions {
  sessionsRoot: string
  onSignal: (signal: SessionQuotaSignal) => void
  pollIntervalMs?: number
  hotFileIdleMs?: number
  watchCoalesceMs?: number
}

export class SessionQuotaWatcher {
  private readonly fileStates = new Map<string, TailState>()
  private readonly watchers = new Map<string, fs.FSWatcher>()
  private readonly hotFiles = new Map<string, number>()
  private readonly pendingWatchReads = new Map<string, NodeJS.Timeout>()
  private readonly dirMtimes = new Map<string, number>()
  private rootWatcher: fs.FSWatcher | null = null
  private hotPollTimer: NodeJS.Timeout | null = null
  private maintenanceTimer: NodeJS.Timeout | null = null
  private started = false
  private lastScanDay = ''

  constructor(private readonly options: SessionQuotaWatcherOptions) {}

  start(): void {
    if (this.started) return
    this.started = true
    this.refreshWatchedDirs(true)
    this.maintenanceTimer = setInterval(() => {
      this.runMaintenance()
    }, MAINTENANCE_INTERVAL_MS)
  }

  stop(): void {
    this.started = false
    this.stopHotPollTimer()
    if (this.maintenanceTimer) {
      clearInterval(this.maintenanceTimer)
      this.maintenanceTimer = null
    }
    for (const timer of this.pendingWatchReads.values()) {
      clearTimeout(timer)
    }
    this.pendingWatchReads.clear()
    if (this.rootWatcher) {
      try {
        this.rootWatcher.close()
      } catch {
        void 0
      }
      this.rootWatcher = null
    }
    for (const watcher of this.watchers.values()) {
      try {
        watcher.close()
      } catch {
        continue
      }
    }
    this.watchers.clear()
    this.hotFiles.clear()
    this.dirMtimes.clear()
    this.fileStates.clear()
    this.lastScanDay = ''
  }

  getActiveHotFileCount(): number {
    return this.hotFiles.size
  }

  isHotPollRunning(): boolean {
    return this.hotPollTimer !== null
  }

  private getHotFileIdleMs(): number {
    return this.options.hotFileIdleMs ?? HOT_FILE_IDLE_MS
  }

  private getWatchCoalesceMs(): number {
    return this.options.watchCoalesceMs ?? WATCH_COALESCE_MS
  }

  private getTargetDirs(): string[] {
    const now = new Date()
    const yesterday = new Date(now.getTime() - 86_400_000)
    return [getDateFolder(this.options.sessionsRoot, yesterday), getDateFolder(this.options.sessionsRoot, now)]
  }

  private isTrackedSessionPath(filePath: string): boolean {
    if (!filePath.endsWith('.jsonl')) return false
    const parent = path.resolve(path.dirname(filePath)).toLowerCase()
    return this.getTargetDirs().some((dir) => path.resolve(dir).toLowerCase() === parent)
  }

  private markHotFile(filePath: string, nowMs = Date.now()): void {
    if (!this.started) return
    this.hotFiles.set(filePath, nowMs)
    this.ensureHotPollTimer()
  }

  private ensureHotPollTimer(): void {
    if (!this.started || this.hotPollTimer || this.hotFiles.size === 0) return
    const intervalMs = this.options.pollIntervalMs ?? 2000
    this.hotPollTimer = setInterval(() => {
      this.pollHotFiles()
    }, intervalMs)
  }

  private stopHotPollTimer(): void {
    if (this.hotPollTimer) {
      clearInterval(this.hotPollTimer)
      this.hotPollTimer = null
    }
  }

  private scheduleWatchRead(filePath: string): void {
    if (!this.started) return
    this.markHotFile(filePath)
    if (this.pendingWatchReads.has(filePath)) return
    const delayMs = this.getWatchCoalesceMs()
    const run = () => {
      this.pendingWatchReads.delete(filePath)
      if (!this.started) return
      if (this.readAppendedLines(filePath, false)) {
        this.markHotFile(filePath)
      }
    }
    if (delayMs <= 0) {
      run()
      return
    }
    const timer = setTimeout(run, delayMs)
    this.pendingWatchReads.set(filePath, timer)
  }

  private pollHotFiles(): void {
    const nowMs = Date.now()
    const idleLimitMs = this.getHotFileIdleMs()
    for (const [filePath, lastActiveMs] of this.hotFiles) {
      if (this.readAppendedLines(filePath, false)) {
        this.hotFiles.set(filePath, nowMs)
        continue
      }
      if (nowMs - lastActiveMs >= idleLimitMs) {
        this.hotFiles.delete(filePath)
      }
    }
    if (this.hotFiles.size === 0) {
      this.stopHotPollTimer()
    }
  }

  private tryAttachRootWatcher(): boolean {
    if (this.rootWatcher) return true
    if (process.platform !== 'win32' && process.platform !== 'darwin') return false
    if (!fs.existsSync(this.options.sessionsRoot)) return false
    try {
      const watcher = fs.watch(this.options.sessionsRoot, { recursive: true }, (_event, filename) => {
        if (!filename || !filename.endsWith('.jsonl')) return
        const fullPath = path.join(this.options.sessionsRoot, filename)
        if (!this.isTrackedSessionPath(fullPath)) return
        this.scheduleWatchRead(fullPath)
      })
      watcher.on('error', () => {
        try {
          watcher.close()
        } catch {
          void 0
        }
        if (this.rootWatcher === watcher) {
          this.rootWatcher = null
        }
      })
      this.rootWatcher = watcher
      return true
    } catch {
      return false
    }
  }

  private runMaintenance(): void {
    if (!this.started) return
    this.refreshWatchedDirs(false)
    if (this.rootWatcher) return
    for (const dir of this.getTargetDirs()) {
      let stat: fs.Stats
      try {
        stat = fs.statSync(dir)
      } catch {
        continue
      }
      const prevMtime = this.dirMtimes.get(dir)
      if (prevMtime === stat.mtimeMs) continue
      this.dirMtimes.set(dir, stat.mtimeMs)
      this.scanDirForNewOrHotFiles(dir, false)
    }
  }

  private refreshWatchedDirs(initial: boolean): void {
    const now = new Date()
    const dayKey = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`
    const dirs = this.getTargetDirs()
    const dirSet = new Set(dirs)
    const hasRootWatcher = this.tryAttachRootWatcher()

    if (!hasRootWatcher) {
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
              this.scheduleWatchRead(path.join(dir, filename))
            })
            this.watchers.set(dir, watcher)
          } catch {
            continue
          }
        }
      }
    }

    if (initial || dayKey !== this.lastScanDay) {
      this.lastScanDay = dayKey
      for (const dir of dirs) {
        this.scanDirForNewOrHotFiles(dir, initial)
      }
      this.pruneFileStates(dirSet)
    }
  }

  private pruneFileStates(validDirs: Set<string>): void {
    for (const filePath of this.fileStates.keys()) {
      if (!validDirs.has(path.dirname(filePath))) {
        this.fileStates.delete(filePath)
        this.hotFiles.delete(filePath)
      }
    }
    for (const dir of this.dirMtimes.keys()) {
      if (!validDirs.has(dir)) {
        this.dirMtimes.delete(dir)
      }
    }
    if (this.hotFiles.size === 0) {
      this.stopHotPollTimer()
    }
  }

  private scanDirForNewOrHotFiles(dir: string, seekToEndOnly: boolean): void {
    let dirStat: fs.Stats
    try {
      dirStat = fs.statSync(dir)
    } catch {
      return
    }
    this.dirMtimes.set(dir, dirStat.mtimeMs)
    let names: string[]
    try {
      names = fs.readdirSync(dir)
    } catch {
      return
    }
    const nowMs = Date.now()
    const hotCutoffMs = nowMs - this.getHotFileIdleMs()
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue
      const filePath = path.join(dir, name)
      if (!seekToEndOnly && this.fileStates.has(filePath)) continue
      const changed = this.readAppendedLines(filePath, seekToEndOnly)
      if (changed) {
        this.markHotFile(filePath, nowMs)
      } else if (seekToEndOnly) {
        try {
          const stat = fs.statSync(filePath)
          if (stat.mtimeMs >= hotCutoffMs) {
            this.markHotFile(filePath, stat.mtimeMs)
          }
        } catch {
          continue
        }
      }
    }
  }

  private processCompletedLine(
    lineBuf: Buffer,
    filePath: string,
    mtimeMs: number,
    state: {
      metaLoaded: boolean
      accountWorkspaceId: string | null
      sessionStartedAtMs: number | null
    }
  ): void {
    if (lineBuf.length === 0) return
    const needMeta = !state.metaLoaded || state.accountWorkspaceId == null
    const hasMetaMarker = needMeta && lineBuf.includes(BUF_SESSION_META)
    const hasSignalMarker =
      lineBuf.includes(BUF_USAGE_LIMIT) ||
      (lineBuf.includes(BUF_TOKEN_COUNT) && lineBuf.includes(BUF_RATE_LIMITS))

    if (!hasMetaMarker && !hasSignalMarker) {
      if (needMeta && hasNonWhitespaceByte(lineBuf)) {
        state.metaLoaded = true
      }
      return
    }

    const line = lineBuf.toString('utf8')
    if (hasMetaMarker) {
      const parsedMeta = parseSessionMetaLine(line)
      if (parsedMeta) {
        if (parsedMeta.accountWorkspaceId != null) state.accountWorkspaceId = parsedMeta.accountWorkspaceId
        if (parsedMeta.sessionStartedAtMs != null && state.sessionStartedAtMs == null) {
          state.sessionStartedAtMs = parsedMeta.sessionStartedAtMs
        }
        state.metaLoaded = true
        return
      }
      if (line.trim().length > 0) {
        state.metaLoaded = true
      }
    }
    if (!hasSignalMarker) return

    const signal = parseSessionLineSignal(line, filePath, mtimeMs, {
      accountWorkspaceId: state.accountWorkspaceId,
      sessionStartedAtMs: state.sessionStartedAtMs
    })
    if (signal) {
      this.options.onSignal(signal)
    }
  }

  readAppendedLines(filePath: string, seekToEndOnly: boolean): boolean {
    let stat: fs.Stats
    try {
      stat = fs.statSync(filePath)
    } catch {
      return false
    }
    if (!stat.isFile()) return false

    const existing = this.fileStates.get(filePath)
    if (!existing && seekToEndOnly) {
      this.fileStates.set(filePath, {
        offset: stat.size,
        pendingBuf: EMPTY_BUF,
        discardingLongLine: false,
        metaLoaded: false,
        accountWorkspaceId: null,
        sessionStartedAtMs: null
      })
      return false
    }

    let offset = existing?.offset ?? 0
    let pendingBuf = existing?.pendingBuf ?? EMPTY_BUF
    let discardingLongLine = existing?.discardingLongLine ?? false
    const metaState = {
      metaLoaded: existing?.metaLoaded ?? false,
      accountWorkspaceId: existing?.accountWorkspaceId ?? null,
      sessionStartedAtMs: existing?.sessionStartedAtMs ?? null
    }

    if (stat.size < offset) {
      offset = 0
      pendingBuf = EMPTY_BUF
      discardingLongLine = false
      metaState.metaLoaded = false
      metaState.accountWorkspaceId = null
      metaState.sessionStartedAtMs = null
    }
    if (stat.size === offset) {
      if (!existing) {
        this.fileStates.set(filePath, {
          offset,
          pendingBuf,
          discardingLongLine,
          metaLoaded: metaState.metaLoaded,
          accountWorkspaceId: metaState.accountWorkspaceId,
          sessionStartedAtMs: metaState.sessionStartedAtMs
        })
      }
      return false
    }

    let fd: number | null = null
    let totalBytesRead = 0
    try {
      fd = fs.openSync(filePath, 'r')
      const fstat = fs.fstatSync(fd)
      const mtimeMs = fstat.mtimeMs
      const size = fstat.size
      if (size < offset) {
        offset = 0
        pendingBuf = EMPTY_BUF
        discardingLongLine = false
        metaState.metaLoaded = false
        metaState.accountWorkspaceId = null
        metaState.sessionStartedAtMs = null
      }
      if (!metaState.metaLoaded && offset > 0) {
        const firstLine = readFirstLineFromFd(fd)
        const parsedMeta = firstLine ? parseSessionMetaLine(firstLine) : null
        if (parsedMeta) {
          metaState.accountWorkspaceId = parsedMeta.accountWorkspaceId
          metaState.sessionStartedAtMs = parsedMeta.sessionStartedAtMs
        }
        metaState.metaLoaded = true
      }

      const readBuf = Buffer.allocUnsafe(Math.min(Math.max(size - offset, 1), READ_CHUNK_BYTES))
      while (offset < size) {
        const toRead = Math.min(size - offset, readBuf.length)
        const bytesRead = fs.readSync(fd, readBuf, 0, toRead, offset)
        if (bytesRead <= 0) break
        offset += bytesRead
        totalBytesRead += bytesRead

        let cursor = 0
        while (cursor < bytesRead) {
          const nlIdx = readBuf.indexOf(0x0a, cursor)
          if (nlIdx < 0 || nlIdx >= bytesRead) {
            const tail = readBuf.subarray(cursor, bytesRead)
            if (!discardingLongLine) {
              if (pendingBuf.length + tail.length > MAX_LINE_BYTES) {
                pendingBuf = EMPTY_BUF
                discardingLongLine = true
              } else {
                pendingBuf = pendingBuf.length === 0 ? Buffer.from(tail) : Buffer.concat([pendingBuf, tail])
              }
            }
            break
          }

          let lineEnd = nlIdx
          if (lineEnd > cursor && readBuf[lineEnd - 1] === 0x0d) {
            lineEnd -= 1
          }
          const segment = readBuf.subarray(cursor, lineEnd)
          cursor = nlIdx + 1

          if (discardingLongLine) {
            discardingLongLine = false
            pendingBuf = EMPTY_BUF
            continue
          }

          if (pendingBuf.length === 0) {
            this.processCompletedLine(segment, filePath, mtimeMs, metaState)
          } else if (pendingBuf.length + segment.length <= MAX_LINE_BYTES) {
            const fullLine = Buffer.concat([pendingBuf, segment])
            pendingBuf = EMPTY_BUF
            this.processCompletedLine(fullLine, filePath, mtimeMs, metaState)
          } else {
            pendingBuf = EMPTY_BUF
          }
        }
      }
    } catch {
      return totalBytesRead > 0
    } finally {
      if (fd != null) {
        try {
          fs.closeSync(fd)
        } catch {
          void 0
        }
      }
    }

    if (totalBytesRead <= 0) return false
    this.fileStates.set(filePath, {
      offset,
      pendingBuf,
      discardingLongLine,
      metaLoaded: metaState.metaLoaded,
      accountWorkspaceId: metaState.accountWorkspaceId,
      sessionStartedAtMs: metaState.sessionStartedAtMs
    })
    return true
  }
}
