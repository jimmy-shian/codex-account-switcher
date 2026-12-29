import type { CodexRestartResult, SavedAccount, SwitchResult } from '@shared/types'

export interface LocalApiAccountService {
  listAccounts(): {
    accounts: SavedAccount[]
    activeAccountId: string | null
    liveAuthPresent: boolean
  }
  switchAccount(accountId: string): Promise<SwitchResult>
  refreshOne(accountId: string): Promise<SavedAccount>
  refreshAll(): Promise<SavedAccount[]>
  restartCodex?: () => Promise<CodexRestartResult>
}

export interface LocalApiAccountView {
  id: string
  email: string
  nickname: string
  planType: string | null
  workspaceId?: string | null
  workspaceName?: string | null
  status: SavedAccount['status']
  isActive: boolean
  lastRefreshedAt: string | null
  remainingPercent: number | null
  lastQuotaSnapshot: SavedAccount['lastQuotaSnapshot']
}

export function computeRemainingPercent(account: SavedAccount): number | null {
  const snapshot = account.lastQuotaSnapshot
  if (!snapshot) return null
  let minRemaining: number | null = null
  for (const w of [snapshot.primary, snapshot.secondary]) {
    if (w?.usedPercent == null) continue
    const remaining = Math.max(0, Math.min(100, 100 - w.usedPercent))
    if (minRemaining == null || remaining < minRemaining) minRemaining = remaining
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
    workspaceName: account.workspaceName ?? null,
    status: account.status,
    isActive: account.id === activeAccountId,
    lastRefreshedAt: account.lastRefreshedAt,
    remainingPercent: computeRemainingPercent(account),
    lastQuotaSnapshot: account.lastQuotaSnapshot
  }
}

export function findAccountBySelector(
  accounts: SavedAccount[],
  selector: { accountId?: string; workspaceId?: string; email?: string; nickname?: string; query?: string }
): SavedAccount | undefined {
  const id = selector.accountId?.trim()
  if (id) {
    const hit = accounts.find((a) => a.id === id)
    if (hit) return hit
  }
  const workspaceId = selector.workspaceId?.trim().toLowerCase()
  if (workspaceId) {
    const hit = accounts.find((a) => (a.workspaceId ?? '').toLowerCase() === workspaceId)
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
      accounts.find((a) => (a.workspaceId ?? '').toLowerCase() === lower) ??
      accounts.find((a) => a.email.toLowerCase() === lower) ??
      accounts.find((a) => a.nickname.toLowerCase() === lower)
    )
  }
  return undefined
}

