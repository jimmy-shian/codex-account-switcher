import { getQuotaDisplayWindows } from './quota-summary'
import type { AutoWarmupSettings, SavedAccount } from './types'

export const DEFAULT_AUTO_WARMUP_SETTINGS: AutoWarmupSettings = {
  enabled: true,
  lastResetAt: {}
}

export const AUTO_WARMUP_MAX_STALE_SEC = 6 * 3600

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
      lastResetAt: {}
    }
  }
  const obj = value as { enabled?: unknown; lastResetAt?: unknown }
  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : DEFAULT_AUTO_WARMUP_SETTINGS.enabled,
    lastResetAt: normalizeAutoWarmupLastResetAt(obj.lastResetAt)
  }
}

export function isAccountEligibleForAutoWarmup(status: SavedAccount['status']): boolean {
  return status !== 'unauthorized' && status !== 'snapshot_corrupt' && status !== 'app_server_failed'
}

export interface DueFiveHourWarmup {
  account: SavedAccount
  resetsAt: number
}

export function getFiveHourResetTs(account: SavedAccount): number | null {
  const display = getQuotaDisplayWindows(account.lastQuotaSnapshot, 'zh-CN')
  if (!display.fiveHour.provided) return null
  return normalizeTs(display.fiveHour.resetsAt)
}

export function isFiveHourResetDue(
  account: SavedAccount,
  lastResetAt: Record<string, number>,
  nowSec: number,
  maxStaleSec = AUTO_WARMUP_MAX_STALE_SEC
): number | null {
  if (!isAccountEligibleForAutoWarmup(account.status)) return null
  const resetsAt = getFiveHourResetTs(account)
  if (resetsAt == null) return null
  if (resetsAt > nowSec) return null
  if (nowSec - resetsAt > maxStaleSec) return null
  if ((lastResetAt[account.id] ?? 0) >= resetsAt) return null
  return resetsAt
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
    const resetsAt = isFiveHourResetDue(account, settings.lastResetAt, nowSec, maxStaleSec)
    if (resetsAt == null) continue
    due.push({ account, resetsAt })
  }
  return due.sort((a, b) => a.resetsAt - b.resetsAt || a.account.email.localeCompare(b.account.email))
}
