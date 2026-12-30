import { getNearestResetDetail, getQuotaDisplayWindows, isFreePlanType, planBadgeText } from './quota-summary'
import type { AutoSwitchSettings, SavedAccount } from './types'

export const DEFAULT_AUTO_SWITCH_SETTINGS: AutoSwitchSettings = {
  enabled: false,
  includeFree: false,
  preferFree: false,
  priorityAccountId: null
}

function normalizePriorityAccountId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

export function normalizeAutoSwitchSettings(value: unknown): AutoSwitchSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ...DEFAULT_AUTO_SWITCH_SETTINGS }
  }
  const obj = value as {
    enabled?: unknown
    includeFree?: unknown
    preferFree?: unknown
    priorityAccountId?: unknown
  }
  const includeFree =
    typeof obj.includeFree === 'boolean' ? obj.includeFree : DEFAULT_AUTO_SWITCH_SETTINGS.includeFree
  const preferFree =
    includeFree && typeof obj.preferFree === 'boolean' ? obj.preferFree : false
  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : DEFAULT_AUTO_SWITCH_SETTINGS.enabled,
    includeFree,
    preferFree,
    priorityAccountId: normalizePriorityAccountId(obj.priorityAccountId)
  }
}

function getEffectivePlanType(account: SavedAccount): string | null {
  return account.lastQuotaSnapshot?.planType ?? account.planType
}

function isUnavailableStatus(status: SavedAccount['status']): boolean {
  return (
    status === 'unauthorized' ||
    status === 'snapshot_corrupt' ||
    status === 'app_server_failed' ||
    status === 'no_quota'
  )
}

function getWindowRemainings(account: SavedAccount): number[] {
  const display = getQuotaDisplayWindows(account.lastQuotaSnapshot, 'zh-CN')
  return [display.fiveHour, display.sevenDay]
    .filter((w) => w.provided && w.remaining != null)
    .map((w) => w.remaining as number)
}

export function isEligibleForAutoSwitch(account: SavedAccount, includeFree: boolean): boolean {
  if (isUnavailableStatus(account.status)) return false
  if (!includeFree && isFreePlanType(getEffectivePlanType(account))) return false
  return true
}

export interface TotalRemainingQuotaSummary {
  totalAccounts: number
  usableAccounts: number
  fiveHourTotal: number | null
  sevenDayTotal: number | null
  fiveHourCount: number
  sevenDayCount: number
}

export function summarizeTotalRemainingQuota(
  accounts: SavedAccount[],
  includeFree: boolean
): TotalRemainingQuotaSummary {
  let totalAccounts = 0
  let usableAccounts = 0
  let fiveHourTotal = 0
  let sevenDayTotal = 0
  let fiveHourCount = 0
  let sevenDayCount = 0

  for (const account of accounts) {
    if (!isEligibleForAutoSwitch(account, includeFree)) continue
    totalAccounts += 1
    const display = getQuotaDisplayWindows(account.lastQuotaSnapshot, 'zh-CN')
    const remainings: number[] = []
    if (display.fiveHour.provided && display.fiveHour.remaining != null) {
      fiveHourTotal += display.fiveHour.remaining
      fiveHourCount += 1
      remainings.push(display.fiveHour.remaining)
    }
    if (display.sevenDay.provided && display.sevenDay.remaining != null) {
      sevenDayTotal += display.sevenDay.remaining
      sevenDayCount += 1
      remainings.push(display.sevenDay.remaining)
    }
    if (remainings.length > 0 && remainings.every((value) => value > 0)) {
      usableAccounts += 1
    }
  }

  return {
    totalAccounts,
    usableAccounts,
    fiveHourTotal: fiveHourCount > 0 ? Math.round(fiveHourTotal) : null,
    sevenDayTotal: sevenDayCount > 0 ? Math.round(sevenDayTotal) : null,
    fiveHourCount,
    sevenDayCount
  }
}

