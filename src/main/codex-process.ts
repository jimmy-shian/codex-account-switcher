import { execFile, execFileSync, spawn } from 'child_process'
import fs from 'fs'
import { promisify } from 'util'

const execFileAsync = promisify(execFile)
import type {
  CodexLaunchResult,
  CodexPathSnapshot,
  CodexProcessInfo,
  CodexRestartResult,
  CodexStopResult,
  CodexTerminal
} from '@shared/types'
import {
  getCodexExePathOverride,
  getCodexStopGraceMs,
  getCodexTerminal,
  getCodexWorkDir,
  getCodexWorkDirOverride
} from './settings'
import { resolveCodexAppxPackageId, resolveCodexExecutable } from './paths'
import { abortableDelay } from './codex-action-controller'

/** 執行中與 codex 相關的程序名，包含官方桌面版主程式與背景程序 */
const CODEX_PROCESS_NAMES = new Set([
  'codex.exe',
  'codex-cua.exe',
  'codex-computer-use-swift.exe',
  'chatgpt.exe'
])

function runCommand(
  command: string,
  args: string[],
  timeoutMs: number
): { ok: boolean; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(command, args, {
      encoding: 'utf8',
      windowsHide: true,
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    return { ok: true, stdout, stderr: '' }
  } catch (e) {
    const err = e as { stdout?: unknown; stderr?: unknown; message?: unknown }
    return {
      ok: false,
      stdout: typeof err.stdout === 'string' ? err.stdout : '',
      stderr: typeof err.stderr === 'string' ? err.stderr : String(err.message ?? e)
    }
  }
}

/**
 * 非阻塞版本：同 runCommand 但走 async execFile，不凍結主線程事件循環。
 * 程序列表輪詢走這條路，避免 resize / minimize 時視窗無回應白屏。
 */
async function runCommandAsync(
  command: string,
  args: string[],
  timeoutMs: number
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const { stdout } = await execFileAsync(command, args, {
      encoding: 'utf8',
      windowsHide: true,
      timeout: timeoutMs
    })
    return { ok: true, stdout: stdout as string, stderr: '' }
  } catch (e) {
    const err = e as { stdout?: unknown; stderr?: unknown; message?: unknown }
    return {
      ok: false,
      stdout: typeof err.stdout === 'string' ? err.stdout : '',
      stderr: typeof err.stderr === 'string' ? err.stderr : String(err.message ?? e)
    }
  }
}

function parseTasklistCsv(stdout: string, seenPids: Set<number>): CodexProcessInfo[] {
  const processes: CodexProcessInfo[] = []
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('"')) continue
    const fields = trimmed.split('","').map((f) => f.replace(/^"|"$/g, ''))
    const pid = Number(fields[1])
    if (!Number.isFinite(pid) || pid <= 0 || seenPids.has(pid)) continue
    seenPids.add(pid)
    processes.push({ pid, name: fields[0], exePath: '' })
  }
  return processes
}

/** 用 tasklist 列出 codex 與桌面版相關程序（非阻塞並行版） */
async function listViaTasklistAsync(): Promise<CodexProcessInfo[]> {
  const seenPids = new Set<number>()
  const results = await Promise.all(
    ['codex.exe', 'ChatGPT.exe', 'codex-computer-use-swift.exe'].map((imageName) =>
      runCommandAsync('tasklist.exe', ['/FO', 'CSV', '/NH', '/FI', `IMAGENAME eq ${imageName}`], 5000)
    )
  )
  const processes: CodexProcessInfo[] = []
  for (const result of results) {
    if (!result.ok) continue
    processes.push(...parseTasklistCsv(result.stdout, seenPids))
  }
  return processes
}

export function parseProcessPathsJson(stdout: string): Map<number, string> {
  const pathByPid = new Map<number, string>()
  const trimmed = stdout.trim()
  if (!trimmed) return pathByPid
  try {
    const parsed = JSON.parse(trimmed) as unknown
    const rows = Array.isArray(parsed) ? parsed : [parsed]
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue
      const item = row as { ProcessId?: unknown; ExecutablePath?: unknown }
      const pid = Number(item.ProcessId)
      const exePath = typeof item.ExecutablePath === 'string' ? item.ExecutablePath.trim() : ''
      if (Number.isFinite(pid) && pid > 0 && exePath) {
        pathByPid.set(pid, exePath)
      }
    }
  } catch {
    return pathByPid
  }
  return pathByPid
}

const exePathByPidCache = new Map<number, { name: string; exePath: string }>()

