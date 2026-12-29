import { getNearestResetDetail, getQuotaDisplayWindows, isFreePlanType, planBadgeText } from './quota-summary'
import type { AutoSwitchSettings, SavedAccount } from './types'

export const DEFAULT_AUTO_SWITCH_SETTINGS: AutoSwitchSettings = {
  enabled: false,
  includeFree: false
}

export function normalizeAutoSwitchSettings(value: unknown): AutoSwitchSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ...DEFAULT_AUTO_SWITCH_SETTINGS }
  }
  const obj = value as { enabled?: unknown; includeFree?: unknown }
  return {
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : DEFAULT_AUTO_SWITCH_SETTINGS.enabled,
    includeFree: typeof obj.includeFree === 'boolean' ? obj.includeFree : DEFAULT_AUTO_SWITCH_SETTINGS.includeFree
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

export function pickNearestAvailableAccount(
  accounts: SavedAccount[],
  activeAccountId: string | null,
  includeFree: boolean,
  nowSec = Math.floor(Date.now() / 1000)
): SavedAccount | null {
  const candidates: Array<{
    account: SavedAccount
    resetTs: number | null
    minRemaining: number
    isFree: boolean
  }> = []

  for (const account of accounts) {
    if (activeAccountId && account.id === activeAccountId) continue
    if (!isEligibleForAutoSwitch(account, includeFree)) continue
    const remainings = getWindowRemainings(account)
    if (remainings.length === 0) continue
    const minRemaining = Math.min(...remainings)
    if (minRemaining <= 0) continue
    const detail = getNearestResetDetail(account.lastQuotaSnapshot, 'zh-CN', nowSec)
    const resetTs = detail.ts != null && !detail.isExpired && detail.ts > nowSec ? detail.ts : null
    const isFree = isFreePlanType(getEffectivePlanType(account))
    candidates.push({ account, resetTs, minRemaining, isFree })
  }

  if (candidates.length === 0) return null

  candidates.sort((a, b) => {
    const aTier = a.isFree ? 1 : 0
    const bTier = b.isFree ? 1 : 0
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

  return candidates[0].account
}

export function resolveAutoSwitchTarget(
  accounts: SavedAccount[],
  activeAccountId: string | null,
  includeFree: boolean,
  options?: { forceActiveExhausted?: boolean; nowSec?: number }
): SavedAccount | null {
  const active = activeAccountId ? accounts.find((item) => item.id === activeAccountId) : undefined
  if (!active || !isAutoSwitchSourcePlan(active, includeFree)) return null
  const forceActiveExhausted = Boolean(options?.forceActiveExhausted)
  const nowSec = options?.nowSec ?? Math.floor(Date.now() / 1000)

  if (isFreePlanType(getEffectivePlanType(active))) {
    const paidTarget = pickNearestAvailableAccount(accounts, activeAccountId, false, nowSec)
    if (paidTarget) return paidTarget
    if (!forceActiveExhausted && !isAccountQuotaExhausted(active)) return null
    return pickNearestAvailableAccount(accounts, activeAccountId, includeFree, nowSec)
  }

  if (!forceActiveExhausted && !isAccountQuotaExhausted(active)) return null
  return pickNearestAvailableAccount(accounts, activeAccountId, includeFree, nowSec)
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
