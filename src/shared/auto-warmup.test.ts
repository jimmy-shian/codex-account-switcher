import { describe, expect, it } from 'vitest'
import type { SavedAccount } from './types'
import {
  AUTO_WARMUP_FAILURE_COOLDOWN_SEC,
  AUTO_WARMUP_MAX_STALE_SEC,
  collectDueFiveHourWarmupAccounts,
  getFiveHourWarmupReason,
  isAccountEligibleForAutoWarmup,
  isFiveHourResetDue,
  normalizeAutoWarmupSettings
} from './auto-warmup'

function makeAccount(
  id: string,
  planType: string,
  resetsAt: number | null,
  overrides: Partial<SavedAccount> = {}
): SavedAccount {
  return {
    id,
    email: `${id}@test.com`,
    planType,
    nickname: '',
    fingerprint: `fp-${id}`,
    encryptedAuthBlobRef: `blob-${id}.enc`,
    lastQuotaSnapshot:
      resetsAt == null
        ? null
        : {
            limitId: 'codex',
            limitName: null,
            primary: { usedPercent: 100, resetsAt, windowDurationMins: 300 },
            secondary: { usedPercent: 20, resetsAt: resetsAt + 86400, windowDurationMins: 10080 },
            credits: null,
            planType,
            refreshedAt: ''
          },
    status: 'ok',
    addedAt: '2026-01-01T00:00:00.000Z',
    lastRefreshedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  }
}

