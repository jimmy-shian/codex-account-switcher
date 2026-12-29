import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeTheme, Notification } from 'electron'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { AccountService } from './account-service'
import { CodexActionController } from './codex-action-controller'
import type {
  AppPage,
  AutoSwitchSettings,
  CodexLaunchResult,
  CodexProcessInfo,
  CodexRestartResult,
  ModelProfileSettings,
  PathsSnapshot,
  ResetNotificationSettings,
  SavedAccount,
  SwitchResult
} from '@shared/types'
import {
  getCodexPathSnapshot,
  hasVisibleDesktopWindow,
  isDesktopCodexProcess,
  listCodexProcesses,
  openCodexWindow,
  restartCodex,
  startCodex,
  stopCodexProcesses,
  type CodexStopScope
} from './codex-process'
import {
  getAutoSwitchSettings,
  getAutoWarmupSettings,
  getLocale,
  getModelProfileSettings,
  getProxyUrl,
  getQuotaViewMode,
  getResetNotifySettings,
  getTheme,
  isCodexTerminal,
  mainText,
  markAutoWarmupResetHandled,
  removeAutoWarmupAccount,
  setAutoSwitchSettings,
  setAutoWarmupCooldown,
  setAutoWarmupEnabled,
  setCodexExePath,
  setCodexTerminal,
  setCodexWorkDir,
  setLocale,
  setModelProfileSettings,
  setProxyUrl,
  setQuotaViewMode,
  setResetNotifySettings,
  setTheme
} from './settings'
import { applyModelPresetToCodexConfig, readModelCatalog } from './codex-config'
import {
  collectDuePaidResetAccounts,
  isAccountQuotaExhausted,
  isAutoSwitchSourcePlan,
  resolveAutoSwitchTarget
} from '@shared/auto-switch'
import {
  AUTO_WARMUP_FAILURE_COOLDOWN_SEC,
  collectDueFiveHourWarmupAccounts,
  getFiveHourWarmupReason,
  getWeeklyResetTs,
  resolveWarmupSuccessCooldown
} from '@shared/auto-warmup'
import { isUiLocale } from '@shared/i18n'
import { isFreePlanType, planBadgeText } from '@shared/quota-summary'
import { isThemeMode } from '@shared/theme'
import { isQuotaViewMode } from '@shared/types'
import { getCodexDir, invalidateCodexExeCache } from './paths'
import { createTray, destroyTray, isTrayAvailable, notifyHiddenToTray, resolveAppIcon, updateTrayLocale } from './tray'
import { buildAgentPrompt, runCliCommand, type LocalApiAccountService } from './local-api'
import { ResetNotifier } from './reset-notifier'
import { SessionQuotaWatcher } from './session-watcher'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

app.setName('codex-account-switcher')
if (process.platform === 'win32') {
  app.setAppUserModelId('com.local.codex-account-switcher')
}

const service = new AccountService()
const codexActions = new CodexActionController()

/** 縮到系統列後多久銷毀視窗進入休眠；期間內再開是瞬時的，超過後喚醒約需 1 秒 */
const HIBERNATE_DELAY_MS = 10_000
const AUTO_REFRESH_MS = 5 * 60_000
const INITIAL_REFRESH_DELAY_MS = 1500

let mainWindow: BrowserWindow | null = null
let mainWindowReady = false
let quitting = false
let hibernateTimer: NodeJS.Timeout | null = null
let autoRefreshTimer: NodeJS.Timeout | null = null
let initialRefreshTimer: NodeJS.Timeout | null = null
const TRAY_SWITCH_STALE_MS = 20_000
let pendingNavigatePage: AppPage | null = null
let traySwitching = false
let traySwitchStartedAt = 0
let cachedAccountsState: { accounts: SavedAccount[]; activeAccountId: string | null; liveAuthPresent: boolean } = {
  accounts: [],
  activeAccountId: null,
  liveAuthPresent: false
}
const AUTO_SWITCH_SIGNAL_COOLDOWN_MS = 10_000
const DUE_PAID_REFRESH_COOLDOWN_MS = 90_000
const duePaidRefreshAtMs = new Map<string, number>()
const activeTrayNotifications = new Set<Notification>()
let autoSwitchInFlight = false
let autoWarmupInFlight = false
let lastFailedAutoSwitchKey: string | null = null
let lastSwitchAtMs = 0

function getAccountsListAndCache(): {
  accounts: SavedAccount[]
  activeAccountId: string | null
  liveAuthPresent: boolean
} {
  cachedAccountsState = service.listAccounts()
  return cachedAccountsState
}

function showTrayNotice(title: string, body: string): void {
  if (!Notification.isSupported()) return
  try {
    const notice = new Notification({ title, body, icon: resolveAppIcon() })
    activeTrayNotifications.add(notice)
    notice.on('close', () => activeTrayNotifications.delete(notice))
    notice.show()
  } catch {
    return
  }
}

