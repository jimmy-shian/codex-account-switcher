import { EventEmitter } from 'events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  app: Object.assign(new (class {
    setName = vi.fn()
    setAppUserModelId = vi.fn()
    requestSingleInstanceLock = vi.fn(() => true)
    whenReady = vi.fn(() => Promise.resolve())
    quit = vi.fn()
  })(), { on: vi.fn() }),
  windows: [] as any[],
  ipcHandlers: new Map<string, (...args: any[]) => any>(),
  createTray: vi.fn(),
  destroyTray: vi.fn(),
  updateTrayLocale: vi.fn(),
  refreshAutomatically: vi.fn(async () => false),
  refreshAll: vi.fn(async () => []),
  listAccounts: vi.fn(() => ({ accounts: [] as any[], activeAccountId: null as string | null, liveAuthPresent: false })),
  switchAccount: vi.fn(async (_accountId: string, _options?: unknown) => ({
    success: true,
    activeAccountId: null as string | null,
    backupPath: null as string | null,
    warning: ''
  })),
  deleteAccount: vi.fn((_accountId: string) => true),
  listCodexProcesses: vi.fn(async () => [] as any[]),
  hasVisibleDesktopWindow: vi.fn(async () => false),
  restartCodex: vi.fn(async () => ({ launched: true, via: 'appx', exePath: '', workDir: '', pid: 1, message: '已重启 Codex', stopped: [], remaining: [] })),
  stopCodexProcesses: vi.fn(async () => ({ stopped: [], remaining: [] })),
  refreshOne: vi.fn(async (id: string) => mocks.listAccounts().accounts.find((a: any) => a.id === id)),
  warmupOne: vi.fn(async (id: string) => ({
    account: mocks.listAccounts().accounts.find((a: any) => a.id === id),
    mode: 'warmed',
    message: 'ok'
  })),
  applyLocalQuotaPatch: vi.fn((accountId: string, updater: (account: any) => any) => {
    const state = mocks.listAccounts()
    const acc = state.accounts.find((a: any) => a.id === accountId)
    if (!acc) return null
    const patch = updater(acc)
    if (!patch) return { account: acc, changed: false }
    Object.assign(acc, patch)
    return { account: acc, changed: true }
  }),
  sessionWatcherOnSignal: null as ((signal: any) => void) | null,
  autoSwitchSettings: {
    enabled: false,
    includeFree: false,
    preferFree: false,
    priorityAccountId: null as string | null
  },
  autoWarmupSettings: {
    enabled: true,
    lastResetAt: {} as Record<string, number>,
    cooldownUntil: {} as Record<string, number>,
    lastWeeklyResetAt: {} as Record<string, number>
  },
  markAutoWarmupResetHandled: vi.fn((accountId: string, resetsAt: number) => {
    if ((mocks.autoWarmupSettings.lastResetAt[accountId] ?? 0) < resetsAt) {
      mocks.autoWarmupSettings.lastResetAt[accountId] = resetsAt
    }
  }),
  setAutoWarmupCooldown: vi.fn((accountId: string, cooldownUntil: number, weeklyResetAt?: number | null) => {
    mocks.autoWarmupSettings.cooldownUntil[accountId] = cooldownUntil
    if (typeof weeklyResetAt === 'number' && weeklyResetAt > 0) {
      mocks.autoWarmupSettings.lastWeeklyResetAt[accountId] = weeklyResetAt
    }
  })
}))

vi.mock('electron', async () => {
  const { EventEmitter } = await import('events')
  return {
    app: mocks.app,
    BrowserWindow: class extends EventEmitter {
      isDestroyed = vi.fn(() => false)
      isMinimized = vi.fn(() => false)
      isVisible = vi.fn(() => true)
      restore = vi.fn()
      show = vi.fn()
      focus = vi.fn()
      loadFile = vi.fn()
      loadURL = vi.fn()
      webContents = { openDevTools: vi.fn(), send: vi.fn() }
      constructor() {
        super()
        mocks.windows.push(this)
      }
    },
    dialog: {},
    ipcMain: {
      handle: vi.fn((channel: string, handler: (...args: any[]) => any) => {
        mocks.ipcHandlers.set(channel, handler)
      })
    },
    Menu: { setApplicationMenu: vi.fn() },
    Notification: Object.assign(
      class extends EventEmitter {
        show = vi.fn()
      },
      { isSupported: () => false }
    ),
    nativeTheme: { shouldUseDarkColors: false }
  }
})
vi.mock('./account-service', () => ({
  AccountService: class {
    listAccounts = mocks.listAccounts
    isLoginInProgress = () => false
    isWarmupInProgress = () => false
    refreshAll = mocks.refreshAll
    refreshOne = mocks.refreshOne
    refreshAutomatically = mocks.refreshAutomatically
    switchAccount = mocks.switchAccount
    deleteAccount = mocks.deleteAccount
    warmupOne = mocks.warmupOne
    applyLocalQuotaPatch = mocks.applyLocalQuotaPatch
  }
}))
vi.mock('./session-watcher', () => ({
  SessionQuotaWatcher: class {
    constructor(options: { onSignal: (signal: any) => void }) {
      mocks.sessionWatcherOnSignal = options.onSignal
    }
    start = vi.fn()
    stop = vi.fn()
  }
}))
vi.mock('./codex-process', () => ({
  hasVisibleDesktopWindow: mocks.hasVisibleDesktopWindow,
  isDesktopCodexProcess: (p: { name: string; exePath?: string }) =>
    p.name.toLowerCase() === 'chatgpt.exe' || /windowsapps[\\/]+openai\.codex/i.test(p.exePath ?? ''),
  listCodexProcesses: mocks.listCodexProcesses,
  restartCodex: mocks.restartCodex,
  stopCodexProcesses: mocks.stopCodexProcesses
}))
vi.mock('./paths', () => ({
  getCodexDir: () => process.cwd(),
  invalidateCodexExeCache: vi.fn()
}))
vi.mock('./codex-config', () => ({
  applyModelPresetToCodexConfig: vi.fn(() => true),
  readModelCatalog: vi.fn(() => ({
    models: [
      { slug: 'gpt-6.3-astra', reasoningEfforts: ['low', 'medium', 'high', 'ultra'] },
      { slug: 'gpt-6-luna', reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] }
    ],
    reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']
  }))
}))
vi.mock('./settings', () => ({
  getAutoSwitchSettings: () => mocks.autoSwitchSettings,
  getAutoWarmupSettings: () => mocks.autoWarmupSettings,
  getLocale: () => 'zh-CN',
  getResetNotifySettings: () => ({ enabled: false, thresholdsMins: [] }),
  getTheme: () => 'system',
  mainText: (text: string) => text,
  markAutoWarmupResetHandled: mocks.markAutoWarmupResetHandled,
  setAutoWarmupCooldown: mocks.setAutoWarmupCooldown,
  removeAutoWarmupAccount: vi.fn(),
  getModelProfileSettings: () => ({
    enabled: true,
    paid: { model: 'gpt-6.3-astra', reasoningEffort: 'ultra' },
    free: { model: 'gpt-6-luna', reasoningEffort: 'high' }
  }),
  setModelProfileSettings: vi.fn((patch: unknown) => patch),
  setAutoSwitchSettings: vi.fn(
    (patch: {
      enabled?: boolean
      includeFree?: boolean
      preferFree?: boolean
      priorityAccountId?: string | null
    }) => {
      if (patch.enabled !== undefined) mocks.autoSwitchSettings.enabled = patch.enabled
      if (patch.includeFree !== undefined) mocks.autoSwitchSettings.includeFree = patch.includeFree
      if (!mocks.autoSwitchSettings.includeFree) {
        mocks.autoSwitchSettings.preferFree = false
      } else if (patch.preferFree !== undefined) {
        mocks.autoSwitchSettings.preferFree = patch.preferFree
      }
      if (patch.priorityAccountId !== undefined) {
        mocks.autoSwitchSettings.priorityAccountId = patch.priorityAccountId
      }
      return { ...mocks.autoSwitchSettings }
    }
  ),
  setAutoWarmupEnabled: vi.fn((enabled: boolean) => {
    mocks.autoWarmupSettings.enabled = enabled
    return mocks.autoWarmupSettings
  })
}))
vi.mock('./tray', () => ({
  createTray: mocks.createTray,
  destroyTray: mocks.destroyTray,
  updateTrayLocale: mocks.updateTrayLocale,
  isTrayAvailable: () => true,
  notifyHiddenToTray: vi.fn(),
  resolveAppIcon: () => ''
}))

