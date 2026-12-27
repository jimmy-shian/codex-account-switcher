import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeTheme, Notification } from 'electron'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { AccountService } from './account-service'
import { CodexActionController } from './codex-action-controller'
import type {
  AppPage,
  CodexLaunchResult,
  CodexRestartResult,
  PathsSnapshot,
  ResetNotificationSettings,
  SavedAccount,
  SwitchResult
} from '@shared/types'
import {
  getCodexPathSnapshot,
  listCodexProcesses,
  openCodexWindow,
  restartCodex,
  startCodex,
  stopCodexProcesses
} from './codex-process'
import {
  getLocale,
  getProxyUrl,
  getQuotaViewMode,
  getResetNotifySettings,
  getTheme,
  isCodexTerminal,
  mainText,
  setCodexExePath,
  setCodexTerminal,
  setCodexWorkDir,
  setLocale,
  setProxyUrl,
  setQuotaViewMode,
  setResetNotifySettings,
  setTheme
} from './settings'
import { isUiLocale } from '@shared/i18n'
import { planBadgeText } from '@shared/quota-summary'
import { isThemeMode } from '@shared/theme'
import { isQuotaViewMode } from '@shared/types'
import { invalidateCodexExeCache } from './paths'
import { createTray, destroyTray, isTrayAvailable, notifyHiddenToTray, resolveAppIcon } from './tray'
import { buildAgentPrompt, runCliCommand, type LocalApiAccountService } from './local-api'
import { ResetNotifier } from './reset-notifier'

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
const activeTrayNotifications = new Set<Notification>()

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

function performSwitchAccount(accountId: string, restartAfter: boolean): Promise<SwitchResult> {
  return codexActions.runSwitch<SwitchResult>(
    accountId,
    async (signal) => {
      const result = await service.switchAccount(accountId, { signal })
      getAccountsListAndCache()
      notifyAccountsUpdated()
      if (!result.success || result.cancelled || signal.aborted) {
        return { result: signal.aborted ? { ...result, success: false, cancelled: true, warning: '已取消' } : result }
      }
      if (!restartAfter) {
        return { result }
      }
      const restart = await restartCodex(signal)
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

async function switchAccountFromTray(accountId: string): Promise<void> {
  try {
    const result = await performSwitchAccount(accountId, true)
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
    showTrayNotice(mainText('切换失败'), error instanceof Error ? error.message : String(error))
  }
}

const resetNotifier = new ResetNotifier({
  listAccounts: () => getAccountsListAndCache().accounts,
  onOpenResetPage: () => navigateMainWindow('resets'),
  onForegroundNotice: (text) => {
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
      mainWindow.webContents.send('reset:notice', text)
    }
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
    const result = await performSwitchAccount(accountId, Boolean(options?.restart))
    const list = getAccountsListAndCache()
    return { ...result, ...list }
  })

  ipcMain.handle('accounts:refreshOne', async (_e, accountId: string) => {
    await service.refreshOne(accountId)
    resetNotifier.checkNow()
    return getAccountsListAndCache()
  })

  ipcMain.handle('accounts:refreshAll', async () => {
    await service.refreshAll()
    resetNotifier.checkNow()
    return getAccountsListAndCache()
  })

  ipcMain.handle('accounts:warmupNeverRefreshed', async () => {
    const warmup = await service.warmupNeverRefreshed()
    return { ...warmup, ...getAccountsListAndCache() }
  })

  ipcMain.handle('accounts:warmupOne', async (_e, accountId: string) => {
    const result = await service.warmupOne(accountId)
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
    return getAccountsListAndCache()
  })

  ipcMain.handle('settings:getLocale', () => getLocale())

  ipcMain.handle('settings:setLocale', (_e, locale: unknown) => {
    if (isUiLocale(locale)) setLocale(locale)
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
          switchAccount: (accountId) => service.switchAccount(accountId),
          refreshOne: (accountId) => service.refreshOne(accountId),
          refreshAll: () => service.refreshAll(),
          restartCodex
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