function applyModelPresetForAccount(accountId: string | null): void {
  if (!accountId) return
  const list = getAccountsListAndCache()
  const target = list.accounts.find((item) => item.id === accountId)
  if (!target) return
  applyModelPresetToCodexConfig(
    target.lastQuotaSnapshot?.planType ?? target.planType,
    getModelProfileSettings()
  )
}

type DesktopSwitchAction = 'none' | 'stop' | 'restart'

async function resolveDesktopSwitchAction(running?: CodexProcessInfo[]): Promise<DesktopSwitchAction> {
  const list = running ?? (await listCodexProcesses())
  if (await hasVisibleDesktopWindow(list)) return 'restart'
  return list.some(isDesktopCodexProcess) ? 'stop' : 'none'
}

function performSwitchAccount(
  accountId: string,
  desktopAction: DesktopSwitchAction,
  restartScope: CodexStopScope = 'desktop'
): Promise<SwitchResult> {
  return codexActions.runSwitch<SwitchResult>(
    accountId,
    async (signal) => {
      const result = await service.switchAccount(accountId, { signal })
      if (result.success) {
        lastSwitchAtMs = Date.now()
        applyModelPresetForAccount(accountId)
      }
      getAccountsListAndCache()
      notifyAccountsUpdated()
      if (!result.success || result.cancelled || signal.aborted) {
        return { result: signal.aborted ? { ...result, success: false, cancelled: true, warning: '已取消' } : result }
      }
      if (desktopAction === 'none') {
        return { result }
      }
      if (desktopAction === 'stop') {
        const stopResult = await stopCodexProcesses(undefined, signal, restartScope)
        if (stopResult.cancelled || signal.aborted) {
          return { result: { ...result, cancelled: true } }
        }
        return { result }
      }
      const restart = await restartCodex(signal, restartScope)
      return {
        result: { ...result, restart, cancelled: restart.cancelled },
        launched: restart.launched
      }
    },
    {
      onDuplicate: () => ({
        success: false,
        throttled: true,
        activeAccountId: cachedAccountsState.activeAccountId,
        backupPath: null,
        warning: '切换进行中'
      }),
      onCancelled: () => ({
        success: false,
        cancelled: true,
        activeAccountId: cachedAccountsState.activeAccountId,
        backupPath: null,
        warning: '已取消'
      })
    }
  )
}

function buildBlockedLaunch(message: string, flags: { cancelled?: boolean; throttled?: boolean }): CodexLaunchResult {
  return {
    launched: false,
    via: null,
    exePath: '',
    workDir: '',
    pid: null,
    message,
    ...flags
  }
}

function buildBlockedRestart(message: string, flags: { cancelled?: boolean; throttled?: boolean }): CodexRestartResult {
  return {
    ...buildBlockedLaunch(message, flags),
    stopped: [],
    remaining: []
  }
}

function emitForegroundNotice(text: string): void {
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
    mainWindow.webContents.send('reset:notice', text)
  }
}

function isServiceWarmupBusy(): boolean {
  return typeof service.isWarmupInProgress === 'function' ? service.isWarmupInProgress() : false
}

async function maybeAutoWarmupFiveHour(nowSec = Math.floor(Date.now() / 1000)): Promise<boolean> {
  if (
    autoWarmupInFlight ||
    autoSwitchInFlight ||
    service.isLoginInProgress() ||
    isServiceWarmupBusy() ||
    codexActions.isBusy()
  ) {
    return false
  }
  const settings = getAutoWarmupSettings()
  if (!settings.enabled) return false
  const list = getAccountsListAndCache()
  const due = collectDueFiveHourWarmupAccounts(list.accounts, settings, nowSec)
  if (due.length === 0) return false

  autoWarmupInFlight = true
  let warmed = 0
  let failed = 0
  try {
    for (const item of due) {
      if (!getAutoWarmupSettings().enabled || service.isLoginInProgress() || codexActions.isBusy()) break
      const attemptNowSec = Math.floor(Date.now() / 1000)
      try {
        const refreshed = await service.refreshOne(item.account.id)
        const latestSettings = getAutoWarmupSettings()
        if (!latestSettings.enabled || service.isLoginInProgress() || codexActions.isBusy()) break
        const checkNowSec = Math.floor(Date.now() / 1000)
        const stillNeeded = getFiveHourWarmupReason(refreshed, latestSettings, checkNowSec)
        if (!stillNeeded) {
          if (item.reason === 'expired' && item.resetsAt != null) {
            markAutoWarmupResetHandled(item.account.id, item.resetsAt)
          }
          continue
        }
        setAutoWarmupCooldown(
          item.account.id,
          checkNowSec + AUTO_WARMUP_FAILURE_COOLDOWN_SEC,
          stillNeeded.weeklyResetAt
        )
        const result = await service.warmupOne(item.account.id)
        const doneSec = Math.floor(Date.now() / 1000)
        const doneWeeklyResetAt = getWeeklyResetTs(result.account) ?? stillNeeded.weeklyResetAt
        if (result.mode === 'warmed') {
          if (stillNeeded.reason === 'expired' && stillNeeded.resetsAt != null) {
            markAutoWarmupResetHandled(item.account.id, stillNeeded.resetsAt)
          } else if (item.reason === 'expired' && item.resetsAt != null) {
            markAutoWarmupResetHandled(item.account.id, item.resetsAt)
          }
          setAutoWarmupCooldown(
            item.account.id,
            resolveWarmupSuccessCooldown(result.account, doneSec),
            doneWeeklyResetAt
          )
          warmed += 1
        } else {
          setAutoWarmupCooldown(
            item.account.id,
            doneSec + AUTO_WARMUP_FAILURE_COOLDOWN_SEC,
            doneWeeklyResetAt
          )
          failed += 1
        }
      } catch {
        const failSec = Math.floor(Date.now() / 1000)
        setAutoWarmupCooldown(
          item.account.id,
          Math.max(attemptNowSec, failSec) + AUTO_WARMUP_FAILURE_COOLDOWN_SEC,
          item.weeklyResetAt
        )
        failed += 1
      }
    }
    notifyAccountsUpdated()
    resetNotifier.checkNow()
    if (warmed > 0 || failed > 0) {
      const title = mainText('5h 自动预热')
      const body = mainText(
        failed > 0 ? `成功 ${warmed}，失败 ${failed}` : `已预热 ${warmed} 个`
      )
      showTrayNotice(title, body)
      emitForegroundNotice(`${title} · ${body}`)
    }
    return warmed > 0 || failed > 0
  } finally {
    autoWarmupInFlight = false
  }
}

