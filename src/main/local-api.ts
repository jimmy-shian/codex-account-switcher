import type { SavedAccount, SwitchResult } from '@shared/types'

export interface LocalApiAccountService {
  listAccounts(): {
    accounts: SavedAccount[]
    activeAccountId: string | null
    liveAuthPresent: boolean
  }
  switchAccount(accountId: string): Promise<SwitchResult>
  refreshOne(accountId: string): Promise<SavedAccount>
  refreshAll(): Promise<SavedAccount[]>
}

export interface LocalApiAccountView {
  id: string
  email: string
  nickname: string
  planType: string | null
  workspaceId?: string | null
  status: SavedAccount['status']
  isActive: boolean
  lastRefreshedAt: string | null
  remainingPercent: number | null
  lastQuotaSnapshot: SavedAccount['lastQuotaSnapshot']
}

export function computeRemainingPercent(account: SavedAccount): number | null {
  const snapshot = account.lastQuotaSnapshot
  if (!snapshot) return null
  const windows = [snapshot.primary, snapshot.secondary].filter((w): w is NonNullable<typeof w> => Boolean(w))
  if (windows.length === 0) return null
  let minRemaining = 100
  for (const w of windows) {
    const remaining = Math.max(0, Math.min(100, 100 - w.usedPercent))
    if (remaining < minRemaining) minRemaining = remaining
  }
  return minRemaining
}

export function toAccountView(account: SavedAccount, activeAccountId: string | null): LocalApiAccountView {
  return {
    id: account.id,
    email: account.email,
    nickname: account.nickname,
    planType: account.planType,
    workspaceId: account.workspaceId ?? null,
    status: account.status,
    isActive: account.id === activeAccountId,
    lastRefreshedAt: account.lastRefreshedAt,
    remainingPercent: computeRemainingPercent(account),
    lastQuotaSnapshot: account.lastQuotaSnapshot
  }
}

export function findAccountBySelector(
  accounts: SavedAccount[],
  selector: { accountId?: string; email?: string; nickname?: string; query?: string }
): SavedAccount | undefined {
  const id = selector.accountId?.trim()
  if (id) {
    const hit = accounts.find((a) => a.id === id)
    if (hit) return hit
  }
  const email = selector.email?.trim().toLowerCase()
  if (email) {
    const hit = accounts.find((a) => a.email.toLowerCase() === email)
    if (hit) return hit
  }
  const nickname = selector.nickname?.trim().toLowerCase()
  if (nickname) {
    const hit = accounts.find((a) => a.nickname.toLowerCase() === nickname)
    if (hit) return hit
  }
  const query = selector.query?.trim()
  if (query) {
    const lower = query.toLowerCase()
    return (
      accounts.find((a) => a.id === query) ??
      accounts.find((a) => a.email.toLowerCase() === lower) ??
      accounts.find((a) => a.nickname.toLowerCase() === lower)
    )
  }
  return undefined
}

export function pickBestAccount(
  accounts: SavedAccount[],
  activeAccountId: string | null,
  excludeCurrent = false
): SavedAccount | null {
  const candidates = accounts.filter((account) => {
    if (excludeCurrent && activeAccountId && account.id === activeAccountId) return false
    if (account.status === 'unauthorized' || account.status === 'snapshot_corrupt' || account.status === 'no_quota') {
      return false
    }
    const remaining = computeRemainingPercent(account)
    if (remaining !== null && remaining <= 0) return false
    return true
  })

  if (candidates.length === 0) return null

  const ranked = [...candidates].sort((a, b) => {
    const ra = computeRemainingPercent(a) ?? -1
    const rb = computeRemainingPercent(b) ?? -1
    if (rb !== ra) return rb - ra
    const okA = a.status === 'ok' ? 1 : 0
    const okB = b.status === 'ok' ? 1 : 0
    if (okB !== okA) return okB - okA
    return a.email.localeCompare(b.email)
  })
  return ranked[0] ?? null
}

