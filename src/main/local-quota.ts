import type { QuotaBucketRow, QuotaSnapshot, QuotaWindow, SavedAccount } from '@shared/types'
import { getQuotaDisplayWindows } from '@shared/quota-summary'
import type { SessionQuotaSignal, SessionRateLimitWindow } from './session-watcher'

export const SAME_CYCLE_TOLERANCE_SEC = 1800
export const HARD_EXHAUSTION_SERVER_LAG_MS = 90_000

function normalizeId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim().toLowerCase()
  return trimmed.length > 0 ? trimmed : null
}

function normalizeResetSec(ts: number | null | undefined): number | null {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return null
  return ts > 1e12 ? Math.floor(ts / 1000) : Math.floor(ts)
}

function toQuotaWindow(win: SessionRateLimitWindow | null): QuotaWindow | null {
  if (!win) return null
  if (win.usedPercent == null && win.resetsAt == null && win.windowDurationMins == null) return null
  return {
    usedPercent: win.usedPercent,
    resetsAt: normalizeResetSec(win.resetsAt),
    windowDurationMins: win.windowDurationMins
  }
}

function mergeWindowMonotonic(existing: QuotaWindow | null, incoming: QuotaWindow | null): QuotaWindow | null {
  if (!incoming) return existing ? { ...existing } : null
  if (!existing) return { ...incoming }

  const existingReset = normalizeResetSec(existing.resetsAt)
  const incomingReset = normalizeResetSec(incoming.resetsAt)

  if (existingReset != null && incomingReset != null) {
    if (incomingReset > existingReset + SAME_CYCLE_TOLERANCE_SEC) {
      return {
        usedPercent: incoming.usedPercent,
        resetsAt: incomingReset,
        windowDurationMins: incoming.windowDurationMins ?? existing.windowDurationMins ?? null
      }
    }
    if (incomingReset < existingReset - SAME_CYCLE_TOLERANCE_SEC) {
      return { ...existing, resetsAt: existingReset }
    }
    const usedPercent =
      existing.usedPercent != null && incoming.usedPercent != null
        ? Math.max(existing.usedPercent, incoming.usedPercent)
        : (incoming.usedPercent ?? existing.usedPercent)
    return {
      usedPercent,
      resetsAt: Math.max(existingReset, incomingReset),
      windowDurationMins: incoming.windowDurationMins ?? existing.windowDurationMins ?? null
    }
  }

  const usedPercent =
    existing.usedPercent != null && incoming.usedPercent != null
      ? Math.max(existing.usedPercent, incoming.usedPercent)
      : (incoming.usedPercent ?? existing.usedPercent)
  return {
    usedPercent,
    resetsAt: incomingReset ?? existingReset,
    windowDurationMins: incoming.windowDurationMins ?? existing.windowDurationMins ?? null
  }
}

function windowEquals(a: QuotaWindow | null, b: QuotaWindow | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.usedPercent === b.usedPercent &&
    normalizeResetSec(a.resetsAt) === normalizeResetSec(b.resetsAt) &&
    (a.windowDurationMins ?? null) === (b.windowDurationMins ?? null)
  )
}

function syncHeadBucket(
  existingBuckets: QuotaBucketRow[] | undefined,
  limitId: string,
  limitName: string | null,
  primary: QuotaWindow | null,
  secondary: QuotaWindow | null
): QuotaBucketRow[] | undefined {
  if (!existingBuckets || existingBuckets.length === 0) return existingBuckets
  let updated = false
  const next = existingBuckets.map((bucket) => {
    if (bucket.limitId !== limitId) return bucket
    updated = true
    return { ...bucket, primary, secondary }
  })
  if (updated) return next
  return [
    {
      limitId,
      limitName,
      displayLabel: limitName || limitId,
      primary,
      secondary
    },
    ...next
  ]
}

export function matchAccountForSessionSignal(
  accounts: SavedAccount[],
  activeAccountId: string | null,
  signal: SessionQuotaSignal,
  lastSwitchAtMs: number
): SavedAccount | null {
  const signalWs = normalizeId(signal.accountWorkspaceId)
  if (signalWs) {
    return accounts.find((account) => normalizeId(account.workspaceId) === signalWs) ?? null
  }

  if (lastSwitchAtMs > 0) {
    if (signal.sessionStartedAtMs != null && signal.sessionStartedAtMs < lastSwitchAtMs - 1000) {
      return null
    }
    if (signal.sessionStartedAtMs == null && signal.tsMs <= lastSwitchAtMs + 1000) {
      return null
    }
  }
  return activeAccountId ? (accounts.find((account) => account.id === activeAccountId) ?? null) : null
}