export function formatTotalRemainingLabel(summary: TotalRemainingQuotaSummary): string {
  const parts: string[] = []
  if (summary.fiveHourTotal != null) parts.push(`5h ${summary.fiveHourTotal}%`)
  if (summary.sevenDayTotal != null) parts.push(`7d ${summary.sevenDayTotal}%`)
  if (parts.length === 0) return '总剩余 无资料'
  return `总剩余 ${parts.join(' · ')} · ${summary.usableAccounts}/${summary.totalAccounts}`
}

export function isAutoSwitchSourcePlan(account: SavedAccount, includeFree: boolean): boolean {
  const plan = planBadgeText(getEffectivePlanType(account))
  if (plan === 'PLUS' || plan === 'TEAM' || plan === 'BUSINESS') return true
  if (includeFree && isFreePlanType(getEffectivePlanType(account))) return true
  return false
}

export function isAccountQuotaExhausted(account: SavedAccount): boolean {
  if (account.status === 'no_quota') return true
  if (isUnavailableStatus(account.status)) return false
  const remainings = getWindowRemainings(account)
  if (remainings.length === 0) return false
  return remainings.some((value) => value <= 0)
}

export function isAccountQuotaAvailable(account: SavedAccount): boolean {
  if (isUnavailableStatus(account.status)) return false
  const remainings = getWindowRemainings(account)
  if (remainings.length === 0) return false
  return Math.min(...remainings) > 0
}

export interface RankAvailableAccountsOptions {
  nowSec?: number
  excludeAccountIds?: ReadonlySet<string>
  priorityAccountId?: string | null
  preferFree?: boolean
  onlyFree?: boolean
}

export function rankAvailableAccounts(
  accounts: SavedAccount[],
  activeAccountId: string | null,
  includeFree: boolean,
  options?: RankAvailableAccountsOptions
): SavedAccount[] {
  const nowSec = options?.nowSec ?? Math.floor(Date.now() / 1000)
  const excludeAccountIds = options?.excludeAccountIds
  const priorityAccountId = normalizePriorityAccountId(options?.priorityAccountId)
  const preferFree = Boolean(includeFree && options?.preferFree)
  const onlyFree = Boolean(options?.onlyFree)
  const candidates: Array<{
    account: SavedAccount
    resetTs: number | null
    minRemaining: number
    isFree: boolean
    isPriority: boolean
  }> = []

  for (const account of accounts) {
    if (activeAccountId && account.id === activeAccountId) continue
    if (excludeAccountIds?.has(account.id)) continue
    const isPriority = priorityAccountId !== null && account.id === priorityAccountId
    const isFree = isFreePlanType(getEffectivePlanType(account))
    if (onlyFree && !isFree) continue
    if (!isPriority && !isEligibleForAutoSwitch(account, includeFree)) continue
    if (isUnavailableStatus(account.status)) continue
    const remainings = getWindowRemainings(account)
    if (remainings.length === 0) continue
    const minRemaining = Math.min(...remainings)
    if (minRemaining <= 0) continue
    const detail = getNearestResetDetail(account.lastQuotaSnapshot, 'zh-CN', nowSec)
    const resetTs = detail.ts != null && !detail.isExpired && detail.ts > nowSec ? detail.ts : null
    candidates.push({ account, resetTs, minRemaining, isFree, isPriority })
  }

  if (candidates.length === 0) return []

  candidates.sort((a, b) => {
    const aPriority = a.isPriority ? 0 : 1
    const bPriority = b.isPriority ? 0 : 1
    if (aPriority !== bPriority) return aPriority - bPriority
    const aTier = preferFree ? (a.isFree ? 0 : 1) : a.isFree ? 1 : 0
    const bTier = preferFree ? (b.isFree ? 0 : 1) : b.isFree ? 1 : 0
    if (aTier !== bTier) return aTier - bTier
    if (a.resetTs != null && b.resetTs != null) {
      if (a.resetTs !== b.resetTs) return a.resetTs - b.resetTs
    } else if (a.resetTs != null) {
      return -1
    } else if (b.resetTs != null) {
      return 1
    }
    if (b.minRemaining !== a.minRemaining) return b.minRemaining - a.minRemaining
    return a.account.email.localeCompare(b.account.email)
  })

  return candidates.map((item) => item.account)
}

