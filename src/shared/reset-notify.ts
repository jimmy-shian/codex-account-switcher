import type {
  ResetNoticeEvent,
  ResetNotificationSettings,
  ResetWindowKind,
  SavedAccount
} from './types'
import { localize, type UiLocale } from './i18n'
import {
  formatCountdown,
  getExpiryUrgency,
  getQuotaDisplayWindows,
  planBadgeText,
  type ExpiryUrgency
} from './quota-summary'

export const AVAILABLE_RESET_NOTIFY_THRESHOLDS = [15, 60, 360, 1440] as const
export const DEFAULT_RESET_NOTIFY_THRESHOLDS = [60, 360, 1440]
export const RESET_NOTICE_MERGE_WINDOW_SEC = 15 * 60
export const DEFAULT_RESET_NOTIFY_SETTINGS: ResetNotificationSettings = {
  enabled: true,
  thresholdsMins: [...DEFAULT_RESET_NOTIFY_THRESHOLDS]
}

export type ResetKindFilter = 'all' | '5h' | '7d' | 'reset_credit'

export interface ResetSoonItem {
  key: string
  account: SavedAccount
  isActive: boolean
  kind: ResetWindowKind
  resetsAt: number
  sourceLabel: string
  remainingSec: number
  remainingPercent: number | null
  creditCount: number | null
  fiveHourRemaining: number | null
  sevenDayRemaining: number | null
  hasUsableQuota: boolean
  urgency: ExpiryUrgency
}

function normalizeTs(ts: unknown): number | null {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return null
  if (ts > 1e12) return Math.floor(ts / 1000)
  return Math.floor(ts)
}

function isUnavailableStatus(status: SavedAccount['status']): boolean {
  return (
    status === 'unauthorized' ||
    status === 'snapshot_corrupt' ||
    status === 'app_server_failed' ||
    status === 'no_quota'
  )
}

export function normalizeResetNotifyThresholds(value: unknown): number[] {
  if (!Array.isArray(value)) return [...DEFAULT_RESET_NOTIFY_THRESHOLDS]
  const unique = new Set<number>()
  for (const item of value) {
    if (typeof item !== 'number' || !Number.isFinite(item)) continue
    const mins = Math.round(item)
    if (mins >= 1 && mins <= 10080) unique.add(mins)
  }
  return Array.from(unique).sort((a, b) => a - b)
}

export function normalizeResetNotifySettings(value: unknown): ResetNotificationSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {
      enabled: DEFAULT_RESET_NOTIFY_SETTINGS.enabled,
      thresholdsMins: [...DEFAULT_RESET_NOTIFY_THRESHOLDS]
    }
  }
  const obj = value as { enabled?: unknown; thresholdsMins?: unknown }
  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : DEFAULT_RESET_NOTIFY_SETTINGS.enabled,
    thresholdsMins:
      obj.thresholdsMins === undefined
        ? [...DEFAULT_RESET_NOTIFY_THRESHOLDS]
        : normalizeResetNotifyThresholds(obj.thresholdsMins)
  }
}

export function formatThresholdLabel(mins: number, locale: UiLocale = 'zh-CN'): string {
  if (mins >= 60 && mins % 60 === 0) {
    return `${mins / 60}${localize('小时', locale)}`
  }
  return `${mins}${localize('分', locale)}`
}

export function formatCountdownPrecise(
  ts: number | null | undefined,
  nowSec: number,
  locale: UiLocale = 'zh-CN'
): string {
  const norm = normalizeTs(ts)
  if (norm == null) return localize('无资料', locale)
  const diff = norm - nowSec
  if (diff <= 0) return localize('已到期', locale)
  const pad = (n: number): string => String(n).padStart(2, '0')
  if (diff < 3600) {
    const m = Math.floor(diff / 60)
    const s = diff % 60
    return `${pad(m)}:${pad(s)}`
  }
  if (diff < 86400) {
    const h = Math.floor(diff / 3600)
    const m = Math.floor((diff % 3600) / 60)
    const s = diff % 60
    return `${pad(h)}:${pad(m)}:${pad(s)}`
  }
  const d = Math.floor(diff / 86400)
  const h = Math.floor((diff % 86400) / 3600)
  const m = Math.floor((diff % 3600) / 60)
  return `${d}${localize('天', locale)} ${pad(h)}:${pad(m)}`
}