async function maybeRefreshDuePaidAccountsAndSwitch(nowSec: number): Promise<void> {
  if (
    autoSwitchInFlight ||
    autoWarmupInFlight ||
    service.isLoginInProgress() ||
    isServiceWarmupBusy() ||
    codexActions.isBusy()
  ) {
    return
  }
  const settings = getAutoSwitchSettings()
  if (!settings.enabled || !settings.includeFree) return
  const list = getAccountsListAndCache()
  const active = list.accounts.find((item) => item.id === list.activeAccountId)
  if (!active || !isFreePlanType(active.lastQuotaSnapshot?.planType ?? active.planType)) return

  const nowMs = Date.now()
  const duePaid = collectDuePaidResetAccounts(list.accounts, nowSec).filter((acc) => {
    const lastAt = duePaidRefreshAtMs.get(acc.id) ?? 0
    return nowMs - lastAt >= DUE_PAID_REFRESH_COOLDOWN_MS
  })
  if (duePaid.length > 0) {
    for (const acc of duePaid) {
      duePaidRefreshAtMs.set(acc.id, Date.now())
      try {
        await service.refreshOne(acc.id)
      } catch {
        continue
      }
    }
    notifyAccountsUpdated()
  }
  await maybeAutoSwitchAccount()
}

async function runPostRefreshAutomation(): Promise<void> {
  await maybeAutoSwitchAccount()
  await maybeAutoWarmupFiveHour()
}