async function fillExePathsAsync(processes: CodexProcessInfo[]): Promise<CodexProcessInfo[]> {
  if (processes.length === 0) {
    exePathByPidCache.clear()
    return processes
  }
  const activePids = new Set(processes.map((p) => p.pid))
  for (const pid of exePathByPidCache.keys()) {
    if (!activePids.has(pid)) exePathByPidCache.delete(pid)
  }

  let hasUncached = false
  for (const p of processes) {
    const cached = exePathByPidCache.get(p.pid)
    if (!cached || cached.name !== p.name.toLowerCase()) {
      hasUncached = true
      break
    }
  }

  if (hasUncached) {
    const result = await runCommandAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-Command',
        "Get-CimInstance Win32_Process -Filter \"Name='codex.exe' OR Name='ChatGPT.exe' OR Name='codex-computer-use-swift.exe'\" | Select-Object ProcessId, ExecutablePath | ConvertTo-Json -Compress"
      ],
      6000
    )
    if (result.ok) {
      const pathByPid = parseProcessPathsJson(result.stdout)
      for (const p of processes) {
        const lowerName = p.name.toLowerCase()
        const resolved = pathByPid.get(p.pid) ?? ''
        exePathByPidCache.set(p.pid, { name: lowerName, exePath: resolved })
      }
    }
  }

  return processes.map((p) => {
    const cached = exePathByPidCache.get(p.pid)
    return cached && cached.name === p.name.toLowerCase() && cached.exePath
      ? { ...p, exePath: cached.exePath }
      : p
  })
}

async function listCodexProcessesUncached(): Promise<CodexProcessInfo[]> {
  const rawList = await listViaTasklistAsync()
  const filtered = rawList.filter((p) => CODEX_PROCESS_NAMES.has(p.name.toLowerCase()))
  const filled = await fillExePathsAsync(filtered)
  return filled.filter((p) => {
    if (p.name.toLowerCase() === 'chatgpt.exe') {
      return !p.exePath || /windowsapps[\\/]+openai\.codex/i.test(p.exePath)
    }
    return true
  })
}

// 程序列表快取 + 單飛：renderer 每幾秒輪詢一次，合併併發請求並在 TTL 內直接回快取，
// 避免重複 spawn tasklist/wmic 拖慢主進程。
const LIST_CACHE_TTL_MS = 5000
let listCache: { at: number; data: CodexProcessInfo[] } | null = null
let listInFlight: Promise<CodexProcessInfo[]> | null = null

function invalidateListCache(): void {
  listCache = null
  exePathByPidCache.clear()
}

/** 目前執行中的 codex 程序（過濾非 Codex 相關的 ChatGPT 程序） */
export async function listCodexProcesses(): Promise<CodexProcessInfo[]> {
  const now = Date.now()
  if (listCache && now - listCache.at < LIST_CACHE_TTL_MS) return listCache.data
  if (listInFlight) return listInFlight
  listInFlight = listCodexProcessesUncached()
    .then((data) => {
      listCache = { at: Date.now(), data }
      return data
    })
    .finally(() => {
      listInFlight = null
    })
  return listInFlight
}

/** 同步舊版保留給極少數同步呼叫端；高頻輪詢請用 async listCodexProcesses */
export function listCodexProcessesSync(): CodexProcessInfo[] {
  if (listCache) return listCache.data
  return []
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 關閉所有 codex 程序與桌面應用程式。
 * 1. 先嘗試溫和關閉（若有指定 graceMs），並在進程全部退出時提早結束等待。
 * 2. 若有殘留進程，以 taskkill /F 強制結束相關進程與映像檔。
 * 3. 關鍵輪詢確認（Wait-until-dead）：循環等待直到所有進程徹底退出，避免過早判定完成。
 * 4. 退出後留給作業系統 500ms 冷卻緩衝期，確保 AppX 生命週期與 SingleInstance 互斥鎖完全釋放。
 */
export type CodexStopScope = 'all' | 'desktop'

export function isDesktopCodexProcess(proc: CodexProcessInfo): boolean {
  const name = proc.name.toLowerCase()
  if (name === 'chatgpt.exe') return true
  if (proc.exePath && /windowsapps[\\/]+openai\.codex/i.test(proc.exePath)) return true
  return false
}

export async function hasVisibleDesktopWindow(processes?: CodexProcessInfo[]): Promise<boolean> {
  if (process.platform !== 'win32') return false
  const list = processes ?? (await listCodexProcesses())
  const desktopPids = list
    .filter((p) => p.name.toLowerCase() === 'chatgpt.exe' && Number.isInteger(p.pid) && p.pid > 0)
    .map((p) => p.pid)
  if (desktopPids.length === 0) return false
  const cmd = `if (Get-Process -Id @(${desktopPids.join(',')}) -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 }) { 'VISIBLE' }`
  const result = await runCommandAsync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', cmd],
    4000
  )
  return result.ok && result.stdout.includes('VISIBLE')
}

