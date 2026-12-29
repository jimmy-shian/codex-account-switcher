import { describe, expect, it, vi } from 'vitest'
import type { SavedAccount, SwitchResult } from '@shared/types'
import {
  buildAgentPrompt,
  computeRemainingPercent,
  findAccountBySelector,
  pickBestAccount,
  runCliCommand,
  type LocalApiAccountService
} from './local-api'

function makeAccount(overrides: Partial<SavedAccount> = {}): SavedAccount {
  return {
    id: 'acc-1',
    email: 'a@example.com',
    nickname: 'alpha',
    planType: 'plus',
    addedAt: '2026-01-01T00:00:00.000Z',
    lastRefreshedAt: '2026-01-01T00:00:00.000Z',
    encryptedAuthBlobRef: 'acc-1.blob',
    fingerprint: 'fp-1',
    stableFingerprint: 'sfp-1',
    status: 'ok',
    lastQuotaSnapshot: {
      limitId: 'codex',
      limitName: null,
      primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: null },
      secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: null },
      credits: null,
      planType: 'plus',
      refreshedAt: '2026-01-01T00:00:00.000Z'
    },
    ...overrides
  }
}

function createFakeService(accounts: SavedAccount[], initialActiveId: string | null = 'acc-1'): LocalApiAccountService {
  let activeId = initialActiveId
  return {
    listAccounts: () => ({
      accounts,
      activeAccountId: activeId,
      liveAuthPresent: activeId !== null
    }),
    switchAccount: vi.fn(async (accountId: string): Promise<SwitchResult> => {
      const hit = accounts.find((a) => a.id === accountId)
      if (!hit) return { success: false, activeAccountId: activeId, backupPath: null, warning: 'not found' }
      activeId = hit.id
      return { success: true, activeAccountId: activeId, backupPath: null, warning: '' }
    }),
    refreshOne: vi.fn(async (accountId: string) => {
      const hit = accounts.find((a) => a.id === accountId)
      if (!hit) throw new Error('not found')
      return hit
    }),
    refreshAll: vi.fn(async () => accounts),
    restartCodex: vi.fn(async () => ({
      launched: true,
      via: 'appx' as const,
      exePath: 'OpenAI.Codex!App',
      workDir: 'C:\\',
      pid: 1234,
      message: 'restarted',
      stopped: [],
      remaining: []
    }))
  }
}

describe('local-api helpers', () => {
  it('computes minimum remaining percent across windows', () => {
    const acc = makeAccount({
      lastQuotaSnapshot: {
        limitId: 'codex',
        limitName: null,
        primary: { usedPercent: 75, windowDurationMins: 300, resetsAt: null },
        secondary: { usedPercent: 20, windowDurationMins: 10080, resetsAt: null },
        credits: null,
        planType: 'plus',
        refreshedAt: '2026-01-01T00:00:00.000Z'
      }
    })
    expect(computeRemainingPercent(acc)).toBe(25)
  })

  it('picks best account excluding unauthorized and zero-quota accounts', () => {
    const accounts = [
      makeAccount({
        id: 'acc-1',
        email: 'a@example.com',
        lastQuotaSnapshot: {
          limitId: 'codex',
          limitName: null,
          primary: { usedPercent: 80, windowDurationMins: 300, resetsAt: null },
          secondary: null,
          credits: null,
          planType: 'plus',
          refreshedAt: '2026-01-01T00:00:00.000Z'
        }
      }),
      makeAccount({
        id: 'acc-2',
        email: 'b@example.com',
        status: 'unauthorized',
        lastQuotaSnapshot: {
          limitId: 'codex',
          limitName: null,
          primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: null },
          secondary: null,
          credits: null,
          planType: 'plus',
          refreshedAt: '2026-01-01T00:00:00.000Z'
        }
      }),
      makeAccount({
        id: 'acc-3',
        email: 'c@example.com',
        lastQuotaSnapshot: {
          limitId: 'codex',
          limitName: null,
          primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: null },
          secondary: null,
          credits: null,
          planType: 'plus',
          refreshedAt: '2026-01-01T00:00:00.000Z'
        }
      })
    ]
    expect(pickBestAccount(accounts, 'acc-1')?.id).toBe('acc-3')
    expect(pickBestAccount(accounts, 'acc-3', true)?.id).toBe('acc-1')
  })

  it('finds account by id, workspaceId, email, or nickname', () => {
    const accounts = [
      makeAccount({ id: 'acc-1', workspaceId: 'ws-alpha', email: 'User@Example.com', nickname: 'Work' })
    ]
    expect(findAccountBySelector(accounts, { email: 'user@example.com' })?.id).toBe('acc-1')
    expect(findAccountBySelector(accounts, { nickname: 'work' })?.id).toBe('acc-1')
    expect(findAccountBySelector(accounts, { query: 'acc-1' })?.id).toBe('acc-1')
    expect(findAccountBySelector(accounts, { query: 'ws-alpha' })?.id).toBe('acc-1')
  })

  it('builds copyable agent prompt with quoted executable path, powershell usage, and cli commands', () => {
    const prompt = buildAgentPrompt('C:\\Program Files\\CodexSwitcher\\CodexSwitcher.exe')
    expect(prompt).toContain('"C:\\Program Files\\CodexSwitcher\\CodexSwitcher.exe" --cli list')
    expect(prompt).toContain('& "C:\\Program Files\\CodexSwitcher\\CodexSwitcher.exe" --cli list | Out-String')
    expect(prompt).toContain('--cli switch-best --refresh --exclude-current')
    expect(prompt).toContain('--cli restart')
    expect(prompt).toContain('workspaceName')
    expect(prompt).toContain('config.toml')
    expect(prompt).toContain('model_reasoning_effort')
  })
})

