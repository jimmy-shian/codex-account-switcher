import { describe, expect, it } from 'vitest'
import type { SavedAccount } from './types'
import {
  AUTO_WARMUP_MAX_STALE_SEC,
  collectDueFiveHourWarmupAccounts,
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
    expect(normalizeAutoWarmupSettings(null)).toEqual({ enabled: true, lastResetAt: {} })
    expect(normalizeAutoWarmupSettings({ enabled: false, lastResetAt: { a: now, bad: -1, empty: 0 } })).toEqual({
      enabled: false,
      lastResetAt: { a: now }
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

    const settings = { enabled: true, lastResetAt: { handled: now - 30 } }
    const due = collectDueFiveHourWarmupAccounts(accounts, settings, now)
    expect(due.map((item) => item.account.id)).toEqual(['due-1', 'due-2'])

    expect(collectDueFiveHourWarmupAccounts(accounts, { enabled: false, lastResetAt: {} }, now)).toEqual([])
    expect(isFiveHourResetDue(makeAccount('next-cycle', 'plus', now - 5), { 'next-cycle': now - 18000 }, now)).toBe(
      now - 5
    )
    expect(isFiveHourResetDue(makeAccount('same-cycle', 'plus', now - 5), { 'same-cycle': now - 5 }, now)).toBeNull()
  })
})