export async function stopCodexProcesses(
  graceMs = getCodexStopGraceMs(),
  signal?: AbortSignal,
  scope: CodexStopScope = 'all'
): Promise<CodexStopResult> {
  if (signal?.aborted) return { stopped: [], remaining: [], cancelled: true }
  const listed = await listCodexProcesses()
  const before = scope === 'desktop' ? listed.filter(isDesktopCodexProcess) : listed
  if (signal?.aborted) return { stopped: [], remaining: [], cancelled: true }
  if (before.length === 0) return { stopped: [], remaining: [] }

  invalidateListCache()

  const waitLimit = Math.max(0, Math.min(10000, graceMs))
  if (waitLimit > 0) {
    await Promise.all(
      before.map((p) => runCommandAsync('taskkill.exe', ['/PID', String(p.pid), '/T'], 3000))
    )

    const graceStart = Date.now()
    while (Date.now() - graceStart < waitLimit) {
      if (!(await abortableDelay(150, signal))) {
        return { stopped: [], remaining: [], cancelled: true }
      }
      if (before.every((p) => !isProcessAlive(p.pid))) {
        break
      }
    }
  }

  if (signal?.aborted) return { stopped: [], remaining: [], cancelled: true }

  const forceKillImages =
    scope === 'desktop'
      ? [runCommandAsync('taskkill.exe', ['/F', '/IM', 'ChatGPT.exe', '/T'], 4000)]
      : [
          runCommandAsync('taskkill.exe', ['/F', '/IM', 'ChatGPT.exe', '/T'], 4000),
          runCommandAsync('taskkill.exe', ['/F', '/IM', 'codex.exe', '/T'], 4000),
          runCommandAsync('taskkill.exe', ['/F', '/IM', 'codex-computer-use-swift.exe', '/T'], 4000)
        ]

  const stillAlive = before.filter((p) => isProcessAlive(p.pid))
  if (stillAlive.length > 0 || waitLimit === 0) {
    if (stillAlive.length > 0) {
      await Promise.all(
        stillAlive.map((p) => runCommandAsync('taskkill.exe', ['/F', '/PID', String(p.pid), '/T'], 4000))
      )
    }
    if (signal?.aborted) return { stopped: [], remaining: [], cancelled: true }
    await Promise.all(forceKillImages)
  }

  const pollDeadline = Date.now() + 6000
  let retryKillSent = false
  while (Date.now() < pollDeadline) {
    if (signal?.aborted) return { stopped: [], remaining: [], cancelled: true }
    const hasAlivePid = before.some((p) => isProcessAlive(p.pid))
    if (!hasAlivePid) {
      const rawRemaining = await listViaTasklistAsync()
      const scopedRemaining = scope === 'desktop' ? rawRemaining.filter((p) => p.name.toLowerCase() === 'chatgpt.exe') : rawRemaining
      if (scopedRemaining.length === 0) {
        break
      }
    }
    if (!retryKillSent && Date.now() - (pollDeadline - 6000) > 2500) {
      retryKillSent = true
      await Promise.all(
        scope === 'desktop'
          ? [runCommandAsync('taskkill.exe', ['/F', '/IM', 'ChatGPT.exe', '/T'], 4000)]
          : [
              runCommandAsync('taskkill.exe', ['/F', '/IM', 'ChatGPT.exe', '/T'], 4000),
              runCommandAsync('taskkill.exe', ['/F', '/IM', 'codex.exe', '/T'], 4000)
            ]
      )
    }
    if (!(await abortableDelay(200, signal))) {
      return { stopped: [], remaining: [], cancelled: true }
    }
  }

  if (!(await abortableDelay(500, signal))) {
    return { stopped: [], remaining: [], cancelled: true }
  }
  invalidateListCache()

  const stopped: CodexProcessInfo[] = []
  const remaining: number[] = []
  for (const p of before) {
    if (isProcessAlive(p.pid)) remaining.push(p.pid)
    else stopped.push(p)
  }
  return { stopped, remaining }
}

let terminalCache: { at: number; value: CodexTerminal } | null = null
const TERMINAL_CACHE_TTL_MS = 60_000