export function mergeLocalRateLimitSnapshot(
  existing: QuotaSnapshot | null,
  signal: Extract<SessionQuotaSignal, { kind: 'quota_update' | 'quota_exhausted' }>,
  fallbackPlanType: string | null,
  nowIso: string
): { snapshot: QuotaSnapshot; changed: boolean } | null {
  const incomingPrimary = toQuotaWindow(signal.primary)
  const incomingSecondary = toQuotaWindow(signal.secondary)
  if (!incomingPrimary && !incomingSecondary) return null
  if (signal.limitId && signal.limitId !== 'codex' && existing && existing.limitId === 'codex') {
    return null
  }

  const primary = mergeWindowMonotonic(existing?.primary ?? null, incomingPrimary)
  const secondary = mergeWindowMonotonic(existing?.secondary ?? null, incomingSecondary)
  const limitId = existing?.limitId ?? signal.limitId ?? 'codex'
  const limitName = existing?.limitName ?? null
  const planType = signal.planType ?? existing?.planType ?? fallbackPlanType
  const changed =
    !existing ||
    !windowEquals(existing.primary, primary) ||
    !windowEquals(existing.secondary, secondary) ||
    existing.planType !== planType

  const snapshot: QuotaSnapshot = {
    limitId,
    limitName,
    primary,
    secondary,
    credits: existing?.credits ?? null,
    planType,
    refreshedAt: changed ? nowIso : existing.refreshedAt,
    ...(existing?.buckets
      ? { buckets: syncHeadBucket(existing.buckets, limitId, limitName, primary, secondary) }
      : {}),
    ...(existing?.resetCredits !== undefined ? { resetCredits: existing.resetCredits } : {})
  }
  return { snapshot, changed }
}

function forceSnapshotWindowExhausted(snapshot: QuotaSnapshot, nowIso: string): { snapshot: QuotaSnapshot; changed: boolean } {
  const primary = snapshot.primary ? { ...snapshot.primary } : null
  const secondary = snapshot.secondary ? { ...snapshot.secondary } : null
  const primaryUsed = primary?.usedPercent ?? null
  const secondaryUsed = secondary?.usedPercent ?? null
  if ((primaryUsed != null && primaryUsed >= 100) || (secondaryUsed != null && secondaryUsed >= 100)) {
    return { snapshot, changed: false }
  }

  if (secondary && (secondaryUsed ?? 0) >= 90 && (primaryUsed ?? 0) < 90) {
    secondary.usedPercent = 100
  } else if (primary) {
    primary.usedPercent = 100
  } else if (secondary) {
    secondary.usedPercent = 100
  } else {
    return { snapshot, changed: false }
  }

  const next: QuotaSnapshot = {
    ...snapshot,
    primary,
    secondary,
    refreshedAt: nowIso,
    ...(snapshot.buckets
      ? { buckets: syncHeadBucket(snapshot.buckets, snapshot.limitId, snapshot.limitName, primary, secondary) }
      : {})
  }
  return { snapshot: next, changed: true }
}

export function markSnapshotLocallyExhausted(
  account: SavedAccount,
  signal: SessionQuotaSignal,
  nowIso: string
): {
  status: SavedAccount['status']
  planType?: string | null
  lastQuotaSnapshot: QuotaSnapshot | null
  lastRefreshedAt: string
  changed: boolean
} {
  let baseSnapshot = account.lastQuotaSnapshot
  let mergedChanged = false
  if (signal.kind === 'quota_exhausted') {
    const merged = mergeLocalRateLimitSnapshot(baseSnapshot, signal, account.planType, nowIso)
    if (merged) {
      baseSnapshot = merged.snapshot
      mergedChanged = merged.changed
    }
  }

  if (!baseSnapshot) {
    return {
      status: 'no_quota',
      lastQuotaSnapshot: null,
      lastRefreshedAt: nowIso,
      changed: account.status !== 'no_quota'
    }
  }

  const forced = forceSnapshotWindowExhausted(baseSnapshot, nowIso)
  const changed = mergedChanged || forced.changed || account.status !== 'ok'
  return {
    status: 'ok',
    planType: forced.snapshot.planType ?? account.planType,
    lastQuotaSnapshot: forced.snapshot,
    lastRefreshedAt: changed ? nowIso : (account.lastRefreshedAt ?? nowIso),
    changed
  }
}

interface HardExhaustedEntry {
  primaryResetsAt: number | null
  secondaryResetsAt: number | null
  exhaustedWindow: 'primary' | 'secondary' | 'any'
  markedAtMs: number
}

function detectExhaustedWindow(snapshot: QuotaSnapshot | null): 'primary' | 'secondary' | 'any' {
  if (!snapshot) return 'any'
  const pUsed = snapshot.primary?.usedPercent ?? null
  const sUsed = snapshot.secondary?.usedPercent ?? null
  if (sUsed != null && sUsed >= 100 && (pUsed == null || pUsed < 100)) return 'secondary'
  if (pUsed != null && pUsed >= 100) return 'primary'
  return 'any'
}

