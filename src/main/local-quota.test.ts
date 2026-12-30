import { describe, expect, it } from 'vitest'
import type { QuotaSnapshot, SavedAccount } from '@shared/types'
import {
  LocalExhaustionGuard,
  markSnapshotLocallyExhausted,
  matchAccountForSessionSignal,
  mergeLocalRateLimitSnapshot
} from './local-quota'
import type { SessionQuotaSignal } from './session-watcher'

function makeAccount(id: string, workspaceId: string | null, overrides: Partial<SavedAccount> = {}): SavedAccount {
  return {
    id,
    email: `${id}@test.com`,
    planType: 'team',
    nickname: '',
    fingerprint: `fp-${id}`,
    workspaceId,
    encryptedAuthBlobRef: `blob-${id}.enc`,
    lastQuotaSnapshot: null,
    status: 'ok',
    addedAt: '2026-12-01T00:00:00.000Z',
    lastRefreshedAt: '2026-12-30T06:00:00.000Z',
    ...overrides
  }
}

describe('local-quota', () => {
  const nowSec = 1_798_613_000
  const nowIso = new Date(nowSec * 1000).toISOString()

  it('attributes signals strictly by creator_account_id and refuses to blame active account for another workspace', () => {
    const oldAcc = makeAccount('old', 'ws-old')
    const activeAcc = makeAccount('active', 'ws-active')
    const signal: SessionQuotaSignal = {
      kind: 'usage_limit_exceeded',
      tsMs: nowSec * 1000,
      filePath: 'rollout-old.jsonl',
      accountWorkspaceId: 'ws-old',
      sessionStartedAtMs: (nowSec - 600) * 1000
    }
    expect(matchAccountForSessionSignal([oldAcc, activeAcc], 'active', signal, (nowSec - 20) * 1000)?.id).toBe('old')

    const unknownWsSignal: SessionQuotaSignal = {
      ...signal,
      accountWorkspaceId: 'ws-unknown'
    }
    expect(matchAccountForSessionSignal([oldAcc, activeAcc], 'active', unknownWsSignal, (nowSec - 20) * 1000)).toBeNull()
  })

  it('rejects legacy signals started before last switch when workspace id is absent', () => {
    const activeAcc = makeAccount('active', 'ws-active')
    const lastSwitchAtMs = nowSec * 1000
    const preSwitch: SessionQuotaSignal = {
      kind: 'usage_limit_exceeded',
      tsMs: lastSwitchAtMs + 20_000,
      filePath: 'legacy.jsonl',
      accountWorkspaceId: null,
      sessionStartedAtMs: lastSwitchAtMs - 15_000
    }
    expect(matchAccountForSessionSignal([activeAcc], 'active', preSwitch, lastSwitchAtMs)).toBeNull()

    const postSwitch: SessionQuotaSignal = {
      ...preSwitch,
      sessionStartedAtMs: lastSwitchAtMs + 500
    }
    expect(matchAccountForSessionSignal([activeAcc], 'active', postSwitch, lastSwitchAtMs)?.id).toBe('active')
  })

  it('merges rate limits monotonically within the same cycle and resets on a new cycle', () => {
    const existing: QuotaSnapshot = {
      limitId: 'codex',
      limitName: null,
      primary: { usedPercent: 100, resetsAt: nowSec + 3600, windowDurationMins: 300 },
      secondary: { usedPercent: 16, resetsAt: nowSec + 86400 * 5, windowDurationMins: 10080 },
      credits: null,
      planType: 'team',
      refreshedAt: nowIso,
      resetCredits: { availableCount: 2, nearestExpiresAt: null }
    }

    const outOfOrder: Extract<SessionQuotaSignal, { kind: 'quota_update' }> = {
      kind: 'quota_update',
      tsMs: nowSec * 1000,
      filePath: 'subagent.jsonl',
      accountWorkspaceId: 'ws-1',
      sessionStartedAtMs: nowSec * 1000,
      limitId: 'codex',
      planType: 'team',
      primary: { usedPercent: 97, resetsAt: nowSec + 3602, windowDurationMins: 300 },
      secondary: { usedPercent: 15, resetsAt: nowSec + 86400 * 5, windowDurationMins: 10080 },
      primaryUsedPercent: 97,
      secondaryUsedPercent: 15
    }

    const merged = mergeLocalRateLimitSnapshot(existing, outOfOrder, 'team', nowIso)
    expect(merged?.snapshot.primary?.usedPercent).toBe(100)
    expect(merged?.snapshot.secondary?.usedPercent).toBe(16)
    expect(merged?.snapshot.resetCredits).toEqual({ availableCount: 2, nearestExpiresAt: null })

    const nextCycle: Extract<SessionQuotaSignal, { kind: 'quota_update' }> = {
      ...outOfOrder,
      primary: { usedPercent: 4, resetsAt: nowSec + 3600 + 18000, windowDurationMins: 300 }
    }
    const resetMerged = mergeLocalRateLimitSnapshot(existing, nextCycle, 'team', nowIso)
    expect(resetMerged?.changed).toBe(true)
    expect(resetMerged?.snapshot.primary?.usedPercent).toBe(4)
    expect(resetMerged?.snapshot.primary?.resetsAt).toBe(nowSec + 3600 + 18000)
  })

  it('marks account snapshot exhausted synchronously on workspace_owner_credits_depleted and blocks laggy 98% server response', () => {
    const acc = makeAccount('team-1', 'ws-1', {
      lastQuotaSnapshot: {
        limitId: 'codex',
        limitName: null,
        primary: { usedPercent: 98, resetsAt: nowSec + 3600, windowDurationMins: 300 },
        secondary: { usedPercent: 15, resetsAt: nowSec + 86400 * 5, windowDurationMins: 10080 },
        credits: null,
        planType: 'team',
        refreshedAt: nowIso
      }
    })
    const depletedSignal: SessionQuotaSignal = {
      kind: 'quota_exhausted',
      tsMs: nowSec * 1000,
      filePath: 'rollout.jsonl',
      accountWorkspaceId: 'ws-1',
      sessionStartedAtMs: nowSec * 1000,
      limitId: 'premium',
      planType: 'team',
      primary: null,
      secondary: null,
      primaryUsedPercent: null,
      secondaryUsedPercent: null,
      rateLimitReachedType: 'workspace_owner_credits_depleted'
    }

    const marked = markSnapshotLocallyExhausted(acc, depletedSignal, nowIso)
    expect(marked.changed).toBe(true)
    expect(marked.lastQuotaSnapshot?.primary?.usedPercent).toBe(100)
    expect(marked.lastQuotaSnapshot?.secondary?.usedPercent).toBe(15)

    const guard = new LocalExhaustionGuard()
    guard.markExhausted('team-1', marked.lastQuotaSnapshot, nowSec * 1000)

    const laggyServerSnap: QuotaSnapshot = {
      ...acc.lastQuotaSnapshot!,
      primary: { usedPercent: 98, resetsAt: nowSec + 3600, windowDurationMins: 300 }
    }
    const reconciled = guard.reconcileSnapshot('team-1', laggyServerSnap, (nowSec + 5) * 1000)
    expect(reconciled?.primary?.usedPercent).toBe(100)
    expect(guard.isExhausted({ ...acc, lastQuotaSnapshot: laggyServerSnap }, (nowSec + 5) * 1000)).toBe(true)

    const resetServerSnap: QuotaSnapshot = {
      ...acc.lastQuotaSnapshot!,
      primary: { usedPercent: 0, resetsAt: nowSec + 3600 + 18000, windowDurationMins: 300 }
    }
    const recovered = guard.reconcileSnapshot('team-1', resetServerSnap, (nowSec + 3700) * 1000)
    expect(recovered?.primary?.usedPercent).toBe(0)
    expect(guard.isExhausted({ ...acc, lastQuotaSnapshot: resetServerSnap }, (nowSec + 3700) * 1000)).toBe(false)
  })
})