function resolveTerminal(): CodexTerminal {
  const configured = getCodexTerminal()
  if (configured !== 'auto') return configured
  if (process.platform !== 'win32') return 'none'
  const now = Date.now()
  if (terminalCache && now - terminalCache.at < TERMINAL_CACHE_TTL_MS) return terminalCache.value
  const wt = runCommand('where.exe', ['wt.exe'], 4000)
  const value: CodexTerminal = wt.ok ? 'wt' : 'cmd'
  terminalCache = { at: now, value }
  return value
}

function spawnDetached(command: string, args: string[], cwd: string): number | null {
  try {
    const child = spawn(command, args, {
      cwd,
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
      shell: false
    })
    child.unref()
    return child.pid ?? null
  } catch {
    return null
  }
}

/** 啟動 codex；優先支援官方桌面版應用，其次透過終端機執行 CLI */
export function launchCodex(): CodexLaunchResult {
  const override = getCodexExePathOverride()
  const appxId = !override ? resolveCodexAppxPackageId() : null

  // 若使用者未自訂 CLI 路徑，且系統安裝了官方桌面版應用，優先啟動官方桌面應用
  if (appxId) {
    const pid = spawnDetached('cmd.exe', ['/c', 'start', '', `shell:AppsFolder\\${appxId}`], process.cwd())
    return {
      launched: pid != null,
      via: 'appx',
      exePath: appxId,
      workDir: process.cwd(),
      pid,
      message: pid != null ? '已启动 Codex' : '启动失败'
    }
  }

  const exePath = override || resolveCodexExecutable()
  const workDir = getCodexWorkDir()
  const cwd = fs.existsSync(workDir) ? workDir : process.cwd()

  if (!exePath) {
    return {
      launched: false,
      via: null,
      exePath: '',
      workDir: cwd,
      pid: null,
      message: '找不到 codex 执行档'
    }
  }

  const terminal = resolveTerminal()
  const isBatch = /\.(cmd|bat)$/i.test(exePath)
  const commandLine = isBatch ? `"${exePath}"` : `"${exePath}"`

  if (terminal === 'wt') {
    const args = ['new-tab', '--title', 'Codex', '-d', cwd, 'cmd.exe', '/k', commandLine]
    const pid = spawnDetached('wt.exe', args, cwd)
    return {
      launched: pid != null,
      via: 'wt',
      exePath,
      workDir: cwd,
      pid,
      message: pid != null ? '已启动 codex' : '启动失败'
    }
  }

  if (terminal === 'cmd') {
    // start 會另開主控台視窗，視窗關閉時 codex 一併結束
    const pid = spawnDetached('cmd.exe', ['/c', 'start', '"Codex"', 'cmd.exe', '/k', commandLine], cwd)
    return {
      launched: pid != null,
      via: 'cmd',
      exePath,
      workDir: cwd,
      pid,
      message: pid != null ? '已启动 codex' : '启动失败'
    }
  }

  // none：直接執行，需要 .cmd/.bat 時以 shell 執行
  const pid = isBatch
    ? spawnDetached('cmd.exe', ['/c', commandLine], cwd)
    : spawnDetached(exePath, [], cwd)
  return {
    launched: pid != null,
    via: 'none',
    exePath,
    workDir: cwd,
    pid,
    message: pid != null ? '已启动 codex' : 'codex 启动失败'
  }
}

/** 一鍵關閉再啟動 codex，讓切換帳號後能在同一介面繼續用 */
export async function restartCodex(
  signal?: AbortSignal,
  scope: CodexStopScope = 'all'
): Promise<CodexRestartResult> {
  if (signal?.aborted) {
    return {
      launched: false,
      cancelled: true,
      via: null,
      exePath: '',
      workDir: '',
      pid: null,
      message: '已取消',
      stopped: [],
      remaining: []
    }
  }

  const { stopped, remaining, cancelled } = await stopCodexProcesses(getCodexStopGraceMs(), signal, scope)

  if (cancelled || signal?.aborted) {
    return {
      launched: false,
      cancelled: true,
      via: null,
      exePath: '',
      workDir: '',
      pid: null,
      message: '已取消',
      stopped,
      remaining
    }
  }

  if (remaining.length > 0) {
    return {
      launched: false,
      via: null,
      exePath: '',
      workDir: '',
      pid: null,
      message: `关闭失败，残留 ${remaining.length}`,
      stopped,
      remaining
    }
  }

  invalidateListCache()

  if (signal?.aborted) {
    return {
      launched: false,
      cancelled: true,
      via: null,
      exePath: '',
      workDir: '',
      pid: null,
      message: '已取消',
      stopped,
      remaining
    }
  }

  const launched = launchCodex()
  if (!launched.launched) {
    return { ...launched, stopped, remaining }
  }

  await abortableDelay(600, signal)
  invalidateListCache()

  return {
    ...launched,
    message: '已重启 Codex',
    stopped,
    remaining
  }
}

