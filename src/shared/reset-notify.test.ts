import { describe, expect, it } from 'vitest'
import type { SavedAccount } from '@shared/types'
import {
  buildResetSoonItems,
  buildTrayResetEntries,
  collectDueResetNotices,
  collectMergedResetNotices,
  formatCountdownPrecise,
  formatMergedResetNoticeMessage,
  formatResetNoticeMessage,
  normalizeResetNotifySettings
} from './reset-notify'

function makeAccount(id: string, email: string, overrides: Partial<SavedAccount> = {}): SavedAccount {
  return {
    id,
    email,
    planType: 'plus',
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

describe('reset-notify', () => {
  const now = 1_700_000_000

  it('includes 5h, weekly, and reset credits independently', () => {
    const accounts = [
      makeAccount('plus-1', 'c109154330@nkust.edu.tw', {
        lastQuotaSnapshot: {
          limitId: 'codex',
          limitName: null,
          primary: { usedPercent: 0, resetsAt: now + 5 * 3600 - 120, windowDurationMins: 300 },
          secondary: { usedPercent: 31, resetsAt: now + 6 * 86400 + 12 * 3600, windowDurationMins: 10080 },
          credits: null,
          resetCredits: { availableCount: 2, nearestExpiresAt: now + 10 * 3600 },
          planType: 'plus',
          refreshedAt: ''
        }
      })
    ]

    const within72h = buildResetSoonItems(accounts, null, 'zh-TW', now, { maxHours: 72 })
    expect(within72h.map((item) => item.kind)).toEqual(['5h', 'reset_credit'])
    expect(within72h[0].remainingPercent).toBe(100)
    expect(within72h[1].creditCount).toBe(2)

    const only5h = buildResetSoonItems(accounts, null, 'zh-TW', now, { maxHours: 72, kindFilter: '5h' })
    expect(only5h).toHaveLength(1)
    expect(only5h[0].sourceLabel).toBe('5小時')

    const onlyCredits = buildResetSoonItems(accounts, null, 'zh-TW', now, {
      maxHours: 72,
      kindFilter: 'reset_credit'
    })
    expect(onlyCredits).toHaveLength(1)
    expect(onlyCredits[0].creditCount).toBe(2)

    const all = buildResetSoonItems(accounts, null, 'zh-TW', now, { maxHours: null })
    expect(all.map((item) => item.kind)).toEqual(['5h', 'reset_credit', '7d'])
  })

  it('sorts usable items before depleted items and then by earliest reset', () => {
    const accounts = [
      makeAccount('depleted', 'empty@test.com', {
        lastQuotaSnapshot: {
          limitId: 'codex',
          limitName: null,
          primary: { usedPercent: 100, resetsAt: now + 600, windowDurationMins: 300 },
          secondary: null,
          credits: null,
          planType: 'plus',
          refreshedAt: ''
        }
      }),
      makeAccount('soon', 'soon@test.com', {
        lastQuotaSnapshot: {
          limitId: 'codex',
          limitName: null,
          primary: { usedPercent: 20, resetsAt: now + 1200, windowDurationMins: 300 },
          secondary: null,
          credits: null,
          planType: 'business',
          refreshedAt: ''
        }
      })
    ]

    const items = buildResetSoonItems(accounts, null, 'zh-TW', now, { maxHours: 24 })
    expect(items.map((item) => item.account.id)).toEqual(['soon', 'depleted'])
    expect(items[0].remainingPercent).toBe(80)
    expect(items[1].hasUsableQuota).toBe(false)
  })

  it('notifies separately for 5h, weekly, and reset credits without duplicate alerts', () => {
    const accounts = [
      makeAccount('ok-1', 'one@test.com', {
        lastQuotaSnapshot: {
          limitId: 'codex',
          limitName: null,
          primary: { usedPercent: 20, resetsAt: now + 900, windowDurationMins: 300 },
          secondary: { usedPercent: 30, resetsAt: now + 1800, windowDurationMins: 10080 },
          credits: null,
          resetCredits: { availableCount: 1, nearestExpiresAt: now + 2400 },
          planType: 'plus',
          refreshedAt: ''
        }
      }),
      makeAccount('bad-1', 'bad@test.com', {
        status: 'unauthorized',
        lastQuotaSnapshot: {
          limitId: 'codex',
          limitName: null,
          primary: { usedPercent: 20, resetsAt: now + 300, windowDurationMins: 300 },
          secondary: null,
          credits: null,
          planType: 'plus',
          refreshedAt: ''
        }
      })
    ]
    const settings = { enabled: true, thresholdsMins: [60, 360, 1440] }
    const sent = new Set<string>()

    const first = collectDueResetNotices(accounts, settings, sent, now, 'zh-TW')
    expect(first.map((event) => event.kind)).toEqual(['5h', '7d', 'reset_credit'])
    expect(formatResetNoticeMessage(first[0], now, 'zh-TW').body).toContain('剩80%')
    expect(formatResetNoticeMessage(first[1], now, 'zh-TW').body).toContain('剩70%')
    expect(formatResetNoticeMessage(first[2], now, 'zh-TW').body).toContain('1張')

    for (const event of first) sent.add(event.key)
    expect(collectDueResetNotices(accounts, settings, sent, now, 'zh-TW')).toEqual([])
    expect(
      collectDueResetNotices(accounts, { enabled: false, thresholdsMins: [60] }, new Set(), now, 'zh-TW')
    ).toEqual([])
  })

  it('formats precise countdowns and normalizes invalid settings', () => {
    expect(formatCountdownPrecise(now + 125, now, 'zh-TW')).toBe('02:05')
    expect(formatCountdownPrecise(now + 3725, now, 'zh-TW')).toBe('01:02:05')
    expect(formatCountdownPrecise(now + 90060, now, 'zh-TW')).toBe('1天 01:01')
    expect(normalizeResetNotifySettings({ enabled: false, thresholdsMins: [360, -1, 60, 60, 99999] })).toEqual({
      enabled: false,
      thresholdsMins: [60, 360]
    })
  })

  it('builds deduplicated tray entries distinguishing duplicate email workspaces', () => {
    const accounts = [
      makeAccount('plus-1', 'c109154330@nkust.edu.tw', {
        planType: 'plus',
        lastQuotaSnapshot: {
          limitId: 'codex',
          limitName: null,
          primary: { usedPercent: 76, resetsAt: now + 3600, windowDurationMins: 300 },
          secondary: { usedPercent: 43, resetsAt: now + 7200, windowDurationMins: 10080 },
          credits: null,
          planType: 'plus',
          refreshedAt: ''
        }
      }),
      makeAccount('team-1', 'c109154330@nkust.edu.tw', {
        planType: 'team',
        workspaceName: 'Nkust-shian',
        lastQuotaSnapshot: {
          limitId: 'codex',
          limitName: null,
          primary: { usedPercent: 100, resetsAt: now + 1800, windowDurationMins: 300 },
          secondary: null,
          credits: null,
          planType: 'team',
          refreshedAt: ''
        }
      })
    ]

    const entries = buildTrayResetEntries(accounts, 'plus-1', 'zh-TW', now, 6)
    expect(entries).toHaveLength(2)
    expect(entries[0]).toMatchObject({ accountId: 'plus-1', isActive: true })
    expect(entries[0].label).toContain('PLUS')
    expect(entries[0].label).toContain('5小時 24%')
    expect(entries[0].label).toContain('1時後重設')
    expect(entries[1]).toMatchObject({ accountId: 'team-1', isActive: false })
    expect(entries[1].label).toContain('TEAM Nkust-shian')
    expect(entries[1].label).toContain('已用完')
  })

  it('merges reset notices within a 15-minute window into one grouped notification', () => {
    const accounts = [
      makeAccount('a', 'a@test.com', {
        lastQuotaSnapshot: {
          limitId: 'codex',
          limitName: null,
          primary: { usedPercent: 50, resetsAt: now + 14 * 60, windowDurationMins: 300 },
          secondary: null,
          credits: null,
          planType: 'team',
          refreshedAt: ''
        }
      }),
      makeAccount('b', 'b@test.com', {
        lastQuotaSnapshot: {
          limitId: 'codex',
          limitName: null,
          primary: { usedPercent: 40, resetsAt: now + 20 * 60, windowDurationMins: 300 },
          secondary: null,
          credits: null,
          planType: 'team',
          refreshedAt: ''
        }
      }),
      makeAccount('c', 'c@test.com', {
        lastQuotaSnapshot: {
          limitId: 'codex',
          limitName: null,
          primary: { usedPercent: 30, resetsAt: now + 26 * 60, windowDurationMins: 300 },
          secondary: null,
          credits: null,
          planType: 'plus',
          refreshedAt: ''
        }
      }),
      makeAccount('d', 'd@test.com', {
        lastQuotaSnapshot: {
          limitId: 'codex',
          limitName: null,
          primary: { usedPercent: 20, resetsAt: now + 28 * 60, windowDurationMins: 300 },
          secondary: null,
          credits: null,
          planType: 'plus',
          refreshedAt: ''
        }
      }),
      makeAccount('far', 'far@test.com', {
        lastQuotaSnapshot: {
          limitId: 'codex',
          limitName: null,
          primary: { usedPercent: 10, resetsAt: now + 45 * 60, windowDurationMins: 300 },
          secondary: null,
          credits: null,
          planType: 'plus',
          refreshedAt: ''
        }
      })
    ]
    const settings = { enabled: true, thresholdsMins: [15] }
    const sent = new Set<string>()
    const merged = collectMergedResetNotices(accounts, settings, sent, now, 'zh-TW')
    expect(merged.map((item) => item.accountId)).toEqual(['a', 'b', 'c', 'd'])

    const msg = formatMergedResetNoticeMessage(merged, now, 'zh-TW')
    expect(msg.title).toBe('4個帳號額度即將重設')
    expect(msg.body.split('\n')).toHaveLength(4)
    expect(msg.body).toContain('等 4 個')

    for (const event of merged) sent.add(event.key)
    expect(collectMergedResetNotices(accounts, settings, sent, now + 6 * 60, 'zh-TW')).toEqual([])
  })
})
