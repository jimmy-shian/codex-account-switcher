import { describe, expect, it } from 'vitest'
import type { SavedAccount } from './types'
import {
  collectDuePaidResetAccounts,
  formatTotalRemainingLabel,
  isAccountQuotaExhausted,
  isAutoSwitchSourcePlan,
  normalizeAutoSwitchSettings,
  pickNearestAvailableAccount,
  resolveAutoSwitchTarget,
  summarizeTotalRemainingQuota
} from './auto-switch'

function makeAccount(
  id: string,
  planType: string,
  overrides: Partial<SavedAccount> = {}
): SavedAccount {
  return {
    id,
    email: `${id}@test.com`,
    planType,
    nickname: '',
    fingerprint: `fp-${id}`,
    encryptedAuthBlobRef: `blob-${id}.enc`,
    lastQuotaSnapshot: null,
    status: 'ok',
    addedAt: '2026-01-01T00:00:00.000Z',
    lastRefreshedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  }
}

describe('auto-switch', () => {
  const now = 1_700_000_000

  it('normalizes invalid settings with safe defaults', () => {
    expect(normalizeAutoSwitchSettings(null)).toEqual({ enabled: false, includeFree: false })
    expect(normalizeAutoSwitchSettings({ enabled: true, includeFree: 'yes' })).toEqual({
      enabled: true,
      includeFree: false
    })
    expect(normalizeAutoSwitchSettings({ enabled: true, includeFree: true })).toEqual({
      enabled: true,
      includeFree: true
    })
  })

  it('matches PLUS, TEAM, BUSINESS as source plans and excludes FREE by default', () => {
    const plus = makeAccount('p', 'plus')
    const team = makeAccount('t', 'team')
    const business = makeAccount('b', 'business')
    const free = makeAccount('f', 'free')
    expect(isAutoSwitchSourcePlan(plus, false)).toBe(true)
    expect(isAutoSwitchSourcePlan(team, false)).toBe(true)
    expect(isAutoSwitchSourcePlan(business, false)).toBe(true)
    expect(isAutoSwitchSourcePlan(free, false)).toBe(false)
    expect(isAutoSwitchSourcePlan(free, true)).toBe(true)
  })

  it('detects exhaustion when any provided main window reaches 0 or status is no_quota', () => {
    const exhausted5h = makeAccount('e5', 'plus', {
      lastQuotaSnapshot: {
        limitId: 'codex',
        limitName: null,
        primary: { usedPercent: 100, resetsAt: now + 3600, windowDurationMins: 300 },
        secondary: { usedPercent: 40, resetsAt: now + 86400, windowDurationMins: 10080 },
        credits: null,
        planType: 'plus',
        refreshedAt: ''
      }
    })
    const exhausted7d = makeAccount('e7', 'team', {
      lastQuotaSnapshot: {
        limitId: 'codex',
        limitName: null,
        primary: { usedPercent: 10, resetsAt: now + 3600, windowDurationMins: 300 },
        secondary: { usedPercent: 100, resetsAt: now + 86400, windowDurationMins: 10080 },
        credits: null,
        planType: 'team',
        refreshedAt: ''
      }
    })
    const noQuota = makeAccount('nq', 'plus', { status: 'no_quota' })
    const unknown = makeAccount('uk', 'plus')
    const unauthorized = makeAccount('ua', 'plus', { status: 'unauthorized' })
    const healthy = makeAccount('ok', 'plus', {
      lastQuotaSnapshot: {
        limitId: 'codex',
        limitName: null,
        primary: { usedPercent: 50, resetsAt: now + 3600, windowDurationMins: 300 },
        secondary: { usedPercent: 20, resetsAt: now + 86400, windowDurationMins: 10080 },
        credits: null,
        planType: 'plus',
        refreshedAt: ''
      }
    })

    expect(isAccountQuotaExhausted(exhausted5h)).toBe(true)
    expect(isAccountQuotaExhausted(exhausted7d)).toBe(true)
    expect(isAccountQuotaExhausted(noQuota)).toBe(true)
    expect(isAccountQuotaExhausted(unknown)).toBe(false)
    expect(isAccountQuotaExhausted(unauthorized)).toBe(false)
    expect(isAccountQuotaExhausted(healthy)).toBe(false)
  })

  it('picks nearest resetting available account and excludes FREE unless enabled', () => {
    const accounts = [
      makeAccount('current', 'plus', {
        lastQuotaSnapshot: {
          limitId: 'codex',
          limitName: null,
          primary: { usedPercent: 100, resetsAt: now + 600, windowDurationMins: 300 },
          secondary: { usedPercent: 10, resetsAt: now + 1000, windowDurationMins: 10080 },
          credits: null,
          planType: 'plus',
          refreshedAt: ''
        }
      }),
      makeAccount('free-soon', 'free', {
        lastQuotaSnapshot: {
          limitId: 'codex',
          limitName: null,
          primary: { usedPercent: 10, resetsAt: now + 1200, windowDurationMins: 43200 },
          secondary: null,
          credits: null,
          planType: 'free',
          refreshedAt: ''
        }
      }),
      makeAccount('team-near', 'team', {
        lastQuotaSnapshot: {
          limitId: 'codex',
          limitName: null,
          primary: { usedPercent: 20, resetsAt: now + 3600, windowDurationMins: 300 },
          secondary: { usedPercent: 60, resetsAt: now + 7200, windowDurationMins: 10080 },
          credits: null,
          planType: 'team',
          refreshedAt: ''
        }
      }),
      makeAccount('plus-later', 'plus', {
        lastQuotaSnapshot: {
          limitId: 'codex',
          limitName: null,
          primary: { usedPercent: 0, resetsAt: now + 3600, windowDurationMins: 300 },
          secondary: { usedPercent: 0, resetsAt: now + 86400, windowDurationMins: 10080 },
          credits: null,
          planType: 'plus',
          refreshedAt: ''
        }
      }),
      makeAccount('bad', 'plus', {
        status: 'unauthorized',
        lastQuotaSnapshot: {
          limitId: 'codex',
          limitName: null,
          primary: { usedPercent: 0, resetsAt: now + 300, windowDurationMins: 300 },
          secondary: null,
          credits: null,
          planType: 'plus',
          refreshedAt: ''
        }
      })
    ]

    expect(pickNearestAvailableAccount(accounts, 'current', false, now)?.id).toBe('team-near')
    expect(pickNearestAvailableAccount(accounts, 'current', true, now)?.id).toBe('team-near')
  })

  it('always prefers paid accounts over FREE backups, and picks soonest-expiring FREE when all paid are exhausted', () => {
    const free3d = makeAccount('free-3d', 'free', {
      lastQuotaSnapshot: {
        limitId: 'codex',
        limitName: null,
        primary: { usedPercent: 10, resetsAt: now + 3 * 86400, windowDurationMins: 43200 },
        secondary: null,
        credits: null,
        planType: 'free',
        refreshedAt: ''
      }
    })
    const free24h = makeAccount('free-24h', 'free', {
      lastQuotaSnapshot: {
        limitId: 'codex',
        limitName: null,
        primary: { usedPercent: 10, resetsAt: now + 24 * 3600, windowDurationMins: 43200 },
        secondary: null,
        credits: null,
        planType: 'free',
        refreshedAt: ''
      }
    })
    const team6d = makeAccount('team-6d', 'team', {
      lastQuotaSnapshot: {
        limitId: 'codex',
        limitName: null,
        primary: { usedPercent: 10, resetsAt: now + 3600, windowDurationMins: 300 },
        secondary: { usedPercent: 20, resetsAt: now + 6 * 86400, windowDurationMins: 10080 },
        credits: null,
        planType: 'team',
        refreshedAt: ''
      }
    })
    expect(pickNearestAvailableAccount([free3d, free24h, team6d], null, true, now)?.id).toBe('team-6d')
    expect(pickNearestAvailableAccount([free3d, free24h], null, true, now)?.id).toBe('free-24h')

    const urgentTeam = makeAccount('team-12h', 'team', {
      lastQuotaSnapshot: {
        limitId: 'codex',
        limitName: null,
        primary: { usedPercent: 10, resetsAt: now + 3600, windowDurationMins: 300 },
        secondary: { usedPercent: 20, resetsAt: now + 12 * 3600, windowDurationMins: 10080 },
        credits: null,
        planType: 'team',
        refreshedAt: ''
      }
    })
    expect(pickNearestAvailableAccount([free3d, free24h, team6d, urgentTeam], null, true, now)?.id).toBe('team-12h')
  })

  it('jumps back from FREE to paid as soon as paid 5h resets and collects due paid resets', () => {
    const activeFree = makeAccount('free-active', 'free', {
      lastQuotaSnapshot: {
        limitId: 'codex',
        limitName: null,
        primary: { usedPercent: 20, resetsAt: now + 10 * 86400, windowDurationMins: 43200 },
        secondary: null,
        credits: null,
        planType: 'free',
        refreshedAt: ''
      }
    })
    const backupFree = makeAccount('free-backup', 'free', {
      lastQuotaSnapshot: {
        limitId: 'codex',
        limitName: null,
        primary: { usedPercent: 10, resetsAt: now + 2 * 86400, windowDurationMins: 43200 },
        secondary: null,
        credits: null,
        planType: 'free',
        refreshedAt: ''
      }
    })
    const exhaustedPaidDue = makeAccount('plus-due', 'plus', {
      lastQuotaSnapshot: {
        limitId: 'codex',
        limitName: null,
        primary: { usedPercent: 100, resetsAt: now - 10, windowDurationMins: 300 },
        secondary: { usedPercent: 20, resetsAt: now + 5 * 86400, windowDurationMins: 10080 },
        credits: null,
        planType: 'plus',
        refreshedAt: ''
      }
    })
    const exhaustedPaidWeekly = makeAccount('team-no-7d', 'team', {
      lastQuotaSnapshot: {
        limitId: 'codex',
        limitName: null,
        primary: { usedPercent: 100, resetsAt: now - 10, windowDurationMins: 300 },
        secondary: { usedPercent: 100, resetsAt: now + 5 * 86400, windowDurationMins: 10080 },
        credits: null,
        planType: 'team',
        refreshedAt: ''
      }
    })
    const resetPaid = makeAccount('plus-ready', 'plus', {
      lastQuotaSnapshot: {
        limitId: 'codex',
        limitName: null,
        primary: { usedPercent: 0, resetsAt: now + 18000, windowDurationMins: 300 },
        secondary: { usedPercent: 20, resetsAt: now + 5 * 86400, windowDurationMins: 10080 },
        credits: null,
        planType: 'plus',
        refreshedAt: ''
      }
    })

    expect(
      collectDuePaidResetAccounts([activeFree, exhaustedPaidDue, exhaustedPaidWeekly, resetPaid], now).map((a) => a.id)
    ).toEqual(['plus-due'])
    expect(resolveAutoSwitchTarget([activeFree, backupFree, exhaustedPaidDue], 'free-active', true, { nowSec: now })).toBeNull()
    expect(resolveAutoSwitchTarget([activeFree, backupFree, resetPaid], 'free-active', true, { nowSec: now })?.id).toBe('plus-ready')
    expect(
      resolveAutoSwitchTarget([activeFree, backupFree, exhaustedPaidDue], 'free-active', true, {
        nowSec: now,
        forceActiveExhausted: true
      })?.id
    ).toBe('free-backup')
  })

  it('ignores accounts without remaining quota data or with exhausted windows', () => {
    const accounts = [
      makeAccount('empty-snap', 'plus'),
      makeAccount('zero-5h', 'team', {
        lastQuotaSnapshot: {
          limitId: 'codex',
          limitName: null,
          primary: { usedPercent: 100, resetsAt: now + 300, windowDurationMins: 300 },
          secondary: { usedPercent: 10, resetsAt: now + 600, windowDurationMins: 10080 },
          credits: null,
          planType: 'team',
          refreshedAt: ''
        }
      }),
      makeAccount('free-only', 'free', {
        lastQuotaSnapshot: {
          limitId: 'codex',
          limitName: null,
          primary: { usedPercent: 20, resetsAt: now + 1800, windowDurationMins: 43200 },
          secondary: null,
          credits: null,
          planType: 'free',
          refreshedAt: ''
        }
      })
    ]
    expect(pickNearestAvailableAccount(accounts, null, false, now)).toBeNull()
    expect(pickNearestAvailableAccount(accounts, null, true, now)?.id).toBe('free-only')
  })

  it('summarizes total remaining quota consistently with auto-switch eligibility', () => {
    const accounts = [
      makeAccount('plus-1', 'plus', {
        lastQuotaSnapshot: {
          limitId: 'codex',
          limitName: null,
          primary: { usedPercent: 20, resetsAt: now + 300, windowDurationMins: 300 },
          secondary: { usedPercent: 50, resetsAt: now + 86400, windowDurationMins: 10080 },
          credits: null,
          planType: 'plus',
          refreshedAt: ''
        }
      }),
      makeAccount('team-exhausted', 'team', {
        lastQuotaSnapshot: {
          limitId: 'codex',
          limitName: null,
          primary: { usedPercent: 100, resetsAt: now + 300, windowDurationMins: 300 },
          secondary: { usedPercent: 30, resetsAt: now + 86400, windowDurationMins: 10080 },
          credits: null,
          planType: 'team',
          refreshedAt: ''
        }
      }),
      makeAccount('free-1', 'free', {
        lastQuotaSnapshot: {
          limitId: 'codex',
          limitName: null,
          primary: { usedPercent: 40, resetsAt: now + 86400, windowDurationMins: 43200 },
          secondary: null,
          credits: null,
          planType: 'free',
          refreshedAt: ''
        }
      }),
      makeAccount('bad', 'plus', {
        status: 'unauthorized',
        lastQuotaSnapshot: {
          limitId: 'codex',
          limitName: null,
          primary: { usedPercent: 0, resetsAt: now + 300, windowDurationMins: 300 },
          secondary: { usedPercent: 0, resetsAt: now + 86400, windowDurationMins: 10080 },
          credits: null,
          planType: 'plus',
          refreshedAt: ''
        }
      })
    ]

    const paidOnly = summarizeTotalRemainingQuota(accounts, false)
    expect(paidOnly).toEqual({
      totalAccounts: 2,
      usableAccounts: 1,
      fiveHourTotal: 80,
      sevenDayTotal: 120,
      fiveHourCount: 2,
      sevenDayCount: 2
    })
    expect(formatTotalRemainingLabel(paidOnly)).toBe('总剩余 5h 80% · 7d 120% · 1/2')

    const withFree = summarizeTotalRemainingQuota(accounts, true)
    expect(withFree).toEqual({
      totalAccounts: 3,
      usableAccounts: 2,
      fiveHourTotal: 80,
      sevenDayTotal: 180,
      fiveHourCount: 2,
      sevenDayCount: 3
    })
    expect(formatTotalRemainingLabel(withFree)).toBe('总剩余 5h 80% · 7d 180% · 2/3')

    const empty = summarizeTotalRemainingQuota([accounts[3]], false)
    expect(formatTotalRemainingLabel(empty)).toBe('总剩余 无资料')
  })
})