/** 只啟動，不關閉現有程序 */
export function startCodex(): CodexLaunchResult {
  return launchCodex()
}

/**
 * 開啟或呼叫 Codex / GPT 視窗（切換至前台）。
 * 1. 若目前有官方桌面版應用 (AppX)，直接透過 shell:AppsFolder 呼叫/喚醒（Windows 會將執行中視窗帶至最前台；若未執行則啟動）。
 * 2. 若為自訂 CLI 或其他執行檔，且已在執行中，嘗試透過 AppActivate 將視窗切至前台；若尚未執行則啟動。
 */
export interface OpenCodexWindowDeps {
  getOverride?: () => string
  resolveAppxId?: () => string | null
  listRunning?: () => Promise<CodexProcessInfo[]>
  focusWindowByPids?: (pids: number[], allowTitleFallback?: boolean) => Promise<boolean>
  launch?: () => CodexLaunchResult
}

async function tryFocusWindowByPids(pids: number[], allowTitleFallback = false): Promise<boolean> {
  const safePids = pids.filter((id) => Number.isInteger(id) && id > 0)
  if (safePids.length === 0) return false
  const pidList = safePids.join(',')
  const parts = [
    `$pids = @(${pidList})`,
    '$target = Get-Process -Id $pids -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1',
    'if ($target) {',
    "  Add-Type -Namespace Win32Focus -Name Native -MemberDefinition '[DllImport(\"user32.dll\")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow); [DllImport(\"user32.dll\")] public static extern bool IsIconic(IntPtr hWnd); [DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr hWnd);'",
    '  $h = $target.MainWindowHandle',
    '  if ([Win32Focus.Native]::IsIconic($h)) { [void][Win32Focus.Native]::ShowWindowAsync($h, 9) }',
    '  [void][Win32Focus.Native]::SetForegroundWindow($h)',
    '  $w = New-Object -ComObject WScript.Shell',
    '  [void]$w.AppActivate($target.Id)',
    "  Write-Output 'FOCUSED'",
    '}'
  ]
  if (allowTitleFallback) {
    parts.push(
      "else { $w = New-Object -ComObject WScript.Shell; if ($w.AppActivate('Codex') -or $w.AppActivate('ChatGPT')) { Write-Output 'FOCUSED' } }"
    )
  }
  const result = await runCommandAsync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', parts.join('; ')],
    5000
  )
  return result.ok && result.stdout.includes('FOCUSED')
}

export async function openCodexWindow(deps: OpenCodexWindowDeps = {}): Promise<CodexLaunchResult> {
  const override = (deps.getOverride ?? getCodexExePathOverride)()
  const appxId = !override ? (deps.resolveAppxId ?? resolveCodexAppxPackageId)() : null
  const listRunning = deps.listRunning ?? listCodexProcessesUncached
  const focusWindowByPids = deps.focusWindowByPids ?? tryFocusWindowByPids
  const launch = deps.launch ?? launchCodex

  if (appxId) {
    const running = await listRunning()
    const desktopPids = running
      .filter((p) => p.name.toLowerCase() === 'chatgpt.exe')
      .map((p) => p.pid)
    if (desktopPids.length > 0 && (await focusWindowByPids(desktopPids, false))) {
      return {
        launched: true,
        via: 'appx',
        exePath: appxId,
        workDir: process.cwd(),
        pid: desktopPids[0],
        message: '已呼叫 GPT 窗口'
      }
    }
    return launch()
  }

  const running = await listRunning()
  if (running.length > 0) {
    await focusWindowByPids(
      running.map((p) => p.pid),
      true
    )
    return {
      launched: true,
      via: null,
      exePath: override || '',
      workDir: getCodexWorkDir(),
      pid: running[0].pid,
      message: '已呼叫 GPT 窗口'
    }
  }

  return launch()
}

/** 一次回傳自訂值與自動偵測結果，讓 UI 直接顯示目前實際使用的路徑 */
export function getCodexPathSnapshot(): CodexPathSnapshot {
  const workDirOverride = getCodexWorkDirOverride()
  const override = getCodexExePathOverride()
  const resolved = override || resolveCodexExecutable() || (resolveCodexAppxPackageId() ? '官方桌面应用 (Desktop App)' : '')
  return {
    codexExePathOverride: override,
    codexExePathResolved: resolved,
    codexWorkDir: getCodexWorkDir(),
    codexWorkDirOverride: workDirOverride,
    codexTerminal: getCodexTerminal(),
    codexStopGraceMs: getCodexStopGraceMs()
  }
}