describe('main process lifecycle', () => {
  let events: EventEmitter
  let originalExitListeners: Array<(code: number) => void>

  beforeEach(() => {
    vi.resetModules()
    vi.clearAllMocks()
    vi.useFakeTimers()
    events = new EventEmitter()
    mocks.app.on.mockImplementation((name, listener) => {
      events.on(name, listener)
      return mocks.app
    })
    mocks.app.requestSingleInstanceLock.mockReturnValue(true)
    mocks.refreshAutomatically.mockResolvedValue(false)
    mocks.listAccounts.mockReturnValue({ accounts: [], activeAccountId: null, liveAuthPresent: false })
    mocks.listCodexProcesses.mockResolvedValue([])
    mocks.hasVisibleDesktopWindow.mockResolvedValue(false)
    mocks.switchAccount.mockReset()
    mocks.switchAccount.mockResolvedValue({ success: true, activeAccountId: null, backupPath: null, warning: '' })
    mocks.refreshOne.mockReset()
    mocks.refreshOne.mockImplementation(async (id: string) =>
      mocks.listAccounts().accounts.find((a: any) => a.id === id)
    )
    mocks.warmupOne.mockReset()
    mocks.warmupOne.mockImplementation(async (id: string) => ({
      account: mocks.listAccounts().accounts.find((a: any) => a.id === id),
      mode: 'warmed',
      message: 'ok'
    }))
    mocks.autoSwitchSettings.enabled = false
    mocks.autoSwitchSettings.includeFree = false
    mocks.autoSwitchSettings.preferFree = false
    mocks.autoSwitchSettings.priorityAccountId = null
    mocks.deleteAccount.mockReset()
    mocks.deleteAccount.mockReturnValue(true)
    mocks.autoWarmupSettings.enabled = true
    mocks.autoWarmupSettings.lastResetAt = {}
    mocks.autoWarmupSettings.cooldownUntil = {}
    mocks.autoWarmupSettings.lastWeeklyResetAt = {}
    mocks.sessionWatcherOnSignal = null
    mocks.windows.length = 0
    mocks.ipcHandlers.clear()
    originalExitListeners = process.listeners('exit')
    vi.stubEnv('CODEX_DEBUG_REFRESH_ALL', '')
    vi.stubEnv('CODEX_DEBUG_WARMUP_ID', '')
  })

  afterEach(() => {
    for (const listener of process.listeners('exit')) {
      if (!originalExitListeners.includes(listener)) process.removeListener('exit', listener)
    }
    vi.useRealTimers()
    vi.unstubAllEnvs()
  })

  async function boot(): Promise<void> {
    await import('./index')
    await Promise.resolve()
  }

  it('exits a duplicate launch without creating a window or tray', async () => {
    mocks.app.requestSingleInstanceLock.mockReturnValue(false)
    await boot()
    expect(mocks.app.quit).toHaveBeenCalledOnce()
    expect(mocks.app.whenReady).not.toHaveBeenCalled()
    expect(mocks.windows).toHaveLength(0)
    expect(mocks.createTray).not.toHaveBeenCalled()
  })

  it('restores and focuses the existing window on repeated launches', async () => {
    await boot()
    const win = mocks.windows[0]
    win.emit('ready-to-show')
    win.isMinimized.mockReturnValue(true)
    events.emit('second-instance')
    events.emit('second-instance')
    expect(win.restore).toHaveBeenCalledTimes(2)
    expect(win.focus).toHaveBeenCalledTimes(2)
    expect(mocks.windows).toHaveLength(1)
    expect(mocks.createTray).toHaveBeenCalledOnce()
  })

  it('recreates a hibernated window without creating another tray', async () => {
    await boot()
    mocks.windows[0].isDestroyed.mockReturnValue(true)
    events.emit('second-instance')
    expect(mocks.windows).toHaveLength(2)
    expect(mocks.createTray).toHaveBeenCalledOnce()
  })

  it('refreshes quotas on a 30-minute low-frequency interval while the tray window is hibernated', async () => {
    mocks.refreshAutomatically.mockResolvedValue(true)
    await boot()
    const win = mocks.windows[0]
    expect(mocks.refreshAutomatically).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1500)
    expect(mocks.refreshAutomatically).toHaveBeenCalledOnce()
    expect(win.webContents.send).toHaveBeenCalledWith('accounts:updated')

    win.isDestroyed.mockReturnValue(true)
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(mocks.refreshAutomatically).toHaveBeenCalledOnce()

    await vi.advanceTimersByTimeAsync(25 * 60_000)
    expect(mocks.refreshAutomatically).toHaveBeenCalledTimes(2)
    expect(win.webContents.send).toHaveBeenCalledOnce()

    events.emit('before-quit')
    await vi.advanceTimersByTimeAsync(30 * 60_000)
    expect(mocks.refreshAutomatically).toHaveBeenCalledTimes(2)
  })

  it('removes the tray before quitting and has an exit fallback', async () => {
    await boot()
    events.emit('before-quit')
    expect(mocks.destroyTray).toHaveBeenCalledOnce()
    const exitListener = process.listeners('exit').find((listener) => !originalExitListeners.includes(listener))
    expect(exitListener).toBeDefined()
    exitListener!(0)
    expect(mocks.destroyTray).toHaveBeenCalledTimes(2)
  })

  it('auto-switches to nearest available paid account after automatic refresh when enabled', async () => {
    const now = Math.floor(Date.now() / 1000)
    mocks.autoSwitchSettings.enabled = true
    mocks.autoSwitchSettings.includeFree = false
    mocks.refreshAutomatically.mockResolvedValue(true)
    mocks.listCodexProcesses.mockResolvedValue([
      { pid: 42, name: 'ChatGPT.exe', exePath: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex\\app\\ChatGPT.exe' }
    ])
    mocks.hasVisibleDesktopWindow.mockResolvedValue(true)
    mocks.listAccounts.mockReturnValue({
      accounts: [
        {
          id: 'plus-empty',
          email: 'empty@test.com',
          planType: 'plus',
          status: 'ok',
          lastQuotaSnapshot: {
            limitId: 'codex',
            limitName: null,
            primary: { usedPercent: 100, resetsAt: now + 3600, windowDurationMins: 300 },
            secondary: { usedPercent: 20, resetsAt: now + 7200, windowDurationMins: 10080 },
            credits: null,
            planType: 'plus',
            refreshedAt: '2026-12-28T00:00:00.000Z'
          }
        },
        {
          id: 'free-soon',
          email: 'free@test.com',
          planType: 'free',
          status: 'ok',
          lastQuotaSnapshot: {
            limitId: 'codex',
            limitName: null,
            primary: { usedPercent: 10, resetsAt: now + 600, windowDurationMins: 43200 },
            secondary: null,
            credits: null,
            planType: 'free',
            refreshedAt: '2026-12-28T00:00:00.000Z'
          }
        },
        {
          id: 'team-near',
          email: 'team@test.com',
          planType: 'team',
          status: 'ok',
          lastQuotaSnapshot: {
            limitId: 'codex',
            limitName: null,
            primary: { usedPercent: 10, resetsAt: now + 1800, windowDurationMins: 300 },
            secondary: { usedPercent: 50, resetsAt: now + 3600, windowDurationMins: 10080 },
            credits: null,
            planType: 'team',
            refreshedAt: '2026-12-28T00:00:00.000Z'
          }
        }
      ],
      activeAccountId: 'plus-empty',
      liveAuthPresent: true
    })

    await boot()
    await vi.advanceTimersByTimeAsync(1500)
    expect(mocks.switchAccount).toHaveBeenCalledWith('team-near', expect.any(Object))
    expect(mocks.restartCodex).toHaveBeenCalledOnce()
  })

  it('skips restarting Desktop App during auto-switch when no visible window is open', async () => {
    const now = Math.floor(Date.now() / 1000)
    mocks.autoSwitchSettings.enabled = true
    mocks.autoSwitchSettings.includeFree = false
    mocks.refreshAutomatically.mockResolvedValue(true)
    mocks.listCodexProcesses.mockResolvedValue([
      { pid: 42, name: 'ChatGPT.exe', exePath: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex\\app\\ChatGPT.exe' }
    ])
    mocks.hasVisibleDesktopWindow.mockResolvedValue(false)
    mocks.listAccounts.mockReturnValue({
      accounts: [
        {
          id: 'plus-empty',
          email: 'empty@test.com',
          planType: 'plus',
          status: 'ok',
          lastQuotaSnapshot: {
            limitId: 'codex',
            limitName: null,
            primary: { usedPercent: 100, resetsAt: now + 3600, windowDurationMins: 300 },
            secondary: { usedPercent: 20, resetsAt: now + 7200, windowDurationMins: 10080 },
            credits: null,
            planType: 'plus',
            refreshedAt: '2026-12-28T00:00:00.000Z'
          }
        },
        {
          id: 'team-near',
          email: 'team@test.com',
          planType: 'team',
          status: 'ok',
          lastQuotaSnapshot: {
            limitId: 'codex',
            limitName: null,
            primary: { usedPercent: 10, resetsAt: now + 1800, windowDurationMins: 300 },
            secondary: { usedPercent: 50, resetsAt: now + 3600, windowDurationMins: 10080 },
            credits: null,
            planType: 'team',
            refreshedAt: '2026-12-28T00:00:00.000Z'
          }
        }
      ],
      activeAccountId: 'plus-empty',
      liveAuthPresent: true
    })

    await boot()
    await vi.advanceTimersByTimeAsync(1500)
    expect(mocks.switchAccount).toHaveBeenCalledWith('team-near', expect.any(Object))
    expect(mocks.restartCodex).not.toHaveBeenCalled()
    expect(mocks.stopCodexProcesses).toHaveBeenCalledWith(undefined, expect.any(Object), 'desktop')
  })

  it('auto-warms due 5h reset accounts once per reset cycle and skips already refreshed cycles', async () => {
    const now = Math.floor(Date.now() / 1000)
    const dueResetTs = now - 30
    const dueAccount = {
      id: 'plus-due',
      email: 'due@test.com',
      planType: 'plus',
      status: 'ok',
      lastQuotaSnapshot: {
        limitId: 'codex',
        limitName: null,
        primary: { usedPercent: 100, resetsAt: dueResetTs, windowDurationMins: 300 },
        secondary: { usedPercent: 20, resetsAt: now + 86400, windowDurationMins: 10080 },
        credits: null,
        planType: 'plus',
        refreshedAt: '2026-12-28T00:00:00.000Z'
      }
    }
    const alreadyActiveAfterRefresh = {
      id: 'team-moved',
      email: 'moved@test.com',
      planType: 'team',
      status: 'ok',
      lastQuotaSnapshot: {
        limitId: 'codex',
        limitName: null,
        primary: { usedPercent: 100, resetsAt: dueResetTs, windowDurationMins: 300 },
        secondary: { usedPercent: 20, resetsAt: now + 86400, windowDurationMins: 10080 },
        credits: null,
        planType: 'team',
        refreshedAt: '2026-12-28T00:00:00.000Z'
      }
    }
    mocks.refreshAutomatically.mockResolvedValue(true)
    mocks.listAccounts.mockReturnValue({
      accounts: [dueAccount, alreadyActiveAfterRefresh],
      activeAccountId: 'plus-due',
      liveAuthPresent: true
    })
    mocks.refreshOne.mockImplementation(async (id: string) => {
      if (id === 'team-moved') {
        return {
          ...alreadyActiveAfterRefresh,
          lastQuotaSnapshot: {
            ...alreadyActiveAfterRefresh.lastQuotaSnapshot,
            primary: { usedPercent: 5, resetsAt: now + 18000, windowDurationMins: 300 }
          }
        }
      }
      return dueAccount
    })

    await boot()
    await vi.advanceTimersByTimeAsync(1500)
    expect(mocks.warmupOne).toHaveBeenCalledTimes(1)
    expect(mocks.warmupOne).toHaveBeenCalledWith('plus-due')
    expect(mocks.autoWarmupSettings.lastResetAt['plus-due']).toBe(dueResetTs)
    expect(mocks.autoWarmupSettings.lastResetAt['team-moved']).toBe(dueResetTs)

    await vi.advanceTimersByTimeAsync(30_000)
    expect(mocks.warmupOne).toHaveBeenCalledTimes(1)
  })

  it('auto-warms idle accounts whose refreshed 5h resetsAt floats to now + 300m', async () => {
    const now = Math.floor(Date.now() / 1000)
    const dueResetTs = now - 30
    const dueAccount = {
      id: 'team-float',
      email: 'float@test.com',
      planType: 'team',
      status: 'ok',
      lastQuotaSnapshot: {
        limitId: 'codex',
        limitName: null,
        primary: { usedPercent: 0, resetsAt: dueResetTs, windowDurationMins: 300 },
        secondary: { usedPercent: 16, resetsAt: now + 86400, windowDurationMins: 10080 },
        credits: null,
        planType: 'team',
        refreshedAt: new Date((now - 60) * 1000).toISOString()
      }
    }
    mocks.refreshAutomatically.mockResolvedValue(true)
    mocks.listAccounts.mockReturnValue({
      accounts: [dueAccount],
      activeAccountId: null,
      liveAuthPresent: false
    })
    mocks.refreshOne.mockImplementation(async () => ({
      ...dueAccount,
      lastQuotaSnapshot: {
        ...dueAccount.lastQuotaSnapshot,
        primary: { usedPercent: 0, resetsAt: now + 18000, windowDurationMins: 300 },
        refreshedAt: new Date(now * 1000).toISOString()
      }
    }))

    await boot()
    await vi.advanceTimersByTimeAsync(1500)
    expect(mocks.warmupOne).toHaveBeenCalledTimes(1)
    expect(mocks.warmupOne).toHaveBeenCalledWith('team-float')
    expect(mocks.autoWarmupSettings.cooldownUntil['team-float']).toBeGreaterThan(now)

    await vi.advanceTimersByTimeAsync(30_000)
    expect(mocks.warmupOne).toHaveBeenCalledTimes(1)
  })

  it('stops hidden Desktop App without relaunching on manual GUI switch', async () => {
    mocks.listCodexProcesses.mockResolvedValue([
      { pid: 42, name: 'ChatGPT.exe', exePath: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex\\app\\ChatGPT.exe' }
    ])
    mocks.hasVisibleDesktopWindow.mockResolvedValue(false)
    mocks.listAccounts.mockReturnValue({
      accounts: [{ id: 'acc-1', email: 'a@test.com', planType: 'free', status: 'ok', lastQuotaSnapshot: null }],
      activeAccountId: 'acc-1',
      liveAuthPresent: true
    })

    await boot()
    const handler = mocks.ipcHandlers.get('accounts:switch')
    expect(handler).toBeTypeOf('function')
    await handler!({}, 'acc-1', { restart: true })

    expect(mocks.switchAccount).toHaveBeenCalledWith('acc-1', expect.any(Object))
    expect(mocks.restartCodex).not.toHaveBeenCalled()
    expect(mocks.stopCodexProcesses).toHaveBeenCalledWith(undefined, expect.any(Object), 'desktop')
  })

  it('does not launch Desktop App on manual switch when it is not running', async () => {
    mocks.listCodexProcesses.mockResolvedValue([])
    mocks.hasVisibleDesktopWindow.mockResolvedValue(false)
    mocks.listAccounts.mockReturnValue({
      accounts: [{ id: 'acc-1', email: 'a@test.com', planType: 'free', status: 'ok', lastQuotaSnapshot: null }],
      activeAccountId: 'acc-1',
      liveAuthPresent: true
    })

    await boot()
    const handler = mocks.ipcHandlers.get('accounts:switch')
    expect(handler).toBeTypeOf('function')
    await handler!({}, 'acc-1', { restart: true })

    expect(mocks.restartCodex).not.toHaveBeenCalled()
    expect(mocks.stopCodexProcesses).not.toHaveBeenCalled()
  })

  it('auto-switches back from FREE to available paid account when paid 5h resets', async () => {
    const now = Math.floor(Date.now() / 1000)
    mocks.autoSwitchSettings.enabled = true
    mocks.autoSwitchSettings.includeFree = true
    mocks.refreshAutomatically.mockResolvedValue(true)
    mocks.listAccounts.mockReturnValue({
      accounts: [
        {
          id: 'free-active',
          email: 'free@test.com',
          planType: 'free',
          status: 'ok',
          lastQuotaSnapshot: {
            limitId: 'codex',
            limitName: null,
            primary: { usedPercent: 20, resetsAt: now + 10 * 86400, windowDurationMins: 43200 },
            secondary: null,
            credits: null,
            planType: 'free',
            refreshedAt: '2026-12-29T06:00:00.000Z'
          }
        },
        {
          id: 'plus-reset',
          email: 'plus@test.com',
          planType: 'plus',
          status: 'ok',
          lastQuotaSnapshot: {
            limitId: 'codex',
            limitName: null,
            primary: { usedPercent: 0, resetsAt: now + 18000, windowDurationMins: 300 },
            secondary: { usedPercent: 16, resetsAt: now + 5 * 86400, windowDurationMins: 10080 },
            credits: null,
            planType: 'plus',
            refreshedAt: '2026-12-29T06:00:00.000Z'
          }
        }
      ],
      activeAccountId: 'free-active',
      liveAuthPresent: true
    })

    await boot()
    await vi.advanceTimersByTimeAsync(1500)
    expect(mocks.switchAccount).toHaveBeenCalledWith('plus-reset', expect.any(Object))
  })

  it('ignores delayed exhaustion signals from retired accounts and prevents ping-pong', async () => {
    const now = Math.floor(Date.now() / 1000)
    const freshIso = new Date(now * 1000).toISOString()
    mocks.autoSwitchSettings.enabled = true
    mocks.autoSwitchSettings.includeFree = false
    mocks.autoWarmupSettings.enabled = false
    const state = {
      accounts: [
        {
          id: 'acc-a',
          email: 'a@test.com',
          workspaceId: 'ws-a',
          planType: 'team',
          status: 'ok',
          lastRefreshedAt: freshIso,
          lastQuotaSnapshot: {
            limitId: 'codex',
            limitName: null,
            primary: { usedPercent: 98, resetsAt: now + 3600, windowDurationMins: 300 },
            secondary: { usedPercent: 10, resetsAt: now + 86400, windowDurationMins: 10080 },
            credits: null,
            planType: 'team',
            refreshedAt: freshIso
          }
        },
        {
          id: 'acc-b',
          email: 'b@test.com',
          workspaceId: 'ws-b',
          planType: 'team',
          status: 'ok',
          lastRefreshedAt: freshIso,
          lastQuotaSnapshot: {
            limitId: 'codex',
            limitName: null,
            primary: { usedPercent: 0, resetsAt: now + 3600, windowDurationMins: 300 },
            secondary: { usedPercent: 10, resetsAt: now + 86400 + 60, windowDurationMins: 10080 },
            credits: null,
            planType: 'team',
            refreshedAt: freshIso
          }
        },
        {
          id: 'acc-c',
          email: 'c@test.com',
          workspaceId: 'ws-c',
          planType: 'team',
          status: 'ok',
          lastRefreshedAt: freshIso,
          lastQuotaSnapshot: {
            limitId: 'codex',
            limitName: null,
            primary: { usedPercent: 0, resetsAt: now + 3600, windowDurationMins: 300 },
            secondary: { usedPercent: 10, resetsAt: now + 86400 + 120, windowDurationMins: 10080 },
            credits: null,
            planType: 'team',
            refreshedAt: freshIso
          }
        }
      ],
      activeAccountId: 'acc-a' as string | null,
      liveAuthPresent: true
    }
    mocks.listAccounts.mockImplementation(() => state)
    mocks.switchAccount.mockImplementation(async (targetId: string) => {
      state.activeAccountId = targetId
      return { success: true, activeAccountId: targetId, backupPath: null, warning: '' }
    })

    await boot()
    expect(mocks.sessionWatcherOnSignal).toBeTypeOf('function')

    mocks.sessionWatcherOnSignal!({
      kind: 'usage_limit_exceeded',
      tsMs: Date.now(),
      filePath: 'rollout-a1.jsonl',
      accountWorkspaceId: 'ws-a',
      sessionStartedAtMs: Date.now() - 60_000
    })
    await vi.advanceTimersByTimeAsync(50)
    expect(state.activeAccountId).toBe('acc-b')
    expect(state.accounts[0].lastQuotaSnapshot.primary.usedPercent).toBe(100)
    expect(mocks.refreshOne).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(20_000)
    mocks.sessionWatcherOnSignal!({
      kind: 'usage_limit_exceeded',
      tsMs: Date.now(),
      filePath: 'rollout-a2.jsonl',
      accountWorkspaceId: 'ws-a',
      sessionStartedAtMs: Date.now() - 300_000
    })
    await vi.advanceTimersByTimeAsync(50)
    expect(state.activeAccountId).toBe('acc-b')
    expect(mocks.switchAccount).toHaveBeenCalledTimes(1)
  })

  it('updates local quota without API calls, drains to 0%, and handles chained exhaustion within 10 seconds', async () => {
    const now = Math.floor(Date.now() / 1000)
    const freshIso = new Date(now * 1000).toISOString()
    mocks.autoSwitchSettings.enabled = true
    mocks.autoSwitchSettings.includeFree = false
    mocks.autoWarmupSettings.enabled = false
    const state = {
      accounts: [
        {
          id: 'acc-a',
          email: 'a@test.com',
          workspaceId: 'ws-a',
          planType: 'team',
          status: 'ok',
          lastRefreshedAt: freshIso,
          lastQuotaSnapshot: {
            limitId: 'codex',
            limitName: null,
            primary: { usedPercent: 50, resetsAt: now + 3600, windowDurationMins: 300 },
            secondary: { usedPercent: 10, resetsAt: now + 86400, windowDurationMins: 10080 },
            credits: null,
            planType: 'team',
            refreshedAt: freshIso
          }
        },
        {
          id: 'acc-b',
          email: 'b@test.com',
          workspaceId: 'ws-b',
          planType: 'team',
          status: 'ok',
          lastRefreshedAt: freshIso,
          lastQuotaSnapshot: {
            limitId: 'codex',
            limitName: null,
            primary: { usedPercent: 95, resetsAt: now + 3600, windowDurationMins: 300 },
            secondary: { usedPercent: 10, resetsAt: now + 86400 + 60, windowDurationMins: 10080 },
            credits: null,
            planType: 'team',
            refreshedAt: freshIso
          }
        },
        {
          id: 'acc-c',
          email: 'c@test.com',
          workspaceId: 'ws-c',
          planType: 'team',
          status: 'ok',
          lastRefreshedAt: freshIso,
          lastQuotaSnapshot: {
            limitId: 'codex',
            limitName: null,
            primary: { usedPercent: 0, resetsAt: now + 3600, windowDurationMins: 300 },
            secondary: { usedPercent: 10, resetsAt: now + 86400 + 120, windowDurationMins: 10080 },
            credits: null,
            planType: 'team',
            refreshedAt: freshIso
          }
        }
      ],
      activeAccountId: 'acc-a' as string | null,
      liveAuthPresent: true
    }
    mocks.listAccounts.mockImplementation(() => state)
    mocks.switchAccount.mockImplementation(async (targetId: string) => {
      state.activeAccountId = targetId
      return { success: true, activeAccountId: targetId, backupPath: null, warning: '' }
    })

    await boot()
    mocks.sessionWatcherOnSignal!({
      kind: 'quota_update',
      tsMs: Date.now(),
      filePath: 'rollout-a.jsonl',
      accountWorkspaceId: 'ws-a',
      sessionStartedAtMs: Date.now() - 10_000,
      limitId: 'codex',
      planType: 'team',
      primary: { usedPercent: 98, windowDurationMins: 300, resetsAt: now + 3600 },
      secondary: { usedPercent: 15, windowDurationMins: 10080, resetsAt: now + 86400 },
      primaryUsedPercent: 98,
      secondaryUsedPercent: 15
    })
    await vi.advanceTimersByTimeAsync(50)
    expect(state.accounts[0].lastQuotaSnapshot.primary.usedPercent).toBe(98)
    expect(state.activeAccountId).toBe('acc-a')
    expect(mocks.switchAccount).not.toHaveBeenCalled()
    expect(mocks.refreshOne).not.toHaveBeenCalled()

    mocks.sessionWatcherOnSignal!({
      kind: 'quota_exhausted',
      tsMs: Date.now(),
      filePath: 'rollout-a.jsonl',
      accountWorkspaceId: 'ws-a',
      sessionStartedAtMs: Date.now() - 10_000,
      limitId: 'codex',
      planType: 'team',
      primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: now + 3600 },
      secondary: { usedPercent: 16, windowDurationMins: 10080, resetsAt: now + 86400 },
      primaryUsedPercent: 100,
      secondaryUsedPercent: 16,
      rateLimitReachedType: null
    })
    await vi.advanceTimersByTimeAsync(50)
    expect(state.activeAccountId).toBe('acc-b')

    await vi.advanceTimersByTimeAsync(3000)
    mocks.sessionWatcherOnSignal!({
      kind: 'usage_limit_exceeded',
      tsMs: Date.now(),
      filePath: 'rollout-b.jsonl',
      accountWorkspaceId: 'ws-b',
      sessionStartedAtMs: Date.now() - 1000
    })
    await vi.advanceTimersByTimeAsync(50)
    expect(state.activeAccountId).toBe('acc-c')
    expect(mocks.switchAccount).toHaveBeenCalledTimes(2)
    expect(mocks.refreshOne).not.toHaveBeenCalled()
  })

  it('queues exhaustion switch during 5h warmup and yields warmup immediately after current account', async () => {
    const now = Math.floor(Date.now() / 1000)
    const freshIso = new Date(now * 1000).toISOString()
    mocks.autoSwitchSettings.enabled = true
    mocks.autoSwitchSettings.includeFree = false
    mocks.autoWarmupSettings.enabled = true
    mocks.refreshAutomatically.mockResolvedValue(true)

    let releaseFirstWarmup!: () => void
    const firstWarmupGate = new Promise<void>((resolve) => {
      releaseFirstWarmup = resolve
    })

    const state = {
      accounts: [
        {
          id: 'active-a',
          email: 'a@test.com',
          workspaceId: 'ws-a',
          planType: 'team',
          status: 'ok',
          lastRefreshedAt: freshIso,
          lastQuotaSnapshot: {
            limitId: 'codex',
            limitName: null,
            primary: { usedPercent: 40, resetsAt: now + 3600, windowDurationMins: 300 },
            secondary: { usedPercent: 10, resetsAt: now + 86400, windowDurationMins: 10080 },
            credits: null,
            planType: 'team',
            refreshedAt: freshIso
          }
        },
        {
          id: 'backup-b',
          email: 'b@test.com',
          workspaceId: 'ws-b',
          planType: 'team',
          status: 'ok',
          lastRefreshedAt: freshIso,
          lastQuotaSnapshot: {
            limitId: 'codex',
            limitName: null,
            primary: { usedPercent: 10, resetsAt: now + 3600, windowDurationMins: 300 },
            secondary: { usedPercent: 10, resetsAt: now + 86400 + 60, windowDurationMins: 10080 },
            credits: null,
            planType: 'team',
            refreshedAt: freshIso
          }
        },
        {
          id: 'warmup-1',
          email: 'w1@test.com',
          workspaceId: 'ws-w1',
          planType: 'team',
          status: 'ok',
          lastRefreshedAt: freshIso,
          lastQuotaSnapshot: {
            limitId: 'codex',
            limitName: null,
            primary: { usedPercent: 100, resetsAt: now - 30, windowDurationMins: 300 },
            secondary: { usedPercent: 10, resetsAt: now + 86400 * 2, windowDurationMins: 10080 },
            credits: null,
            planType: 'team',
            refreshedAt: freshIso
          }
        },
        {
          id: 'warmup-2',
          email: 'w2@test.com',
          workspaceId: 'ws-w2',
          planType: 'team',
          status: 'ok',
          lastRefreshedAt: freshIso,
          lastQuotaSnapshot: {
            limitId: 'codex',
            limitName: null,
            primary: { usedPercent: 100, resetsAt: now - 20, windowDurationMins: 300 },
            secondary: { usedPercent: 10, resetsAt: now + 86400 * 3, windowDurationMins: 10080 },
            credits: null,
            planType: 'team',
            refreshedAt: freshIso
          }
        }
      ],
      activeAccountId: 'active-a' as string | null,
      liveAuthPresent: true
    }
    mocks.listAccounts.mockImplementation(() => state)
    mocks.switchAccount.mockImplementation(async (targetId: string) => {
      state.activeAccountId = targetId
      return { success: true, activeAccountId: targetId, backupPath: null, warning: '' }
    })
    mocks.refreshOne.mockImplementation(async (id: string) => state.accounts.find((a) => a.id === id))
    mocks.warmupOne.mockImplementation(async (id: string) => {
      if (id === 'warmup-1') await firstWarmupGate
      return { account: state.accounts.find((a) => a.id === id), mode: 'warmed', message: 'ok' }
    })

    await boot()
    await vi.advanceTimersByTimeAsync(1500)
    expect(mocks.warmupOne).toHaveBeenCalledTimes(1)
    expect(mocks.warmupOne).toHaveBeenCalledWith('warmup-1')

    mocks.sessionWatcherOnSignal!({
      kind: 'usage_limit_exceeded',
      tsMs: Date.now(),
      filePath: 'rollout-a.jsonl',
      accountWorkspaceId: 'ws-a',
      sessionStartedAtMs: Date.now() - 10_000
    })
    expect(state.activeAccountId).toBe('active-a')

    releaseFirstWarmup()
    await vi.advanceTimersByTimeAsync(50)
    expect(mocks.warmupOne).toHaveBeenCalledTimes(1)
    expect(state.activeAccountId).toBe('backup-b')
  })

  it('verifies stale switch candidates on demand and falls back to the next healthy candidate', async () => {
    const now = Math.floor(Date.now() / 1000)
    const freshIso = new Date(now * 1000).toISOString()
    const staleIso = new Date((now - 45 * 60) * 1000).toISOString()
    mocks.autoSwitchSettings.enabled = true
    mocks.autoSwitchSettings.includeFree = false
    mocks.autoWarmupSettings.enabled = false
    const state = {
      accounts: [
        {
          id: 'acc-a',
          email: 'a@test.com',
          workspaceId: 'ws-a',
          planType: 'team',
          status: 'ok',
          lastRefreshedAt: freshIso,
          lastQuotaSnapshot: {
            limitId: 'codex',
            limitName: null,
            primary: { usedPercent: 98, resetsAt: now + 3600, windowDurationMins: 300 },
            secondary: { usedPercent: 10, resetsAt: now + 86400, windowDurationMins: 10080 },
            credits: null,
            planType: 'team',
            refreshedAt: freshIso
          }
        },
        {
          id: 'stale-dead',
          email: 'b@test.com',
          workspaceId: 'ws-b',
          planType: 'team',
          status: 'ok',
          lastRefreshedAt: staleIso,
          lastQuotaSnapshot: {
            limitId: 'codex',
            limitName: null,
            primary: { usedPercent: 10, resetsAt: now + 3600, windowDurationMins: 300 },
            secondary: { usedPercent: 10, resetsAt: now + 86400 + 30, windowDurationMins: 10080 },
            credits: null,
            planType: 'team',
            refreshedAt: staleIso
          }
        },
        {
          id: 'fresh-ok',
          email: 'c@test.com',
          workspaceId: 'ws-c',
          planType: 'team',
          status: 'ok',
          lastRefreshedAt: freshIso,
          lastQuotaSnapshot: {
            limitId: 'codex',
            limitName: null,
            primary: { usedPercent: 20, resetsAt: now + 3600, windowDurationMins: 300 },
            secondary: { usedPercent: 10, resetsAt: now + 86400 + 90, windowDurationMins: 10080 },
            credits: null,
            planType: 'team',
            refreshedAt: freshIso
          }
        }
      ],
      activeAccountId: 'acc-a' as string | null,
      liveAuthPresent: true
    }
    mocks.listAccounts.mockImplementation(() => state)
    mocks.switchAccount.mockImplementation(async (targetId: string) => {
      state.activeAccountId = targetId
      return { success: true, activeAccountId: targetId, backupPath: null, warning: '' }
    })
    mocks.refreshOne.mockImplementation(async (id: string) => {
      const target = state.accounts.find((a) => a.id === id)!
      if (id === 'stale-dead') {
        target.lastRefreshedAt = freshIso
        target.lastQuotaSnapshot.primary.usedPercent = 100
      }
      return target
    })

    await boot()
    mocks.sessionWatcherOnSignal!({
      kind: 'usage_limit_exceeded',
      tsMs: Date.now(),
      filePath: 'rollout-a.jsonl',
      accountWorkspaceId: 'ws-a',
      sessionStartedAtMs: Date.now() - 10_000
    })
    await vi.advanceTimersByTimeAsync(50)
    expect(mocks.refreshOne).toHaveBeenCalledTimes(1)
    expect(mocks.refreshOne).toHaveBeenCalledWith('stale-dead')
    expect(state.activeAccountId).toBe('fresh-ok')
  })

  it('ignores duplicate exhaustion signal from source account arriving mid-switch so new active account is untouched', async () => {
    const now = Math.floor(Date.now() / 1000)
    const freshIso = new Date(now * 1000).toISOString()
    mocks.autoSwitchSettings.enabled = true
    mocks.autoSwitchSettings.includeFree = false
    mocks.autoWarmupSettings.enabled = false

    let releaseSwitch!: () => void
    const switchGate = new Promise<void>((resolve) => {
      releaseSwitch = resolve
    })

    const state = {
      accounts: [
        {
          id: 'acc-a',
          email: 'a@test.com',
          workspaceId: 'ws-a',
          planType: 'team',
          status: 'ok',
          lastRefreshedAt: freshIso,
          lastQuotaSnapshot: {
            limitId: 'codex',
            limitName: null,
            primary: { usedPercent: 95, resetsAt: now + 3600, windowDurationMins: 300 },
            secondary: { usedPercent: 10, resetsAt: now + 86400, windowDurationMins: 10080 },
            credits: null,
            planType: 'team',
            refreshedAt: freshIso
          }
        },
        {
          id: 'acc-b',
          email: 'b@test.com',
          workspaceId: 'ws-b',
          planType: 'team',
          status: 'ok',
          lastRefreshedAt: freshIso,
          lastQuotaSnapshot: {
            limitId: 'codex',
            limitName: null,
            primary: { usedPercent: 10, resetsAt: now + 3600, windowDurationMins: 300 },
            secondary: { usedPercent: 10, resetsAt: now + 86400 + 60, windowDurationMins: 10080 },
            credits: null,
            planType: 'team',
            refreshedAt: freshIso
          }
        },
        {
          id: 'acc-c',
          email: 'c@test.com',
          workspaceId: 'ws-c',
          planType: 'team',
          status: 'ok',
          lastRefreshedAt: freshIso,
          lastQuotaSnapshot: {
            limitId: 'codex',
            limitName: null,
            primary: { usedPercent: 10, resetsAt: now + 3600, windowDurationMins: 300 },
            secondary: { usedPercent: 10, resetsAt: now + 86400 + 120, windowDurationMins: 10080 },
            credits: null,
            planType: 'team',
            refreshedAt: freshIso
          }
        }
      ],
      activeAccountId: 'acc-a' as string | null,
      liveAuthPresent: true
    }
    mocks.listAccounts.mockImplementation(() => state)
    mocks.switchAccount.mockImplementation(async (targetId: string) => {
      if (targetId === 'acc-b') await switchGate
      state.activeAccountId = targetId
      return { success: true, activeAccountId: targetId, backupPath: null, warning: '' }
    })

    await boot()
    mocks.sessionWatcherOnSignal!({
      kind: 'usage_limit_exceeded',
      tsMs: Date.now(),
      filePath: 'rollout-a1.jsonl',
      accountWorkspaceId: 'ws-a',
      sessionStartedAtMs: Date.now() - 10_000
    })
    await Promise.resolve()
    await Promise.resolve()

    mocks.sessionWatcherOnSignal!({
      kind: 'usage_limit_exceeded',
      tsMs: Date.now() + 100,
      filePath: 'rollout-a2.jsonl',
      accountWorkspaceId: 'ws-a',
      sessionStartedAtMs: Date.now() - 10_000
    })

    releaseSwitch()
    await vi.advanceTimersByTimeAsync(100)
    expect(state.activeAccountId).toBe('acc-b')
    expect(mocks.switchAccount).toHaveBeenCalledTimes(1)
  })

  it('refreshes due reset paid account on 30s tick and switches even when active account is an exhausted paid account', async () => {
    const now = Math.floor(Date.now() / 1000)
    const freshIso = new Date(now * 1000).toISOString()
    mocks.autoSwitchSettings.enabled = true
    mocks.autoSwitchSettings.includeFree = false
    mocks.autoWarmupSettings.enabled = false

    const state = {
      accounts: [
        {
          id: 'paid-exhausted',
          email: 'a@test.com',
          workspaceId: 'ws-a',
          planType: 'team',
          status: 'ok',
          lastRefreshedAt: freshIso,
          lastQuotaSnapshot: {
            limitId: 'codex',
            limitName: null,
            primary: { usedPercent: 100, resetsAt: now + 7200, windowDurationMins: 300 },
            secondary: { usedPercent: 20, resetsAt: now + 86400, windowDurationMins: 10080 },
            credits: null,
            planType: 'team',
            refreshedAt: freshIso
          }
        },
        {
          id: 'paid-due',
          email: 'b@test.com',
          workspaceId: 'ws-b',
          planType: 'team',
          status: 'ok',
          lastRefreshedAt: freshIso,
          lastQuotaSnapshot: {
            limitId: 'codex',
            limitName: null,
            primary: { usedPercent: 100, resetsAt: now - 10, windowDurationMins: 300 },
            secondary: { usedPercent: 20, resetsAt: now + 86400 + 60, windowDurationMins: 10080 },
            credits: null,
            planType: 'team',
            refreshedAt: freshIso
          }
        }
      ],
      activeAccountId: 'paid-exhausted' as string | null,
      liveAuthPresent: true
    }
    mocks.listAccounts.mockImplementation(() => state)
    mocks.switchAccount.mockImplementation(async (targetId: string) => {
      state.activeAccountId = targetId
      return { success: true, activeAccountId: targetId, backupPath: null, warning: '' }
    })
    mocks.refreshOne.mockImplementation(async (id: string) => {
      const target = state.accounts.find((a) => a.id === id)!
      if (id === 'paid-due') {
        target.lastRefreshedAt = freshIso
        target.lastQuotaSnapshot.primary = { usedPercent: 0, resetsAt: now + 18000, windowDurationMins: 300 }
      }
      return target
    })

    await boot()
    await vi.advanceTimersByTimeAsync(3100)
    expect(mocks.refreshOne).toHaveBeenCalledWith('paid-due')
    expect(state.activeAccountId).toBe('paid-due')
  })

  it('preempts healthy active account when priority account is set and forces switch back via exact countdown', async () => {
    const now = Math.floor(Date.now() / 1000)
    const freshIso = new Date(now * 1000).toISOString()
    mocks.autoSwitchSettings.enabled = true
    mocks.autoSwitchSettings.includeFree = false
    mocks.autoWarmupSettings.enabled = false

    const state = {
      accounts: [
        {
          id: 'paid-a',
          email: 'a@test.com',
          workspaceId: 'ws-a',
          planType: 'team',
          status: 'ok',
          lastRefreshedAt: freshIso,
          lastQuotaSnapshot: {
            limitId: 'codex',
            limitName: null,
            primary: { usedPercent: 20, resetsAt: now + 3600, windowDurationMins: 300 },
            secondary: { usedPercent: 10, resetsAt: now + 86400, windowDurationMins: 10080 },
            credits: null,
            planType: 'team',
            refreshedAt: freshIso
          }
        },
        {
          id: 'priority-p',
          email: 'p@test.com',
          workspaceId: 'ws-p',
          planType: 'plus',
          status: 'ok',
          lastRefreshedAt: freshIso,
          lastQuotaSnapshot: {
            limitId: 'codex',
            limitName: null,
            primary: { usedPercent: 30, resetsAt: now + 120, windowDurationMins: 300 },
            secondary: { usedPercent: 10, resetsAt: now + 86400 * 5, windowDurationMins: 10080 },
            credits: null,
            planType: 'plus',
            refreshedAt: freshIso
          }
        }
      ],
      activeAccountId: 'paid-a' as string | null,
      liveAuthPresent: true
    }
    mocks.listAccounts.mockImplementation(() => state)
    mocks.switchAccount.mockImplementation(async (targetId: string) => {
      state.activeAccountId = targetId
      return { success: true, activeAccountId: targetId, backupPath: null, warning: '' }
    })
    mocks.refreshOne.mockImplementation(async (id: string) => {
      const target = state.accounts.find((a) => a.id === id)!
      if (id === 'priority-p') {
        const curSec = Math.floor(Date.now() / 1000)
        const curIso = new Date(curSec * 1000).toISOString()
        target.lastRefreshedAt = curIso
        target.lastQuotaSnapshot.refreshedAt = curIso
        target.lastQuotaSnapshot.primary = { usedPercent: 0, resetsAt: curSec + 18000, windowDurationMins: 300 }
      }
      return target
    })

    await boot()
    const setAutoSwitch = mocks.ipcHandlers.get('settings:setAutoSwitch')!
    await setAutoSwitch({}, { enabled: true, priorityAccountId: 'priority-p' })
    await vi.advanceTimersByTimeAsync(50)
    expect(state.activeAccountId).toBe('priority-p')

    mocks.sessionWatcherOnSignal!({
      kind: 'quota_exhausted',
      tsMs: Date.now(),
      filePath: 'rollout-p.jsonl',
      accountWorkspaceId: 'ws-p',
      sessionStartedAtMs: Date.now() - 1000,
      limitId: 'codex',
      planType: 'plus',
      primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: now + 120 },
      secondary: { usedPercent: 15, windowDurationMins: 10080, resetsAt: now + 86400 * 5 },
      primaryUsedPercent: 100,
      secondaryUsedPercent: 15,
      rateLimitReachedType: null
    })
    await vi.advanceTimersByTimeAsync(50)
    expect(state.activeAccountId).toBe('paid-a')

    await vi.advanceTimersByTimeAsync(123_500)
    expect(mocks.refreshOne).toHaveBeenCalledWith('priority-p')
    expect(state.activeAccountId).toBe('priority-p')
  })

  it('forces switch back from FREE to 5h paid on exact countdown and retries within 1 minute on server reset lag', async () => {
    const now = Math.floor(Date.now() / 1000)
    const freshIso = new Date(now * 1000).toISOString()
    mocks.autoSwitchSettings.enabled = true
    mocks.autoSwitchSettings.includeFree = true
    mocks.autoWarmupSettings.enabled = false

    let paidRefreshCount = 0
    const state = {
      accounts: [
        {
          id: 'free-active',
          email: 'free@test.com',
          workspaceId: 'ws-f',
          planType: 'free',
          status: 'ok',
          lastRefreshedAt: freshIso,
          lastQuotaSnapshot: {
            limitId: 'codex',
            limitName: null,
            primary: { usedPercent: 20, resetsAt: now + 86400 * 20, windowDurationMins: 43200 },
            secondary: null,
            credits: null,
            planType: 'free',
            refreshedAt: freshIso
          }
        },
        {
          id: 'paid-5h',
          email: 'paid@test.com',
          workspaceId: 'ws-p',
          planType: 'team',
          status: 'ok',
          lastRefreshedAt: freshIso,
          lastQuotaSnapshot: {
            limitId: 'codex',
            limitName: null,
            primary: { usedPercent: 100, resetsAt: now + 10, windowDurationMins: 300 },
            secondary: { usedPercent: 20, resetsAt: now + 86400 * 5, windowDurationMins: 10080 },
            credits: null,
            planType: 'team',
            refreshedAt: freshIso
          }
        }
      ],
      activeAccountId: 'free-active' as string | null,
      liveAuthPresent: true
    }
    mocks.listAccounts.mockImplementation(() => state)
    mocks.switchAccount.mockImplementation(async (targetId: string) => {
      state.activeAccountId = targetId
      return { success: true, activeAccountId: targetId, backupPath: null, warning: '' }
    })
    mocks.refreshOne.mockImplementation(async (id: string) => {
      const target = state.accounts.find((a) => a.id === id)!
      if (id === 'paid-5h') {
        paidRefreshCount += 1
        const curSec = Math.floor(Date.now() / 1000)
        const curIso = new Date(curSec * 1000).toISOString()
        target.lastRefreshedAt = curIso
        target.lastQuotaSnapshot.refreshedAt = curIso
        if (paidRefreshCount >= 2) {
          target.lastQuotaSnapshot.primary = { usedPercent: 0, resetsAt: curSec + 18000, windowDurationMins: 300 }
        }
      }
      return target
    })

    await boot()
    await vi.advanceTimersByTimeAsync(13_500)
    expect(paidRefreshCount).toBe(1)
    expect(state.activeAccountId).toBe('free-active')

    await vi.advanceTimersByTimeAsync(30_000)
    expect(paidRefreshCount).toBe(2)
    expect(state.activeAccountId).toBe('paid-5h')
  })

  it('clears priorityAccountId when deleting the priority account', async () => {
    mocks.autoSwitchSettings.enabled = true
    mocks.autoSwitchSettings.priorityAccountId = 'acc-del'
    await boot()
    const delHandler = mocks.ipcHandlers.get('accounts:delete')!
    await delHandler({}, 'acc-del')
    expect(mocks.autoSwitchSettings.priorityAccountId).toBeNull()
  })

  it('preempts paid to FREE when preferFree is enabled, falls back to paid at 0%, and returns to FREE on reset', async () => {
    const now = Math.floor(Date.now() / 1000)
    const freshIso = new Date(now * 1000).toISOString()
    mocks.autoSwitchSettings.enabled = true
    mocks.autoSwitchSettings.includeFree = true
    mocks.autoSwitchSettings.preferFree = false
    mocks.autoWarmupSettings.enabled = false

    const state = {
      accounts: [
        {
          id: 'paid-a',
          email: 'paid@test.com',
          workspaceId: 'ws-p',
          planType: 'team',
          status: 'ok',
          lastRefreshedAt: freshIso,
          lastQuotaSnapshot: {
            limitId: 'codex',
            limitName: null,
            primary: { usedPercent: 20, resetsAt: now + 3600, windowDurationMins: 300 },
            secondary: { usedPercent: 10, resetsAt: now + 86400 * 5, windowDurationMins: 10080 },
            credits: null,
            planType: 'team',
            refreshedAt: freshIso
          }
        },
        {
          id: 'free-a',
          email: 'free@test.com',
          workspaceId: 'ws-f',
          planType: 'free',
          status: 'ok',
          lastRefreshedAt: freshIso,
          lastQuotaSnapshot: {
            limitId: 'codex',
            limitName: null,
            primary: { usedPercent: 30, resetsAt: now + 90, windowDurationMins: 43200 },
            secondary: null,
            credits: null,
            planType: 'free',
            refreshedAt: freshIso
          }
        }
      ],
      activeAccountId: 'paid-a' as string | null,
      liveAuthPresent: true
    }
    mocks.listAccounts.mockImplementation(() => state)
    mocks.switchAccount.mockImplementation(async (targetId: string) => {
      state.activeAccountId = targetId
      return { success: true, activeAccountId: targetId, backupPath: null, warning: '' }
    })
    mocks.refreshOne.mockImplementation(async (id: string) => {
      const target = state.accounts.find((a) => a.id === id)!
      if (id === 'free-a') {
        const curSec = Math.floor(Date.now() / 1000)
        const curIso = new Date(curSec * 1000).toISOString()
        target.lastRefreshedAt = curIso
        target.lastQuotaSnapshot.refreshedAt = curIso
        target.lastQuotaSnapshot.primary = {
          usedPercent: 0,
          resetsAt: curSec + 86400 * 30,
          windowDurationMins: 43200
        }
      }
      return target
    })

    await boot()
    const setAutoSwitch = mocks.ipcHandlers.get('settings:setAutoSwitch')!
    await setAutoSwitch({}, { enabled: true, includeFree: true, preferFree: true })
    await vi.advanceTimersByTimeAsync(50)
    expect(state.activeAccountId).toBe('free-a')

    mocks.sessionWatcherOnSignal!({
      kind: 'quota_exhausted',
      tsMs: Date.now(),
      filePath: 'rollout-free.jsonl',
      accountWorkspaceId: 'ws-f',
      sessionStartedAtMs: Date.now() - 1000,
      limitId: 'codex',
      planType: 'free',
      primary: { usedPercent: 100, windowDurationMins: 43200, resetsAt: now + 90 },
      secondary: null,
      primaryUsedPercent: 100,
      secondaryUsedPercent: null,
      rateLimitReachedType: null
    })
    await vi.advanceTimersByTimeAsync(50)
    expect(state.activeAccountId).toBe('paid-a')

    await vi.advanceTimersByTimeAsync(93_500)
    expect(mocks.refreshOne).toHaveBeenCalledWith('free-a')
    expect(state.activeAccountId).toBe('free-a')

    await setAutoSwitch({}, { preferFree: false })
    await vi.advanceTimersByTimeAsync(50)
    expect(state.activeAccountId).toBe('paid-a')
  })

  it('resets preferFree to false when includeFree is unchecked', async () => {
    mocks.autoSwitchSettings.enabled = true
    mocks.autoSwitchSettings.includeFree = true
    mocks.autoSwitchSettings.preferFree = true
    await boot()
    const setAutoSwitch = mocks.ipcHandlers.get('settings:setAutoSwitch')!
    const next = await setAutoSwitch({}, { includeFree: false })
    expect(next.includeFree).toBe(false)
    expect(next.preferFree).toBe(false)
  })
})