describe('auto-warmup', () => {
  const now = 1_700_000_000

  it('normalizes invalid auto-warmup settings with enabled true by default', () => {
    expect(normalizeAutoWarmupSettings(null)).toEqual({
      enabled: true,
      lastResetAt: {},
      cooldownUntil: {},
      lastWeeklyResetAt: {}
    })
    expect(
      normalizeAutoWarmupSettings({
        enabled: false,
        lastResetAt: { a: now, bad: -1, empty: 0 },
        cooldownUntil: { b: now + 600, bad: 0 },
        lastWeeklyResetAt: { c: now + 86400 }
      })
    ).toEqual({
      enabled: false,
      lastResetAt: { a: now },
      cooldownUntil: { b: now + 600 },
      lastWeeklyResetAt: { c: now + 86400 }
    })
  })

  it('collects only eligible 5h accounts that just reset and have not been handled for that cycle', () => {
    const accounts = [
      makeAccount('due-1', 'plus', now - 120),
      makeAccount('due-2', 'team', now - 60),
      makeAccount('handled', 'plus', now - 30),
      makeAccount('future', 'plus', now + 600),
      makeAccount('stale', 'plus', now - AUTO_WARMUP_MAX_STALE_SEC - 10),
      makeAccount('bad', 'plus', now - 30, { status: 'unauthorized' }),
      makeAccount('free', 'free', now - 30, {
        lastQuotaSnapshot: {
          limitId: 'codex',
          limitName: null,
          primary: { usedPercent: 10, resetsAt: now - 30, windowDurationMins: 43200 },
          secondary: null,
          credits: null,
          planType: 'free',
          refreshedAt: ''
        }
      })
    ]

    const settings = {
      enabled: true,
      lastResetAt: { handled: now - 30 },
      cooldownUntil: {},
      lastWeeklyResetAt: {}
    }
    const due = collectDueFiveHourWarmupAccounts(accounts, settings, now)
    expect(due.map((item) => item.account.id)).toEqual(['due-1', 'due-2'])

    expect(
      collectDueFiveHourWarmupAccounts(
        accounts,
        { enabled: false, lastResetAt: {}, cooldownUntil: {}, lastWeeklyResetAt: {} },
        now
      )
    ).toEqual([])
    expect(isFiveHourResetDue(makeAccount('next-cycle', 'plus', now - 5), { 'next-cycle': now - 18000 }, now)).toBe(
      now - 5
    )
    expect(isFiveHourResetDue(makeAccount('same-cycle', 'plus', now - 5), { 'same-cycle': now - 5 }, now)).toBeNull()
  })

  it('triggers unused 5h windows when weekly quota remains and enforces cooldown idempotency', () => {
    const refreshedIso = new Date(now * 1000).toISOString()
    const unusedFloatingAccount = makeAccount('float-1', 'team', now + 18000, {
      lastQuotaSnapshot: {
        limitId: 'codex',
        limitName: null,
        primary: { usedPercent: 0, resetsAt: now + 18000, windowDurationMins: 300 },
        secondary: { usedPercent: 16, resetsAt: now + 86400, windowDurationMins: 10080 },
        credits: null,
        planType: 'team',
        refreshedAt: refreshedIso
      }
    })
    const unusedSkewedResetAccount = makeAccount('skewed-1', 'team', now + 17000, {
      lastQuotaSnapshot: {
        limitId: 'codex',
        limitName: null,
        primary: { usedPercent: 0, resetsAt: now + 17000, windowDurationMins: 300 },
        secondary: { usedPercent: 16, resetsAt: now + 86400, windowDurationMins: 10080 },
        credits: null,
        planType: 'team',
        refreshedAt: refreshedIso
      }
    })
    const usedAccount = makeAccount('used-1', 'team', now + 18000, {
      lastQuotaSnapshot: {
        limitId: 'codex',
        limitName: null,
        primary: { usedPercent: 2, resetsAt: now + 18000, windowDurationMins: 300 },
        secondary: { usedPercent: 16, resetsAt: now + 86400, windowDurationMins: 10080 },
        credits: null,
        planType: 'team',
        refreshedAt: refreshedIso
      }
    })
    const exhaustedWeeklyAccount = makeAccount('no-7d', 'plus', now + 18000, {
      lastQuotaSnapshot: {
        limitId: 'codex',
        limitName: null,
        primary: { usedPercent: 0, resetsAt: now + 18000, windowDurationMins: 300 },
        secondary: { usedPercent: 100, resetsAt: now + 86400, windowDurationMins: 10080 },
        credits: null,
        planType: 'plus',
        refreshedAt: refreshedIso
      }
    })

    expect(getFiveHourWarmupReason(unusedFloatingAccount, { lastResetAt: {}, cooldownUntil: {} }, now)).toEqual({
      reason: 'unused',
      resetsAt: now + 18000,
      weeklyResetAt: now + 86400
    })
    expect(getFiveHourWarmupReason(unusedSkewedResetAccount, { lastResetAt: {}, cooldownUntil: {} }, now)).toEqual({
      reason: 'unused',
      resetsAt: now + 17000,
      weeklyResetAt: now + 86400
    })
    expect(
      getFiveHourWarmupReason(
        unusedFloatingAccount,
        { lastResetAt: {}, cooldownUntil: { 'float-1': now + 60 }, lastWeeklyResetAt: { 'float-1': now + 86400 } },
        now
      )
    ).toBeNull()
    expect(
      getFiveHourWarmupReason(
        unusedFloatingAccount,
        { lastResetAt: {}, cooldownUntil: { 'float-1': now + 60 }, lastWeeklyResetAt: { 'float-1': now + 100 } },
        now
      )
    ).toEqual({
      reason: 'unused',
      resetsAt: now + 18000,
      weeklyResetAt: now + 86400
    })
    expect(
      getFiveHourWarmupReason(
        unusedSkewedResetAccount,
        { lastResetAt: {}, cooldownUntil: { 'skewed-1': now + 60 }, lastWeeklyResetAt: { 'skewed-1': now + 86400 } },
        now
      )
    ).toBeNull()
    expect(getFiveHourWarmupReason(usedAccount, { lastResetAt: {}, cooldownUntil: {} }, now)).toBeNull()
    expect(getFiveHourWarmupReason(exhaustedWeeklyAccount, { lastResetAt: {}, cooldownUntil: {} }, now)).toBeNull()
    expect(AUTO_WARMUP_FAILURE_COOLDOWN_SEC).toBe(60)
    expect(isAccountEligibleForAutoWarmup('app_server_failed')).toBe(true)
    expect(isAccountEligibleForAutoWarmup('unauthorized')).toBe(false)
    expect(isAccountEligibleForAutoWarmup('snapshot_corrupt')).toBe(false)
  })
})