function collectAccountResetItems(
  account: SavedAccount,
  activeId: string | null,
  locale: UiLocale,
  nowSec: number
): ResetSoonItem[] {
  const q = account.lastQuotaSnapshot
  if (!q) return []
  const display = getQuotaDisplayWindows(q, locale)
  const fiveHourRemaining = display.fiveHour.provided ? display.fiveHour.remaining : null
  const sevenDayRemaining = display.sevenDay.provided ? display.sevenDay.remaining : null
  const unavailable = isUnavailableStatus(account.status)
  const items: ResetSoonItem[] = []
  const pushWindow = (
    kind: ResetWindowKind,
    sourceLabel: string,
    rawTs: number | null | undefined,
    remainingPercent: number | null,
    creditCount: number | null
  ) => {
    const resetsAt = normalizeTs(rawTs)
    if (resetsAt == null || resetsAt <= nowSec) return
    const hasUsableQuota =
      kind === 'reset_credit'
        ? !unavailable && (creditCount ?? 0) > 0
        : !unavailable && (remainingPercent == null || remainingPercent > 0)
    items.push({
      key: `${account.id}:${kind}:${sourceLabel}:${resetsAt}`,
      account,
      isActive: account.id === activeId,
      kind,
      resetsAt,
      sourceLabel,
      remainingSec: resetsAt - nowSec,
      remainingPercent,
      creditCount,
      fiveHourRemaining,
      sevenDayRemaining,
      hasUsableQuota,
      urgency: getExpiryUrgency(resetsAt, nowSec)
    })
  }

  if (display.fiveHour.provided && display.fiveHour.resetsAt != null) {
    pushWindow('5h', display.fiveHour.label, display.fiveHour.resetsAt, fiveHourRemaining, null)
  }
  if (display.sevenDay.provided && display.sevenDay.resetsAt != null) {
    pushWindow('7d', display.sevenDay.label, display.sevenDay.resetsAt, sevenDayRemaining, null)
  }
  for (const extra of display.extras) {
    if (extra.resetsAt != null) {
      pushWindow('extra', extra.label, extra.resetsAt, extra.remaining, null)
    }
  }
  const rc = q.resetCredits
  if (rc && rc.availableCount != null && rc.availableCount > 0 && rc.nearestExpiresAt != null) {
    pushWindow('reset_credit', localize('重置券', locale), rc.nearestExpiresAt, null, rc.availableCount)
  }
  return items
}

function matchesKindFilter(kind: ResetWindowKind, filter: ResetKindFilter): boolean {
  if (filter === 'all') return true
  if (filter === '7d') return kind === '7d' || kind === 'extra'
  return kind === filter
}

export function buildResetSoonItems(
  accounts: SavedAccount[],
  activeId: string | null,
  locale: UiLocale,
  nowSec: number,
  options?: { maxHours?: number | null; onlyWithQuota?: boolean; kindFilter?: ResetKindFilter }
): ResetSoonItem[] {
  const maxSeconds = options?.maxHours != null ? options.maxHours * 3600 : null
  const onlyWithQuota = options?.onlyWithQuota === true
  const kindFilter = options?.kindFilter ?? 'all'
  const items: ResetSoonItem[] = []

  for (const account of accounts) {
    for (const item of collectAccountResetItems(account, activeId, locale, nowSec)) {
      if (!matchesKindFilter(item.kind, kindFilter)) continue
      if (maxSeconds != null && item.remainingSec > maxSeconds) continue
      if (onlyWithQuota && !item.hasUsableQuota) continue
      items.push(item)
    }
  }

  return items.sort((a, b) => {
    if (a.hasUsableQuota !== b.hasUsableQuota) return a.hasUsableQuota ? -1 : 1
    if (a.resetsAt !== b.resetsAt) return a.resetsAt - b.resetsAt
    const ra = a.kind === 'reset_credit' ? (a.creditCount ?? 0) : (a.remainingPercent ?? -1)
    const rb = b.kind === 'reset_credit' ? (b.creditCount ?? 0) : (b.remainingPercent ?? -1)
    if (rb !== ra) return rb - ra
    return a.account.email.localeCompare(b.account.email)
  })
}