export function pickNearestAvailableAccount(
  accounts: SavedAccount[],
  activeAccountId: string | null,
  includeFree: boolean,
  nowSec = Math.floor(Date.now() / 1000)
): SavedAccount | null {
  return rankAvailableAccounts(accounts, activeAccountId, includeFree, { nowSec })[0] ?? null
}

export function resolveAutoSwitchTarget(
  accounts: SavedAccount[],
  activeAccountId: string | null,
  includeFree: boolean,
  options?: {
    forceActiveExhausted?: boolean
    nowSec?: number
    excludeAccountIds?: ReadonlySet<string>
    priorityAccountId?: string | null
    preferFree?: boolean
  }
): SavedAccount | null {
  const active = activeAccountId ? accounts.find((item) => item.id === activeAccountId) : undefined
  const priorityAccountId = normalizePriorityAccountId(options?.priorityAccountId)
  const excludeAccountIds = options?.excludeAccountIds
  const forceActiveExhausted = Boolean(options?.forceActiveExhausted)
  const nowSec = options?.nowSec ?? Math.floor(Date.now() / 1000)
  const preferFree = Boolean(includeFree && options?.preferFree)

  if (priorityAccountId && priorityAccountId !== activeAccountId && !excludeAccountIds?.has(priorityAccountId)) {
    const priorityAccount = accounts.find((item) => item.id === priorityAccountId)
    if (priorityAccount && isAccountQuotaAvailable(priorityAccount)) {
      return priorityAccount
    }
  }

  const activeIsPriority = priorityAccountId !== null && active?.id === priorityAccountId
  if (!active || (!activeIsPriority && !isAutoSwitchSourcePlan(active, includeFree))) return null

  const rankOpts = { nowSec, excludeAccountIds, priorityAccountId, preferFree }
  const activeIsFree = isFreePlanType(getEffectivePlanType(active))

  if (!activeIsPriority) {
    if (!preferFree && activeIsFree) {
      const paidTarget = rankAvailableAccounts(accounts, activeAccountId, false, rankOpts)[0] ?? null
      if (paidTarget) return paidTarget
    }
    if (preferFree && !activeIsFree) {
      const freeTarget =
        rankAvailableAccounts(accounts, activeAccountId, true, { ...rankOpts, onlyFree: true })[0] ?? null
      if (freeTarget) return freeTarget
    }
  }

  if (!forceActiveExhausted && !isAccountQuotaExhausted(active)) return null
  return rankAvailableAccounts(accounts, activeAccountId, includeFree, rankOpts)[0] ?? null
}

export function collectDuePaidResetAccounts(
  accounts: SavedAccount[],
  nowSec = Math.floor(Date.now() / 1000)
): SavedAccount[] {
  const due: SavedAccount[] = []
  for (const account of accounts) {
    if (isFreePlanType(getEffectivePlanType(account))) continue
    if (account.status === 'unauthorized' || account.status === 'snapshot_corrupt') continue
    const display = getQuotaDisplayWindows(account.lastQuotaSnapshot, 'zh-CN')
    if (display.sevenDay.provided && display.sevenDay.remaining != null && display.sevenDay.remaining <= 0) {
      continue
    }
    if (
      display.fiveHour.provided &&
      display.fiveHour.remaining != null &&
      display.fiveHour.remaining <= 0 &&
      display.fiveHour.resetsAt != null &&
      display.fiveHour.resetsAt <= nowSec
    ) {
      due.push(account)
    }
  }
  return due
}