describe('CLI command runner', () => {
  it('handles list, switch, switch-best, restart, and ambiguous email selectors', async () => {
    const accounts = [
      makeAccount({ id: 'acc-1', email: 'a@example.com', workspaceId: 'ws-a1', workspaceName: 'Personal' }),
      makeAccount({
        id: 'acc-2',
        email: 'b@example.com',
        workspaceId: 'ws-b1',
        workspaceName: 'Team B',
        lastQuotaSnapshot: {
          limitId: 'codex',
          limitName: null,
          primary: { usedPercent: 5, windowDurationMins: 300, resetsAt: null },
          secondary: null,
          credits: null,
          planType: 'plus',
          refreshedAt: '2026-01-01T00:00:00.000Z'
        }
      }),
      makeAccount({
        id: 'acc-3',
        email: 'a@example.com',
        planType: 'team',
        workspaceId: 'ws-a2',
        workspaceName: 'Team A'
      })
    ]
    const service = createFakeService(accounts, 'acc-1')

    const listRes = await runCliCommand(service, ['app.exe', '--cli', 'list'])
    expect(listRes.exitCode).toBe(0)
    expect((listRes.output as { accounts: Array<{ workspaceName: string | null }> }).accounts[2].workspaceName).toBe('Team A')

    const switchBestRes = await runCliCommand(service, ['app.exe', '--cli', 'switch-best', '--restart'])
    expect(switchBestRes.exitCode).toBe(0)
    expect((switchBestRes.output as { account: { id: string }; restart?: { launched: boolean } }).account.id).toBe('acc-2')
    expect((switchBestRes.output as { restart?: { launched: boolean } }).restart?.launched).toBe(true)

    const ambiguousRes = await runCliCommand(service, ['app.exe', '--cli', 'switch', 'a@example.com'])
    expect(ambiguousRes.exitCode).toBe(1)
    expect((ambiguousRes.output as { ok: boolean; matches: unknown[] }).ok).toBe(false)
    expect((ambiguousRes.output as { matches: unknown[] }).matches).toHaveLength(2)

    const switchByWsRes = await runCliCommand(service, ['app.exe', '--cli', 'switch', 'ws-a2'])
    expect(switchByWsRes.exitCode).toBe(0)
    expect((switchByWsRes.output as { account: { id: string } }).account.id).toBe('acc-3')

    const restartRes = await runCliCommand(service, ['app.exe', '--cli', 'restart'])
    expect(restartRes.exitCode).toBe(0)
    expect((restartRes.output as { ok: boolean }).ok).toBe(true)
  })
})
