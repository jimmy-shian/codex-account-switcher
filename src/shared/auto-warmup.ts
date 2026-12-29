import { getQuotaDisplayWindows, getQuotaWindowDisplayMode } from './quota-summary'
import type { AutoWarmupSettings, QuotaWindow, SavedAccount } from './types'

export const DEFAULT_AUTO_WARMUP_SETTINGS: AutoWarmupSettings = {
  enabled: true,
  lastResetAt: {},
  cooldownUntil: {},
  lastWeeklyResetAt: {}
}

export const AUTO_WARMUP_MAX_STALE_SEC = 6 * 3600
export const AUTO_WARMUP_SUCCESS_COOLDOWN_SEC = 5 * 3600
export const AUTO_WARMUP_FAILURE_COOLDOWN_SEC = 30 * 60

function normalizeTs(ts: unknown): number | null {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return null
  if (ts > 1e12) return Math.floor(ts / 1000)
  return Math.floor(ts)
}

export function normalizeAutoWarmupLastResetAt(value: unknown): Record<string, number> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const out: Record<string, number> = {}
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!key) continue
    const ts = normalizeTs(raw)
    if (ts != null) out[key] = ts
  }
  return out
}

export function normalizeAutoWarmupSettings(value: unknown): AutoWarmupSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {
      enabled: DEFAULT_AUTO_WARMUP_SETTINGS.enabled,
      lastResetAt: {},
      cooldownUntil: {},
      lastWeeklyResetAt: {}
    }
  }
  const obj = value as {
    enabled?: unknown
    lastResetAt?: unknown
    cooldownUntil?: unknown
    lastWeeklyResetAt?: unknown
  }
  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : DEFAULT_AUTO_WARMUP_SETTINGS.enabled,
    lastResetAt: normalizeAutoWarmupLastResetAt(obj.lastResetAt),
    cooldownUntil: normalizeAutoWarmupLastResetAt(obj.cooldownUntil),
    lastWeeklyResetAt: normalizeAutoWarmupLastResetAt(obj.lastWeeklyResetAt)
  }
}

export function isAccountEligibleForAutoWarmup(status: SavedAccount['status']): boolean {
  return status !== 'unauthorized' && status !== 'snapshot_corrupt' && status !== 'app_server_failed'
}

export type FiveHourWarmupReason = 'expired' | 'unused'

export interface DueFiveHourWarmup {
  account: SavedAccount
  resetsAt: number | null
  weeklyResetAt: number | null
  reason: FiveHourWarmupReason
}

function getRawFiveHourWindow(account: SavedAccount): QuotaWindow | null {
  const q = account.lastQuotaSnapshot
  if (!q) return null
  const mode = getQuotaWindowDisplayMode(q)
  if (mode === 'primary-only' || mode === 'dual') return q.primary
  return null
}

export function getWeeklyResetTs(account: SavedAccount): number | null {
  const display = getQuotaDisplayWindows(account.lastQuotaSnapshot, 'zh-CN')
  if (!display.sevenDay.provided) return null
  return normalizeTs(display.sevenDay.resetsAt)
}

export function getFiveHourResetTs(account: SavedAccount): number | null {
  const raw = getRawFiveHourWindow(account)
  if (!raw) return null
  return normalizeTs(raw.resetsAt)
}

export function getFiveHourWarmupReason(
  account: SavedAccount,
  settings: Pick<AutoWarmupSettings, 'lastResetAt' | 'cooldownUntil'> & {
    lastWeeklyResetAt?: Record<string, number>
  },
  nowSec: number,
  maxStaleSec = AUTO_WARMUP_MAX_STALE_SEC
): { reason: FiveHourWarmupReason; resetsAt: number | null; weeklyResetAt: number | null } | null {
  if (!isAccountEligibleForAutoWarmup(account.status)) return null
  const rawFiveHour = getRawFiveHourWindow(account)
  if (!rawFiveHour) return null
  const display = getQuotaDisplayWindows(account.lastQuotaSnapshot, 'zh-CN')
  if (display.sevenDay.provided && display.sevenDay.remaining != null && display.sevenDay.remaining <= 0) {
    return null
  }
  const resetsAt = normalizeTs(rawFiveHour.resetsAt)
  const weeklyResetAt = getWeeklyResetTs(account)
  const prevWeeklyResetAt = settings.lastWeeklyResetAt?.[account.id]
  const weeklyCycleChanged =
    weeklyResetAt != null && prevWeeklyResetAt !== undefined && prevWeeklyResetAt !== weeklyResetAt

  if (resetsAt != null && resetsAt <= nowSec) {
    if (nowSec - resetsAt > maxStaleSec) return null
    if ((settings.lastResetAt[account.id] ?? 0) >= resetsAt) return null
    return { reason: 'expired', resetsAt, weeklyResetAt }
  }
  if (rawFiveHour.usedPercent === 0) {
    const missingWeeklyRecordOnReset = weeklyResetAt != null && prevWeeklyResetAt === undefined
    if (!weeklyCycleChanged && !missingWeeklyRecordOnReset && (settings.cooldownUntil[account.id] ?? 0) > nowSec) {
      return null
    }
    return { reason: 'unused', resetsAt, weeklyResetAt }
  }
  return null
}

export function isFiveHourResetDue(
  account: SavedAccount,
  lastResetAt: Record<string, number>,
  nowSec: number,
  maxStaleSec = AUTO_WARMUP_MAX_STALE_SEC,
  cooldownUntil: Record<string, number> = {},
  lastWeeklyResetAt: Record<string, number> = {}
): number | null {
  const hit = getFiveHourWarmupReason(
    account,
    { lastResetAt, cooldownUntil, lastWeeklyResetAt },
    nowSec,
    maxStaleSec
  )
  if (!hit) return null
  return hit.resetsAt ?? nowSec
}

export function resolveWarmupSuccessCooldown(
  account: SavedAccount | null | undefined,
  doneSec: number
): number {
  const resetsAt = account ? getFiveHourResetTs(account) : null
  if (resetsAt != null && resetsAt > doneSec && resetsAt <= doneSec + AUTO_WARMUP_SUCCESS_COOLDOWN_SEC + 60) {
    return resetsAt
  }
  return doneSec + AUTO_WARMUP_SUCCESS_COOLDOWN_SEC
}

export function collectDueFiveHourWarmupAccounts(
  accounts: SavedAccount[],
  settings: AutoWarmupSettings,
  nowSec = Math.floor(Date.now() / 1000),
  maxStaleSec = AUTO_WARMUP_MAX_STALE_SEC
): DueFiveHourWarmup[] {
  if (!settings.enabled) return []
  const due: DueFiveHourWarmup[] = []
  for (const account of accounts) {
    const hit = getFiveHourWarmupReason(account, settings, nowSec, maxStaleSec)
    if (!hit) continue
    due.push({
      account,
      resetsAt: hit.resetsAt,
      weeklyResetAt: hit.weeklyResetAt,
      reason: hit.reason
    })
  }
  return due.sort((a, b) => {
    const ta = a.resetsAt ?? Number.MAX_SAFE_INTEGER
    const tb = b.resetsAt ?? Number.MAX_SAFE_INTEGER
    if (ta !== tb) return ta - tb
    return a.account.email.localeCompare(b.account.email)
  })
}