export function collectDueResetAccounts(
  accounts: SavedAccount[],
  includeFree: boolean,
  nowSec = Math.floor(Date.now() / 1000),
  priorityAccountId: string | null = null
): SavedAccount[] {
  const normalizedPriorityId = normalizePriorityAccountId(priorityAccountId)
  const due: SavedAccount[] = []
  for (const account of accounts) {
    const isPriority = normalizedPriorityId !== null && account.id === normalizedPriorityId
    if (!isPriority && !includeFree && isFreePlanType(getEffectivePlanType(account))) continue
    if (account.status === 'unauthorized' || account.status === 'snapshot_corrupt') continue
    const display = getQuotaDisplayWindows(account.lastQuotaSnapshot, 'zh-CN')
    const sevenDayBlocked =
      display.sevenDay.provided &&
      display.sevenDay.remaining != null &&
      display.sevenDay.remaining <= 0 &&
      (display.sevenDay.resetsAt == null || display.sevenDay.resetsAt > nowSec)
    const fiveHourDue =
      !sevenDayBlocked &&
      display.fiveHour.provided &&
      display.fiveHour.resetsAt != null &&
      display.fiveHour.resetsAt <= nowSec &&
      (display.fiveHour.remaining == null || display.fiveHour.remaining < 100 || account.status === 'no_quota')
    const sevenDayDue =
      display.sevenDay.provided &&
      display.sevenDay.resetsAt != null &&
      display.sevenDay.resetsAt <= nowSec &&
      (display.sevenDay.remaining == null || display.sevenDay.remaining < 100 || account.status === 'no_quota')
    if (fiveHourDue || sevenDayDue) {
      due.push(account)
    }
  }
  if (normalizedPriorityId) {
    due.sort((a, b) => {
      const ap = a.id === normalizedPriorityId ? 0 : 1
      const bp = b.id === normalizedPriorityId ? 0 : 1
      return ap - bp
    })
  }
  return due
}

export function findNextDueResetSec(
  accounts: SavedAccount[],
  includeFree: boolean,
  nowSec = Math.floor(Date.now() / 1000),
  priorityAccountId: string | null = null
): number | null {
  const normalizedPriorityId = normalizePriorityAccountId(priorityAccountId)
  let earliest: number | null = null

  for (const account of accounts) {
    const isPriority = normalizedPriorityId !== null && account.id === normalizedPriorityId
    if (!isPriority && !includeFree && isFreePlanType(getEffectivePlanType(account))) continue
    if (account.status === 'unauthorized' || account.status === 'snapshot_corrupt') continue
    const display = getQuotaDisplayWindows(account.lastQuotaSnapshot, 'zh-CN')
    const sevenDayBlocked =
      display.sevenDay.provided &&
      display.sevenDay.remaining != null &&
      display.sevenDay.remaining <= 0 &&
      (display.sevenDay.resetsAt == null || display.sevenDay.resetsAt > nowSec)

    const pushIfFuture = (ts: number | null | undefined, needsRefresh: boolean) => {
      if (!needsRefresh || ts == null || !Number.isFinite(ts)) return
      const sec = ts > 1e12 ? Math.floor(ts / 1000) : Math.floor(ts)
      if (sec <= nowSec) return
      if (earliest == null || sec < earliest) earliest = sec
    }

    if (display.fiveHour.provided && !sevenDayBlocked) {
      const needsRefresh =
        display.fiveHour.remaining == null || display.fiveHour.remaining <= 0 || account.status === 'no_quota'
      pushIfFuture(display.fiveHour.resetsAt, needsRefresh)
    }
    if (display.sevenDay.provided) {
      const needsRefresh =
        display.sevenDay.remaining == null || display.sevenDay.remaining <= 0 || account.status === 'no_quota'
      pushIfFuture(display.sevenDay.resetsAt, needsRefresh)
    }
  }

  return earliest
}