async function maybeAutoSwitchAccount(options?: {
  forceActiveExhausted?: boolean
  signalTsMs?: number
}): Promise<boolean> {
  const forceActiveExhausted = Boolean(options?.forceActiveExhausted)
  const signalTsMs = options?.signalTsMs
  if (
    autoSwitchInFlight ||
    autoWarmupInFlight ||
    service.isLoginInProgress() ||
    isServiceWarmupBusy() ||
    codexActions.isBusy()
  ) {
    return false
  }
  if (forceActiveExhausted) {
    const nowMs = Date.now()
    if (lastSwitchAtMs > 0 && nowMs - lastSwitchAtMs < AUTO_SWITCH_SIGNAL_COOLDOWN_MS) return false
    if (signalTsMs != null && lastSwitchAtMs > 0 && signalTsMs <= lastSwitchAtMs + 1000) return false
  }
  const settings = getAutoSwitchSettings()
  if (!settings.enabled) return false
  const list = getAccountsListAndCache()
  const active = list.accounts.find((item) => item.id === list.activeAccountId)
  if (!active || !isAutoSwitchSourcePlan(active, settings.includeFree)) {
    lastFailedAutoSwitchKey = null
    return false
  }
  const target = resolveAutoSwitchTarget(list.accounts, list.activeAccountId, settings.includeFree, {
    forceActiveExhausted
  })
  if (!target) {
    if (!forceActiveExhausted && !isAccountQuotaExhausted(active)) lastFailedAutoSwitchKey = null
    return false
  }
  const attemptKey = `${active.id}->${target.id}:${forceActiveExhausted ? Math.floor((signalTsMs ?? Date.now()) / 10_000) : `${active.lastQuotaSnapshot?.refreshedAt ?? ''}|${target.lastQuotaSnapshot?.refreshedAt ?? ''}`}`
  if (lastFailedAutoSwitchKey === attemptKey) return false

  autoSwitchInFlight = true
  try {
    const running = await listCodexProcesses()
    const desktopAction = await resolveDesktopSwitchAction(running)
    if (
      autoWarmupInFlight ||
      service.isLoginInProgress() ||
      isServiceWarmupBusy() ||
      codexActions.isBusy()
    ) {
      return false
    }
    const latestSettings = getAutoSwitchSettings()
    if (!latestSettings.enabled) return false
    const latestList = getAccountsListAndCache()
    const latestTarget = resolveAutoSwitchTarget(
      latestList.accounts,
      latestList.activeAccountId,
      latestSettings.includeFree,
      { forceActiveExhausted }
    )
    if (!latestTarget || latestTarget.id !== target.id || latestList.activeAccountId !== active.id) return false

    const result = await performSwitchAccount(latestTarget.id, desktopAction, 'desktop')
    if (result.cancelled || result.throttled) return false
    if (!result.success) {
      lastFailedAutoSwitchKey = attemptKey
      const title = mainText('自动切换失败')
      const body = mainText(result.warning)
      showTrayNotice(title, body)
      emitForegroundNotice(body ? `${title} · ${body}` : title)
      return false
    }
    lastFailedAutoSwitchKey = null
    if (forceActiveExhausted) {
      void service.refreshOne(active.id).then(() => notifyAccountsUpdated()).catch(() => {})
    }
    const after = getAccountsListAndCache()
    const switched = after.accounts.find((item) => item.id === latestTarget.id) ?? latestTarget
    const plan = planBadgeText(switched.lastQuotaSnapshot?.planType ?? switched.planType)
    const title = mainText('已自动切换')
    const body = [
      `${switched.email} ${plan}`.trim(),
      result.restart && !result.restart.launched ? mainText(result.restart.message) : ''
    ]
      .filter(Boolean)
      .join(' · ')
    showTrayNotice(title, body)
    emitForegroundNotice(body ? `${title} · ${body}` : title)
    return true
  } catch (error) {
    lastFailedAutoSwitchKey = attemptKey
    const title = mainText('自动切换失败')
    const body = mainText(error instanceof Error ? error.message : String(error))
    showTrayNotice(title, body)
    emitForegroundNotice(body ? `${title} · ${body}` : title)
    return false
  } finally {
    autoSwitchInFlight = false
  }
}

async function switchAccountFromTray(accountId: string): Promise<void> {
  try {
    const desktopAction = await resolveDesktopSwitchAction()
    const result = await performSwitchAccount(accountId, desktopAction, 'desktop')
    if (result.cancelled || result.throttled) {
      if (result.throttled) showTrayNotice(mainText('切换中'), mainText(result.warning))
      return
    }
    if (!result.success) {
      showTrayNotice(mainText('切换失败'), mainText(result.warning))
      return
    }
    const list = getAccountsListAndCache()
    const target = list.accounts.find((item) => item.id === accountId)
    const plan = target ? planBadgeText(target.lastQuotaSnapshot?.planType ?? target.planType) : ''
    const restarted = result.restart
    const body = [
      target ? `${target.email} ${plan}`.trim() : '',
      restarted && !restarted.launched ? mainText(restarted.message) : ''
    ]
      .filter(Boolean)
      .join(' · ')
    showTrayNotice(mainText('已切换'), body)
  } catch (error) {
    showTrayNotice(mainText('切换失败'), mainText(error instanceof Error ? error.message : String(error)))
  }
}

const resetNotifier = new ResetNotifier({
  listAccounts: () => getAccountsListAndCache().accounts,
  onOpenResetPage: () => navigateMainWindow('resets'),
  onForegroundNotice: emitForegroundNotice,
  onTick: (nowSec) => {
    void (async () => {
      await maybeRefreshDuePaidAccountsAndSwitch(nowSec)
      await maybeAutoWarmupFiveHour(nowSec)
    })()
  }
})

const sessionWatcher = new SessionQuotaWatcher({
  sessionsRoot: path.join(getCodexDir(), 'sessions'),
  onSignal: (signal) => {
    void maybeAutoSwitchAccount({ forceActiveExhausted: true, signalTsMs: signal.tsMs })
  }
})

function flushPendingNavigate(): void {
  if (!pendingNavigatePage || !mainWindow || mainWindow.isDestroyed()) return
  const page = pendingNavigatePage
  pendingNavigatePage = null
  mainWindow.webContents.send('app:navigate', page)
}

function navigateMainWindow(page: AppPage): void {
  pendingNavigatePage = page
  showMainWindow()
  if (mainWindow && !mainWindow.isDestroyed() && mainWindowReady) {
    flushPendingNavigate()
  }
}

function cancelHibernate(): void {
  if (hibernateTimer != null) {
    clearTimeout(hibernateTimer)
    hibernateTimer = null
  }
}

function scheduleHibernate(): void {
  cancelHibernate()
  hibernateTimer = setTimeout(() => {
    hibernateTimer = null
    const win = mainWindow
    if (win && !win.isDestroyed() && !win.isVisible()) {
      win.destroy()
      mainWindow = null
      mainWindowReady = false
    }
  }, HIBERNATE_DELAY_MS)
}