export function collectDueResetNotices(
  accounts: SavedAccount[],
  settings: ResetNotificationSettings,
  sentKeys: Set<string>,
  nowSec: number,
  locale: UiLocale
): ResetNoticeEvent[] {
  if (!settings.enabled) return []
  const thresholds = normalizeResetNotifyThresholds(settings.thresholdsMins)
  if (thresholds.length === 0) return []
  const events: ResetNoticeEvent[] = []

  for (const account of accounts) {
    if (isUnavailableStatus(account.status)) continue
    for (const item of collectAccountResetItems(account, null, locale, nowSec)) {
      const matchedThreshold = thresholds.find((mins) => item.remainingSec <= mins * 60)
      if (matchedThreshold == null) continue
      const key = `${item.account.id}:${item.kind}:${item.sourceLabel}:${item.resetsAt}:${matchedThreshold}`
      if (sentKeys.has(key)) continue
      events.push({
        key,
        accountId: item.account.id,
        email: item.account.email,
        kind: item.kind,
        sourceLabel: item.sourceLabel,
        resetsAt: item.resetsAt,
        remaining: item.remainingPercent,
        creditCount: item.creditCount,
        thresholdMins: matchedThreshold
      })
    }
  }

  return events.sort((a, b) => a.resetsAt - b.resetsAt || a.email.localeCompare(b.email))
}

export function collectMergedResetNotices(
  accounts: SavedAccount[],
  settings: ResetNotificationSettings,
  sentKeys: Set<string>,
  nowSec: number,
  locale: UiLocale,
  mergeWindowSec = RESET_NOTICE_MERGE_WINDOW_SEC
): ResetNoticeEvent[] {
  const due = collectDueResetNotices(accounts, settings, sentKeys, nowSec, locale)
  if (due.length === 0) return []
  if (!settings.enabled) return []
  const thresholds = normalizeResetNotifyThresholds(settings.thresholdsMins)
  if (thresholds.length === 0) return []

  const maxTriggerThresholdMins = Math.max(...due.map((event) => event.thresholdMins))
  const maxTriggerResetsAt = Math.max(...due.map((event) => event.resetsAt))
  const horizonSec = maxTriggerResetsAt + mergeWindowSec
  const mergedMap = new Map<string, ResetNoticeEvent>()
  for (const event of due) mergedMap.set(event.key, event)

  for (const account of accounts) {
    if (isUnavailableStatus(account.status)) continue
    for (const item of collectAccountResetItems(account, null, locale, nowSec)) {
      if (item.resetsAt > horizonSec) continue
      const matchedThreshold = thresholds.find((mins) => item.remainingSec <= mins * 60 + mergeWindowSec)
      if (matchedThreshold == null || matchedThreshold > maxTriggerThresholdMins) continue
      const key = `${item.account.id}:${item.kind}:${item.sourceLabel}:${item.resetsAt}:${matchedThreshold}`
      if (sentKeys.has(key) || mergedMap.has(key)) continue
      mergedMap.set(key, {
        key,
        accountId: item.account.id,
        email: item.account.email,
        kind: item.kind,
        sourceLabel: item.sourceLabel,
        resetsAt: item.resetsAt,
        remaining: item.remainingPercent,
        creditCount: item.creditCount,
        thresholdMins: matchedThreshold
      })
    }
  }

  return Array.from(mergedMap.values()).sort((a, b) => a.resetsAt - b.resetsAt || a.email.localeCompare(b.email))
}