function resolveUniqueSwitchTarget(
  accounts: SavedAccount[],
  query: string
): { target: SavedAccount | null; ambiguous: SavedAccount[] } {
  const trimmed = query.trim()
  const lower = trimmed.toLowerCase()
  const byId = accounts.find((a) => a.id === trimmed)
  if (byId) return { target: byId, ambiguous: [] }
  const byWorkspace = accounts.filter((a) => (a.workspaceId ?? '').toLowerCase() === lower)
  if (byWorkspace.length === 1) return { target: byWorkspace[0], ambiguous: [] }
  if (byWorkspace.length > 1) return { target: null, ambiguous: byWorkspace }
  const byEmail = accounts.filter((a) => a.email.toLowerCase() === lower)
  if (byEmail.length === 1) return { target: byEmail[0], ambiguous: [] }
  if (byEmail.length > 1) return { target: null, ambiguous: byEmail }
  const byNickname = accounts.filter((a) => a.nickname.toLowerCase() === lower)
  if (byNickname.length === 1) return { target: byNickname[0], ambiguous: [] }
  if (byNickname.length > 1) return { target: null, ambiguous: byNickname }
  return { target: null, ambiguous: [] }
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
    '本機已安裝 Codex 帳號切換器，請直接透過無視窗 CLI 指令管理與切換 Codex / GPT 帳號。所有指令皆輸出純 JSON 並直接結束，不需開啟視窗。',
    '',
    '【執行方式（Windows 必看）】',
    `- PowerShell 必須加 & 與 | Out-String 以確保同步取回 JSON：& ${quotedExe} --cli list | Out-String`,
    `- CMD / Bash 直接執行：${quotedExe} --cli list`,
    '',
    '【可用指令】',
    '1. 列出全部帳號、方案、Workspace 與剩餘額度：',
    `${quotedExe} --cli list`,
    '',
    '2. 查看目前啟用中帳號（對應 ~/.codex/auth.json）：',
    `${quotedExe} --cli live`,
    '',
    '3. 重新整理額度（省略參數刷新全部，或指定 accountId 刷新單一帳號）：',
    `${quotedExe} --cli refresh`,
    `${quotedExe} --cli refresh <accountId>`,
    '',
    '4. 切換至指定帳號（優先用 id 或 workspaceId，避免同信箱多 Workspace 衝突；可選 --restart 重啟 Codex）：',
    `${quotedExe} --cli switch <accountId|workspaceId|email|nickname> [--restart]`,
    '',
    '5. 自動切換至剩餘額度最高的可用帳號（無縫切號首選；可加 --refresh 先刷新、--exclude-current 排除目前帳號、--restart 重啟 Codex）：',
    `${quotedExe} --cli switch-best --refresh --exclude-current`,
    '',
    '6. 單獨重啟 Codex：',
    `${quotedExe} --cli restart`,
    '',
    '【回傳格式與欄位】',
    '- 頂層皆含 ok (boolean)；失敗時讀取 error、result.warning 或 matches。',
    '- 帳號物件欄位：id、email、nickname、planType、workspaceId、workspaceName、status（僅 ok 可用；unauthorized / snapshot_corrupt 需使用者於介面重登）、isActive、remainingPercent（5h/7d 取最低剩餘百分比）、lastQuotaSnapshot。',
    '',
    '【AI 無縫切換流程】',
    '1. 遇到額度耗盡、限流或需切到最高額度帳號時，直接執行 --cli switch-best --refresh --exclude-current。',
    '2. 若使用者指定特定信箱、方案或 Workspace，先執行 --cli list 取得唯一 id，再執行 --cli switch <id>。',
    '3. 切換會原子寫入 ~/.codex/auth.json（舊 auth.json.bak.* 自動只保留最新 5 份）、對齊 Workspace 憑證，並依方案（付費／免費）同步更新 ~/.codex/config.toml 的 model 與 model_reasoning_effort（需於設定開啟「模型預設」）。',
    '4. 新啟動的 Codex CLI 指令會直接讀取新帳號與模型設定；若你是外部 Agent 且需立即套用至可見的 Codex 桌面版視窗，才加上 --restart（僅重啟桌面版，不影響獨立 CLI）。若你正於 Codex 桌面版內部執行，切勿加 --restart 以免中斷自身工作階段。',
    '5. 桌面版常駐時本機會即時監控 ~/.codex/sessions 的 usage_limit_exceeded 與 100% 用量訊號，自動依「付費優先、FREE 30 天額度 <= 48h 提權」切換並支援 5h 自動預熱。',
    '6. 執行後驗證 ok === true，再向使用者回報切換後的 email、planType、workspaceName 與 remainingPercent；若 ok === false，直接回報失敗原因，不要重複盲試。'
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
    const query = args.slice(1).find((arg) => !arg.startsWith('--'))
    const shouldRestart = args.includes('--restart')
    if (!query) {
      return { exitCode: 1, output: { ok: false, error: 'Usage: --cli switch <accountId|workspaceId|email|nickname> [--restart]' } }
    }
    const state = service.listAccounts()
    const { target, ambiguous } = resolveUniqueSwitchTarget(state.accounts, query)
    if (ambiguous.length > 0) {
      return {
        exitCode: 1,
        output: {
          ok: false,
          error: 'Multiple accounts match selector; specify account id or workspaceId',
          matches: ambiguous.map((a) => toAccountView(a, state.activeAccountId))
        }
      }
    }
    if (!target) {
      return { exitCode: 1, output: { ok: false, error: 'Account not found' } }
    }
    const result = await service.switchAccount(target.id)
    const after = service.listAccounts()
    const restarted = result.success && shouldRestart && service.restartCodex ? await service.restartCodex() : undefined
    const ok = result.success && (restarted ? restarted.launched : true)
    return {
      exitCode: ok ? 0 : 1,
      output: {
        ok,
        result,
        ...(restarted ? { restart: restarted } : {}),
        account: toAccountView(target, after.activeAccountId)
      }
    }
  }

  if (command === 'switch-best') {
    const shouldRefresh = args.includes('--refresh')
    const excludeCurrent = args.includes('--exclude-current')
    const shouldRestart = args.includes('--restart')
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
    const restarted = result.success && shouldRestart && service.restartCodex ? await service.restartCodex() : undefined
    const ok = result.success && (restarted ? restarted.launched : true)
    return {
      exitCode: ok ? 0 : 1,
      output: {
        ok,
        result,
        ...(restarted ? { restart: restarted } : {}),
        account: toAccountView(best, after.activeAccountId)
      }
    }
  }

  if (command === 'restart') {
    if (!service.restartCodex) {
      return { exitCode: 1, output: { ok: false, error: 'Restart is unavailable' } }
    }
    const restart = await service.restartCodex()
    return {
      exitCode: restart.launched ? 0 : 1,
      output: {
        ok: restart.launched,
        restart
      }
    }
  }

  return {
    exitCode: 1,
    output: {
      ok: false,
      error: `Unknown command: ${command}`,
      commands: [
        'list',
        'live',
        'refresh [accountId]',
        'switch <id|workspaceId|email|nickname> [--restart]',
        'switch-best [--refresh] [--exclude-current] [--restart]',
        'restart'
      ]
    }
  }
}