/**
 * 路徑設定的唯一組裝點。
 * 所有 paths IPC 都回傳同一份完整快照，renderer 只替換 state，不需要自己合併欄位。
 */
function buildPathsSnapshot(): PathsSnapshot {
  return getCodexPathSnapshot()
}

function getArgValue(flag: string): string | null {
  const idx = process.argv.indexOf(flag)
  if (idx < 0) return null
  return process.argv[idx + 1] ?? null
}

function isDebugWarmupMode(): boolean {
  return Boolean(process.env.CODEX_DEBUG_WARMUP_ID ?? getArgValue('--debug-warmup'))
}

function isDebugRefreshAllMode(): boolean {
  return Boolean(process.env.CODEX_DEBUG_REFRESH_ALL) || process.argv.includes('--debug-refresh-all')
}

function isDebugMode(): boolean {
  return isDebugWarmupMode() || isDebugRefreshAllMode()
}

function isCliMode(): boolean {
  return process.argv.includes('--cli')
}


async function runDebugModeIfNeeded(): Promise<boolean> {
  if (isDebugRefreshAllMode()) {
    const startedAt = Date.now()
    const accounts = await service.refreshAll()
    const outPath =
      process.env.CODEX_DEBUG_OUT ?? getArgValue('--debug-out') ?? path.join(process.cwd(), 'refresh-all-debug.json')
    fs.writeFileSync(
      outPath,
      JSON.stringify(
        {
          elapsedMs: Date.now() - startedAt,
          accounts: accounts.length,
          statuses: accounts.reduce<Record<string, number>>((acc, account) => {
            acc[account.status] = (acc[account.status] ?? 0) + 1
            return acc
          }, {})
        },
        null,
        2
      ),
      'utf8'
    )
    await app.quit()
    return true
  }

  const warmupAccountId = process.env.CODEX_DEBUG_WARMUP_ID ?? getArgValue('--debug-warmup')
  if (!warmupAccountId) return false
  const result = await service.debugWarmup(warmupAccountId)
  const outPath =
    process.env.CODEX_DEBUG_OUT ?? getArgValue('--debug-out') ?? path.join(process.cwd(), 'warmup-debug.json')
  fs.writeFileSync(outPath, JSON.stringify(result, null, 2), 'utf8')
  await app.quit()
  return true
}

function resolvePreload(): string {
  const base = path.join(__dirname, '../preload')
  const mjs = path.join(base, 'index.mjs')
  if (fs.existsSync(mjs)) return mjs
  return path.join(base, 'index.js')
}

function applyThemeSource(): void {
  try {
    const mode = getTheme()
    nativeTheme.themeSource = mode === 'system' ? 'system' : mode === 'dark' ? 'dark' : 'light'
  } catch {
    /* 讀不到設定時維持系統預設 */
  }
}

function resolveWindowBackground(): string {
  try {
    const mode = getTheme()
    if (mode === 'dark') return '#111418'
    if (mode === 'light') return '#f3f4f6'
    return nativeTheme.shouldUseDarkColors ? '#111418' : '#f3f4f6'
  } catch {
    return '#f3f4f6'
  }
}

function hideToTray(): void {
  const win = mainWindow
  if (!win || win.isDestroyed()) return
  win.hide()
  notifyHiddenToTray()
  if (isTrayAvailable()) scheduleHibernate()
}

function showMainWindow(): void {
  cancelHibernate()
  const win = mainWindow
  if (!win || win.isDestroyed()) {
    createWindow()
    return
  }
  if (!mainWindowReady) return
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

function quitApp(): void {
  quitting = true
  app.quit()
}

function createWindow(): void {
  applyThemeSource()
  const win = new BrowserWindow({
    width: 1080,
    height: 720,
    minWidth: 360,
    minHeight: 560,
    backgroundColor: resolveWindowBackground(),
    icon: resolveAppIcon(),
    // 先隱藏等首幀 ready-to-show 再顯示，避免啟動 / 還原時的白屏閃爍
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: resolvePreload(),
      contextIsolation: true,
      sandbox: false,
      // 背景節流保持預設開啟，縮小視窗時降低渲染開銷
      backgroundThrottling: true
    },
    title: mainText('Codex 切号器')
  })

  mainWindow = win
  mainWindowReady = false

  win.once('ready-to-show', () => {
    mainWindowReady = true
    try {
      if (!win.isDestroyed()) win.show()
    } catch {
      try {
        win.show()
      } catch {
        /* ignore */
      }
    }
    flushPendingNavigate()
  })
  // 保險：若 ready-to-show 因載入失敗沒觸發，3s 後強制顯示避免黑窗
  // 注意：主進程是 Node 環境，沒有 window，用全域 setTimeout
  setTimeout(() => {
    try {
      if (!win.isDestroyed() && !win.isVisible()) {
        mainWindowReady = true
        win.show()
      }
    } catch {
      /* ignore */
    }
  }, 3000)

  win.on('close', (event) => {
    if (quitting || !isTrayAvailable()) return
    event.preventDefault()
    hideToTray()
  })

  win.on('minimize', () => {
    if (!isTrayAvailable()) return
    hideToTray()
  })

  win.on('show', () => cancelHibernate())
  win.on('restore', () => cancelHibernate())

  if (process.env.ELECTRON_RENDERER_URL) {
    win.loadURL(process.env.ELECTRON_RENDERER_URL)
    win.webContents.openDevTools({ mode: 'detach' })
  } else {
    win.loadFile(path.join(__dirname, '../renderer/index.html'))
  }
}