export function formatMergedResetNoticeMessage(
  events: ResetNoticeEvent[],
  nowSec: number,
  locale: UiLocale
): { title: string; body: string } {
  if (events.length === 1) {
    return formatResetNoticeMessage(events[0], nowSec, locale)
  }
  const byAccount = new Map<string, ResetNoticeEvent>()
  for (const event of events) {
    const existing = byAccount.get(event.accountId)
    if (!existing || event.resetsAt < existing.resetsAt) {
      byAccount.set(event.accountId, event)
    }
  }
  const picked = Array.from(byAccount.values()).sort(
    (a, b) => a.resetsAt - b.resetsAt || a.email.localeCompare(b.email)
  )
  const accountCount = picked.length
  const title =
    accountCount === 1
      ? localize('额度即将重置', locale)
      : `${accountCount}${localize('个账号额度即将重置', locale)}`
  const lines = picked.slice(0, 3).map((event) => formatResetNoticeMessage(event, nowSec, locale).body)
  if (accountCount > 3) {
    lines.push(`${localize('等', locale)} ${accountCount} ${localize('个', locale)}`)
  }
  return {
    title,
    body: lines.join('\n')
  }
}

export function formatResetNoticeMessage(
  event: ResetNoticeEvent,
  nowSec: number,
  locale: UiLocale
): { title: string; body: string } {
  const parts = [event.email]
  if (event.sourceLabel) parts.push(event.sourceLabel)
  if (event.kind === 'reset_credit' && event.creditCount != null) {
    parts.push(`${event.creditCount}${localize('张', locale)}`)
  } else if (event.remaining != null) {
    parts.push(
      event.remaining > 0 ? `${localize('剩', locale)}${event.remaining}%` : localize('已用完', locale)
    )
  }
  parts.push(formatCountdown(event.resetsAt, nowSec, locale))
  return {
    title: localize('额度即将重置', locale),
    body: parts.join(' · ')
  }
}

export interface TrayResetEntry {
  accountId: string
  email: string
  label: string
  isActive: boolean
}

export function buildTrayResetEntries(
  accounts: SavedAccount[],
  activeId: string | null,
  locale: UiLocale,
  nowSec: number,
  limit = 6
): TrayResetEntry[] {
  const items = buildResetSoonItems(accounts, activeId, locale, nowSec)
  const seen = new Set<string>()
  const picked: ResetSoonItem[] = []
  for (const item of items) {
    if (seen.has(item.account.id)) continue
    seen.add(item.account.id)
    picked.push(item)
    if (picked.length >= Math.max(0, limit)) break
  }

  const emailCounts = new Map<string, number>()
  for (const item of accounts) {
    const key = item.email.toLowerCase()
    emailCounts.set(key, (emailCounts.get(key) ?? 0) + 1)
  }

  return picked.map((item) => {
    const plan = planBadgeText(item.account.lastQuotaSnapshot?.planType ?? item.account.planType)
    const duplicateEmail = (emailCounts.get(item.account.email.toLowerCase()) ?? 0) > 1
    const ws = duplicateEmail && item.account.workspaceName ? ` ${item.account.workspaceName}` : ''
    const quotaText =
      item.kind === 'reset_credit'
        ? `${item.sourceLabel} ${item.creditCount ?? 0}${localize('张', locale)}`
        : item.remainingPercent == null
          ? item.sourceLabel
          : item.remainingPercent > 0
            ? `${item.sourceLabel} ${item.remainingPercent}%`
            : `${item.sourceLabel} ${localize('已用完', locale)}`
    const parts = [
      `${item.account.email} ${plan}${ws}`,
      quotaText,
      formatCountdown(item.resetsAt, nowSec, locale)
    ].filter(Boolean)
    return {
      accountId: item.account.id,
      email: item.account.email,
      label: parts.join(' · '),
      isActive: item.isActive
    }
  })
}
