import { getQuotaDisplayWindows, getQuotaWindowDisplayMode } from './quota-summary'
import type { AutoWarmupSettings, QuotaWindow, SavedAccount } from './types'

export const DEFAULT_AUTO_WARMUP_SETTINGS: AutoWarmupSettings = {
  enabled: true,
  lastResetAt: {},
  cooldownUntil: {}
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
      cooldownUntil: {}
    }
  }
  const obj = value as { enabled?: unknown; lastResetAt?: unknown; cooldownUntil?: unknown }
  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : DEFAULT_AUTO_WARMUP_SETTINGS.enabled,
    lastResetAt: normalizeAutoWarmupLastResetAt(obj.lastResetAt),
    cooldownUntil: normalizeAutoWarmupLastResetAt(obj.cooldownUntil)
  }
}

export function isAccountEligibleForAutoWarmup(status: SavedAccount['status']): boolean {
  return status !== 'unauthorized' && status !== 'snapshot_corrupt' && status !== 'app_server_failed'
}

export type FiveHourWarmupReason = 'expired' | 'unused'

export interface DueFiveHourWarmup {
  account: SavedAccount
  resetsAt: number | null
  reason: FiveHourWarmupReason
}

function getRawFiveHourWindow(account: SavedAccount): QuotaWindow | null {
  const q = account.lastQuotaSnapshot
  if (!q) return null
  const mode = getQuotaWindowDisplayMode(q)
  if (mode === 'primary-only' || mode === 'dual') return q.primary
  return null
}

export function getFiveHourResetTs(account: SavedAccount): number | null {
  const raw = getRawFiveHourWindow(account)
  if (!raw) return null
  return normalizeTs(raw.resetsAt)
}

export function getFiveHourWarmupReason(
  account: SavedAccount,
  settings: Pick<AutoWarmupSettings, 'lastResetAt' | 'cooldownUntil'>,
  nowSec: number,
  maxStaleSec = AUTO_WARMUP_MAX_STALE_SEC
): { reason: FiveHourWarmupReason; resetsAt: number | null } | null {
  if (!isAccountEligibleForAutoWarmup(account.status)) return null
  const rawFiveHour = getRawFiveHourWindow(account)
  if (!rawFiveHour) return null
  const display = getQuotaDisplayWindows(account.lastQuotaSnapshot, 'zh-CN')
  if (display.sevenDay.provided && display.sevenDay.remaining != null && display.sevenDay.remaining <= 0) {
    return null
  }
  const resetsAt = normalizeTs(rawFiveHour.resetsAt)
  if (resetsAt != null && resetsAt <= nowSec) {
    if (nowSec - resetsAt > maxStaleSec) return null
    if ((settings.lastResetAt[account.id] ?? 0) >= resetsAt) return null
    return { reason: 'expired', resetsAt }
  }
  if (rawFiveHour.usedPercent === 0) {
    if ((settings.cooldownUntil[account.id] ?? 0) > nowSec) return null
    return { reason: 'unused', resetsAt }
  }
  return null
}

export function isFiveHourResetDue(
  account: SavedAccount,
  lastResetAt: Record<string, number>,
  nowSec: number,
  maxStaleSec = AUTO_WARMUP_MAX_STALE_SEC,
  cooldownUntil: Record<string, number> = {}
): number | null {
  const hit = getFiveHourWarmupReason(account, { lastResetAt, cooldownUntil }, nowSec, maxStaleSec)
  if (!hit) return null
  return hit.resetsAt ?? nowSec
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
    due.push({ account, resetsAt: hit.resetsAt, reason: hit.reason })
  }
  return due.sort((a, b) => {
    const ta = a.resetsAt ?? Number.MAX_SAFE_INTEGER
    const tb = b.resetsAt ?? Number.MAX_SAFE_INTEGER
    if (ta !== tb) return ta - tb
    return a.account.email.localeCompare(b.account.email)
  })
}