function notifyAccountsUpdated(): void {
  getAccountsListAndCache()
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('accounts:updated')
}

async function runAutomaticRefresh(): Promise<void> {
  try {
    if (await service.refreshAutomatically()) {
      notifyAccountsUpdated()
      resetNotifier.checkNow()
      await runPostRefreshAutomation()
    }
  } catch (error) {
    process.stderr.write(`Automatic quota refresh failed: ${error instanceof Error ? error.message : String(error)}\n`)
  }
}

function registerIpc(): void {
  ipcMain.handle('accounts:list', () => getAccountsListAndCache())

  ipcMain.handle('accounts:addViaLogin', async (_e, mode?: unknown, accountId?: unknown) => {
    const normalized = mode === 'external' || mode === 'device' ? mode : 'embedded'
    if (accountId !== undefined && (typeof accountId !== 'string' || !accountId)) {
      throw new Error(mainText('未找到账号'))
    }
    const account = await service.addViaLogin(normalized, accountId)
    setImmediate(() => {
      void service.refreshOne(account.id).then(() => {
        notifyAccountsUpdated()
        resetNotifier.checkNow()
      }).catch(() => {})
    })
    return getAccountsListAndCache()
  })

  ipcMain.handle('accounts:addViaLoginCancel', () => {
    service.cancelAddViaLogin()
  })

  ipcMain.handle('accounts:isLoginInProgress', () => {
    return service.isLoginInProgress()
  })

  ipcMain.handle('accounts:clearLoginSession', async () => {
    await service.clearLoginSession()
  })

  ipcMain.handle('accounts:importAuthJsonFile', async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender)
    const openOptions: Electron.OpenDialogOptions = {
      title: mainText('选择 auth.json 或账号备份 JSON'),
      filters: [{ name: 'JSON', extensions: ['json'] }],
      properties: ['openFile', 'multiSelections']
    }
    const { canceled, filePaths } = win
      ? await dialog.showOpenDialog(win, openOptions)
      : await dialog.showOpenDialog(openOptions)
    if (canceled || !filePaths[0]) {
      throw new Error(mainText('已取消'))
    }
    const importSummary = await service.importAuthJsonFromPaths(filePaths)
    await service.refreshMany(importSummary.accountIds)
    resetNotifier.checkNow()
    void runPostRefreshAutomation()
    return { ...getAccountsListAndCache(), importSummary }
  })

  ipcMain.handle('accounts:exportAuthJsonFile', async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender)
    const openOptions: Electron.OpenDialogOptions = {
      title: mainText('选择 JSON 导出目录'),
      defaultPath: app.getPath('documents'),
      properties: ['openDirectory', 'createDirectory']
    }
    const { canceled, filePaths } = win
      ? await dialog.showOpenDialog(win, openOptions)
      : await dialog.showOpenDialog(openOptions)
    if (canceled || !filePaths[0]) {
      throw new Error(mainText('已取消'))
    }
    return service.exportAuthJsonToDirectory(filePaths[0])
  })

  ipcMain.handle('accounts:switch', async (_e, accountId: string, options?: { restart?: boolean }) => {
    const desktopAction: DesktopSwitchAction = options?.restart
      ? await resolveDesktopSwitchAction()
      : 'none'
    const result = await performSwitchAccount(accountId, desktopAction, 'desktop')
    if (result.success) lastFailedAutoSwitchKey = null
    const list = getAccountsListAndCache()
    return { ...result, ...list }
  })

  ipcMain.handle('accounts:refreshOne', async (_e, accountId: string) => {
    await service.refreshOne(accountId)
    resetNotifier.checkNow()
    void runPostRefreshAutomation()
    return getAccountsListAndCache()
  })

  ipcMain.handle('accounts:refreshAll', async () => {
    await service.refreshAll()
    resetNotifier.checkNow()
    void runPostRefreshAutomation()
    return getAccountsListAndCache()
  })

  ipcMain.handle('accounts:warmupNeverRefreshed', async () => {
    const warmup = await service.warmupNeverRefreshed()
    return { ...warmup, ...getAccountsListAndCache() }
  })

  ipcMain.handle('accounts:warmupOne', async (_e, accountId: string) => {
    const result = await service.warmupOne(accountId)
    if (result.mode === 'warmed') {
      const doneSec = Math.floor(Date.now() / 1000)
      setAutoWarmupCooldown(
        accountId,
        resolveWarmupSuccessCooldown(result.account, doneSec),
        getWeeklyResetTs(result.account)
      )
    }
    return {
      ...getAccountsListAndCache(),
      warmupMode: result.mode,
      warmupMessage: result.message
    }
  })

  ipcMain.handle('accounts:refreshLive', async () => {
    const live = await service.refreshLive()
    return { live, ...getAccountsListAndCache() }
  })

  ipcMain.handle('accounts:importLive', async () => {
    await service.importLive()
    resetNotifier.checkNow()
    void runPostRefreshAutomation()
    return getAccountsListAndCache()
  })

  ipcMain.handle('accounts:updateNickname', (_e, accountId: string, nickname: string) => {
    service.updateNickname(accountId, nickname)
    return getAccountsListAndCache()
  })

  ipcMain.handle('accounts:reorder', (_e, accountIds: string[]) => {
    service.reorderAccounts(accountIds)
    return getAccountsListAndCache()
  })

  ipcMain.handle('accounts:delete', (_e, accountId: string) => {
    const deleted = service.deleteAccount(accountId)
    if (!deleted) throw new Error(mainText('未找到账号'))
    removeAutoWarmupAccount(accountId)
    lastFailedAutoSwitchKey = null
    return getAccountsListAndCache()
  })

  ipcMain.handle('settings:getLocale', () => getLocale())

  ipcMain.handle('settings:setLocale', (_e, locale: unknown) => {
    if (isUiLocale(locale)) {
      setLocale(locale)
      updateTrayLocale()
    }
    return getLocale()
  })

  ipcMain.handle('settings:getProxyUrl', () => getProxyUrl())

  ipcMain.handle('settings:setProxyUrl', (_e, proxyUrl: unknown) => {
    return setProxyUrl(typeof proxyUrl === 'string' ? proxyUrl : '')
  })

  ipcMain.handle('settings:getTheme', () => getTheme())

  ipcMain.handle('settings:setTheme', (_e, mode: unknown) => {
    if (isThemeMode(mode)) {
      const saved = setTheme(mode)
      applyThemeSource()
      return saved
    }
    return getTheme()
  })

  ipcMain.handle('settings:getQuotaViewMode', () => getQuotaViewMode())

  ipcMain.handle('settings:setQuotaViewMode', (_e, mode: unknown) => {
    if (isQuotaViewMode(mode)) return setQuotaViewMode(mode)
    return getQuotaViewMode()
  })

  ipcMain.handle('settings:getResetNotify', () => getResetNotifySettings())

  ipcMain.handle('settings:setResetNotify', (_e, patch: unknown) => {
    const input = patch && typeof patch === 'object' ? (patch as Partial<ResetNotificationSettings>) : {}
    const next = setResetNotifySettings(input)
    resetNotifier.checkNow()
    return next
  })

  ipcMain.handle('settings:getAutoSwitch', () => getAutoSwitchSettings())

  ipcMain.handle('settings:setAutoSwitch', (_e, patch: unknown) => {
    const input = patch && typeof patch === 'object' ? (patch as Partial<AutoSwitchSettings>) : {}
    const next = setAutoSwitchSettings(input)
    lastFailedAutoSwitchKey = null
    if (next.enabled) void maybeAutoSwitchAccount()
    return next
  })

  ipcMain.handle('settings:getAutoWarmup', () => getAutoWarmupSettings())

  ipcMain.handle('settings:setAutoWarmup', (_e, enabled: unknown) => {
    const next = setAutoWarmupEnabled(Boolean(enabled))
    if (next.enabled) void maybeAutoWarmupFiveHour()
    return next
  })

  ipcMain.handle('settings:getModelProfiles', () => getModelProfileSettings())

  ipcMain.handle('settings:setModelProfiles', (_e, patch: unknown) => {
    const input = patch && typeof patch === 'object' ? (patch as Partial<ModelProfileSettings>) : {}
    const next = setModelProfileSettings(input)
    if (next.enabled) applyModelPresetForAccount(getAccountsListAndCache().activeAccountId)
    return next
  })

  ipcMain.handle('settings:getModelCatalog', () => readModelCatalog(getModelProfileSettings()))

  ipcMain.handle('app:consumePendingNavigate', () => {
    const page = pendingNavigatePage
    pendingNavigatePage = null
    return page
  })

  ipcMain.handle('paths:get', () => buildPathsSnapshot())

  ipcMain.handle('paths:setCodexExePath', (_e, value: unknown) => {
    setCodexExePath(typeof value === 'string' ? value : '')
    invalidateCodexExeCache()
    return buildPathsSnapshot()
  })

  ipcMain.handle('paths:pickCodexExe', async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender)
    const options: Electron.OpenDialogOptions = {
      title: mainText('选择 codex 执行文件'),
      defaultPath: app.getPath('home'),
      properties: ['openFile']
    }
    const { canceled, filePaths } = win
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options)
    if (!canceled && filePaths[0]) {
      setCodexExePath(filePaths[0])
      invalidateCodexExeCache()
    }
    return buildPathsSnapshot()
  })

  ipcMain.handle('paths:setCodexWorkDir', (_e, value: unknown) => {
    setCodexWorkDir(typeof value === 'string' ? value : '')
    return buildPathsSnapshot()
  })

  ipcMain.handle('paths:setCodexTerminal', (_e, value: unknown) => {
    setCodexTerminal(isCodexTerminal(value) ? value : 'auto')
    return buildPathsSnapshot()
  })

  ipcMain.handle('codex:listProcesses', () => listCodexProcesses())

  ipcMain.handle('codex:stop', async () => {
    return codexActions.runStop(
      (signal) => stopCodexProcesses(undefined, signal),
      { onCancelled: () => ({ stopped: [], remaining: [], cancelled: true }) }
    )
  })

  ipcMain.handle('codex:start', async () => {
    return codexActions.runStart(
      async () => {
        const result = startCodex()
        return { result, launched: result.launched }
      },
      {
        onBusy: () => buildBlockedLaunch('切换或重启进行中', { throttled: true }),
        onThrottled: () => buildBlockedLaunch('请稍候再试', { throttled: true })
      }
    )
  })

  ipcMain.handle('codex:openWindow', async () => {
    return codexActions.runOpenWindow(
      async () => {
        const result = await openCodexWindow()
        return { result, activated: result.launched }
      },
      {
        onBusy: () => buildBlockedLaunch('切换或重启进行中', { throttled: true }),
        onThrottled: () => buildBlockedLaunch('请稍候再试', { throttled: true })
      }
    )
  })

  ipcMain.handle('app:copyAgentPrompt', () => {
    const prompt = buildAgentPrompt(process.execPath)
    clipboard.writeText(prompt)
    return prompt
  })

  ipcMain.handle('codex:restart', async () => {
    return codexActions.runRestart(
      async (signal) => {
        const result = await restartCodex(signal)
        return { result, launched: result.launched }
      },
      {
        onCancelled: () => buildBlockedRestart('已取消', { cancelled: true }),
        onThrottled: () => buildBlockedRestart('请稍候再试', { throttled: true })
      }
    )
  })

  ipcMain.handle('codex:cancelAction', () => {
    return { cancelled: codexActions.cancel() }
  })
}