export function buildAgentPrompt(exePath: string): string {
  const quotedExe = `"${exePath}"`
  return [
    '你可以直接透過以下無視窗 CLI 指令管理本機 Codex / GPT 帳號與額度，所有指令皆輸出 JSON 並直接結束，不需開啟視窗或背景服務：',
    '',
    `1. 列出所有帳號與剩餘額度：`,
    `${quotedExe} --cli list`,
    '',
    `2. 查看目前使用中帳號：`,
    `${quotedExe} --cli live`,
    '',
    `3. 刷新全部帳號額度（可選填 accountId 刷新單一帳號）：`,
    `${quotedExe} --cli refresh`,
    '',
    `4. 切換至指定帳號（可用 accountId、email 或 nickname）：`,
    `${quotedExe} --cli switch <accountId|email|nickname>`,
    '',
    `5. 自動切換至剩餘額度最高的可用帳號（可加 --refresh 先刷新、--exclude-current 排除目前帳號）：`,
    `${quotedExe} --cli switch-best --refresh --exclude-current`
  ].join('\n')
}

export async function runCliCommand(
  service: LocalApiAccountService,
  argv: string[]
): Promise<{ exitCode: number; output: unknown }> {
  const cliIndex = argv.indexOf('--cli')
  if (cliIndex < 0) return { exitCode: 1, output: { ok: false, error: 'Missing --cli flag' } }
  const args = argv.slice(cliIndex + 1)
  const command = args[0] ?? ''

  if (command === 'list') {
    const state = service.listAccounts()
    return {
      exitCode: 0,
      output: {
        ok: true,
        activeAccountId: state.activeAccountId,
        liveAuthPresent: state.liveAuthPresent,
        accounts: state.accounts.map((a) => toAccountView(a, state.activeAccountId))
      }
    }
  }

  if (command === 'live') {
    const state = service.listAccounts()
    const current = state.accounts.find((a) => a.id === state.activeAccountId) ?? null
    return {
      exitCode: 0,
      output: {
        ok: true,
        activeAccountId: state.activeAccountId,
        liveAuthPresent: state.liveAuthPresent,
        account: current ? toAccountView(current, state.activeAccountId) : null
      }
    }
  }

  if (command === 'refresh') {
    const target = args[1]
    if (target && !target.startsWith('--')) {
      const updated = await service.refreshOne(target)
      const state = service.listAccounts()
      return {
        exitCode: 0,
        output: {
          ok: true,
          account: toAccountView(updated, state.activeAccountId)
        }
      }
    }
    await service.refreshAll()
    const state = service.listAccounts()
    return {
      exitCode: 0,
      output: {
        ok: true,
        activeAccountId: state.activeAccountId,
        accounts: state.accounts.map((a) => toAccountView(a, state.activeAccountId))
      }
    }
  }

  if (command === 'switch') {
    const query = args[1]
    if (!query) {
      return { exitCode: 1, output: { ok: false, error: 'Usage: --cli switch <accountId|email|nickname>' } }
    }
    const state = service.listAccounts()
    const target = findAccountBySelector(state.accounts, { query })
    if (!target) {
      return { exitCode: 1, output: { ok: false, error: 'Account not found' } }
    }
    const result = await service.switchAccount(target.id)
    const after = service.listAccounts()
    return {
      exitCode: result.success ? 0 : 1,
      output: {
        ok: result.success,
        result,
        account: toAccountView(target, after.activeAccountId)
      }
    }
  }

  if (command === 'switch-best') {
    const shouldRefresh = args.includes('--refresh')
    const excludeCurrent = args.includes('--exclude-current')
    if (shouldRefresh) {
      await service.refreshAll()
    }
    const state = service.listAccounts()
    const best = pickBestAccount(state.accounts, state.activeAccountId, excludeCurrent)
    if (!best) {
      return { exitCode: 1, output: { ok: false, error: 'No available account with remaining quota' } }
    }
    const result = await service.switchAccount(best.id)
    const after = service.listAccounts()
    return {
      exitCode: result.success ? 0 : 1,
      output: {
        ok: result.success,
        result,
        account: toAccountView(best, after.activeAccountId)
      }
    }
  }

  return {
    exitCode: 1,
    output: {
      ok: false,
      error: `Unknown command: ${command}`,
      commands: ['list', 'live', 'refresh [accountId]', 'switch <id|email|nickname>', 'switch-best [--refresh] [--exclude-current]']
    }
  }
}