export class LocalExhaustionGuard {
  private readonly entries = new Map<string, HardExhaustedEntry>()

  markExhausted(accountId: string, snapshot: QuotaSnapshot | null, nowMs = Date.now()): void {
    this.entries.set(accountId, {
      primaryResetsAt: normalizeResetSec(snapshot?.primary?.resetsAt),
      secondaryResetsAt: normalizeResetSec(snapshot?.secondary?.resetsAt),
      exhaustedWindow: detectExhaustedWindow(snapshot),
      markedAtMs: nowMs
    })
  }

  clear(accountId: string): void {
    this.entries.delete(accountId)
  }

  hasRecoveredCycle(accountId: string, snapshot: QuotaSnapshot | null, nowMs = Date.now()): boolean {
    const entry = this.entries.get(accountId)
    if (!entry) return true
    if (!snapshot) return false

    const nowSec = Math.floor(nowMs / 1000)
    const pReset = normalizeResetSec(snapshot.primary?.resetsAt)
    const sReset = normalizeResetSec(snapshot.secondary?.resetsAt)
    const pUsed = snapshot.primary?.usedPercent ?? null
    const sUsed = snapshot.secondary?.usedPercent ?? null

    if (entry.exhaustedWindow === 'primary') {
      if (entry.primaryResetsAt != null && pReset != null && pReset > entry.primaryResetsAt + SAME_CYCLE_TOLERANCE_SEC) {
        return true
      }
      if (entry.primaryResetsAt != null && entry.primaryResetsAt <= nowSec && pUsed != null && pUsed < 50) {
        return true
      }
      if (entry.primaryResetsAt == null && nowMs - entry.markedAtMs > HARD_EXHAUSTION_SERVER_LAG_MS && pUsed != null && pUsed < 50) {
        return true
      }
      return false
    }

    if (entry.exhaustedWindow === 'secondary') {
      if (entry.secondaryResetsAt != null && sReset != null && sReset > entry.secondaryResetsAt + SAME_CYCLE_TOLERANCE_SEC) {
        return true
      }
      if (entry.secondaryResetsAt != null && entry.secondaryResetsAt <= nowSec && sUsed != null && sUsed < 50) {
        return true
      }
      if (entry.secondaryResetsAt == null && nowMs - entry.markedAtMs > HARD_EXHAUSTION_SERVER_LAG_MS && sUsed != null && sUsed < 50) {
        return true
      }
      return false
    }

    if (entry.primaryResetsAt != null && pReset != null && pReset > entry.primaryResetsAt + SAME_CYCLE_TOLERANCE_SEC) {
      return true
    }
    if (entry.secondaryResetsAt != null && sReset != null && sReset > entry.secondaryResetsAt + SAME_CYCLE_TOLERANCE_SEC) {
      return true
    }
    if (
      entry.primaryResetsAt == null &&
      entry.secondaryResetsAt == null &&
      nowMs - entry.markedAtMs > HARD_EXHAUSTION_SERVER_LAG_MS
    ) {
      const display = getQuotaDisplayWindows(snapshot, 'zh-CN')
      const remainings = [display.fiveHour, display.sevenDay]
        .filter((w) => w.provided && w.remaining != null)
        .map((w) => w.remaining as number)
      if (remainings.length > 0 && remainings.every((r) => r > 0)) return true
    }
    return false
  }

  isExhausted(account: SavedAccount, nowMs = Date.now()): boolean {
    const entry = this.entries.get(account.id)
    if (!entry) return false
    if (this.hasRecoveredCycle(account.id, account.lastQuotaSnapshot, nowMs)) {
      this.entries.delete(account.id)
      return false
    }
    return true
  }

  reconcileSnapshot(accountId: string, snapshot: QuotaSnapshot | null, nowMs = Date.now()): QuotaSnapshot | null {
    const entry = this.entries.get(accountId)
    if (!entry || !snapshot) return snapshot
    if (this.hasRecoveredCycle(accountId, snapshot, nowMs)) {
      this.entries.delete(accountId)
      return snapshot
    }
    const nowIso = new Date(nowMs).toISOString()
    if (entry.exhaustedWindow === 'secondary' && snapshot.secondary) {
      if ((snapshot.secondary.usedPercent ?? 0) >= 100) return snapshot
      const secondary = { ...snapshot.secondary, usedPercent: 100 }
      return {
        ...snapshot,
        secondary,
        refreshedAt: nowIso,
        ...(snapshot.buckets
          ? { buckets: syncHeadBucket(snapshot.buckets, snapshot.limitId, snapshot.limitName, snapshot.primary, secondary) }
          : {})
      }
    }
    return forceSnapshotWindowExhausted(snapshot, nowIso).snapshot
  }
}