function startApp(): void {
  app.whenReady()
    .then(async () => {
      if (isCliMode()) {
        const cliService: LocalApiAccountService = {
          listAccounts: () => service.listAccounts(),
          switchAccount: async (accountId) => {
            const result = await service.switchAccount(accountId)
            if (result.success) applyModelPresetForAccount(accountId)
            return result
          },
          refreshOne: (accountId) => service.refreshOne(accountId),
          refreshAll: () => service.refreshAll(),
          restartCodex: () => restartCodex(undefined, 'desktop')
        }
        const { exitCode, output } = await runCliCommand(cliService, process.argv)
        process.stdout.write(`${JSON.stringify(output, null, 2)}\n`)
        app.exit(exitCode)
        return true
      }
      return runDebugModeIfNeeded()
    })
    .then((handled) => {
      if (handled) return
      Menu.setApplicationMenu(null)
      registerIpc()
      createWindow()
      getAccountsListAndCache()
      createTray({
        showMainWindow,
        openResetPage: () => navigateMainWindow('resets'),
        listAccounts: () => cachedAccountsState,
        switchAccount: switchAccountFromTray,
        quitApp
      })
      resetNotifier.start()
      sessionWatcher.start()
      autoRefreshTimer = setInterval(() => void runAutomaticRefresh(), AUTO_REFRESH_MS)
      initialRefreshTimer = setTimeout(() => {
        initialRefreshTimer = null
        void runAutomaticRefresh()
      }, INITIAL_REFRESH_DELAY_MS)
      app.on('activate', () => {
        showMainWindow()
      })
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.stack ?? err.message : String(err)
      process.stderr.write(`${msg}\n`)
      app.quit()
    })
}

// 關閉視窗會繼續常駐系統列；再次啟動時喚回原視窗，避免累積程序與圖示。
// 除錯工作不建立視窗或圖示，保留獨立執行的能力。
if (isDebugMode() || isCliMode()) {
  startApp()
} else if (app.requestSingleInstanceLock()) {
  app.on('second-instance', () => showMainWindow())
  startApp()
} else {
  app.quit()
}

app.on('before-quit', () => {
  quitting = true
  resetNotifier.stop()
  sessionWatcher.stop()
  if (autoRefreshTimer) clearInterval(autoRefreshTimer)
  if (initialRefreshTimer) clearTimeout(initialRefreshTimer)
  cancelHibernate()
  destroyTray()
})

// app.exit() 不會觸發 before-quit，仍須在程序結束前移除圖示。
process.once('exit', () => destroyTray())

app.on('window-all-closed', () => {
  // 視窗休眠銷毀時不退出，常駐系統列；沒有托盤圖示時才退出
  if (!isTrayAvailable()) app.quit()
})
