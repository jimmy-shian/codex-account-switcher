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
  switchAccount: vi.fn(async () => ({ success: true, activeAccountId: null as string | null, backupPath: null, warning: '' })),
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
  autoSwitchSettings: { enabled: false, includeFree: false },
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
    warmupOne = mocks.warmupOne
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
  setAutoSwitchSettings: vi.fn((patch: { enabled?: boolean; includeFree?: boolean }) => ({
    ...mocks.autoSwitchSettings,
    ...patch
  })),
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
    mocks.autoSwitchSettings.enabled = false
    mocks.autoSwitchSettings.includeFree = false
    mocks.autoWarmupSettings.enabled = true
    mocks.autoWarmupSettings.lastResetAt = {}
    mocks.autoWarmupSettings.cooldownUntil = {}
    mocks.autoWarmupSettings.lastWeeklyResetAt = {}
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

  it('refreshes quotas while the tray window is hibernated', async () => {
    mocks.refreshAutomatically.mockResolvedValue(true)
    await boot()
    const win = mocks.windows[0]
    expect(mocks.refreshAutomatically).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1500)
    expect(mocks.refreshAutomatically).toHaveBeenCalledOnce()
    expect(win.webContents.send).toHaveBeenCalledWith('accounts:updated')

    win.isDestroyed.mockReturnValue(true)
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(mocks.refreshAutomatically).toHaveBeenCalledTimes(2)
    expect(win.webContents.send).toHaveBeenCalledOnce()

    events.emit('before-quit')
    await vi.advanceTimersByTimeAsync(5 * 60_000)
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
})
