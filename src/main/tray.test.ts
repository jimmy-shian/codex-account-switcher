import { EventEmitter } from 'events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SavedAccount } from '@shared/types'

const mocks = vi.hoisted(() => ({
  trayInstances: [] as Array<EventEmitter & { setToolTip: ReturnType<typeof vi.fn>; popUpContextMenu: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn> }>,
  buildFromTemplate: vi.fn((template: unknown[]) => template)
}))

vi.mock('electron', () => ({
  Menu: { buildFromTemplate: mocks.buildFromTemplate },
  nativeImage: { createFromPath: () => ({}) },
  Tray: class extends EventEmitter {
    setToolTip = vi.fn()
    popUpContextMenu = vi.fn()
    destroy = vi.fn()
    constructor() {
      super()
      mocks.trayInstances.push(this)
    }
  }
}))

import { toTraditional } from '@shared/i18n'

vi.mock('./settings', () => ({
  getAutoSwitchSettings: () => ({ enabled: true, includeFree: false }),
  getLocale: () => 'zh-TW',
  mainText: (text: string) => toTraditional(text)
}))

import { buildTrayMenuTemplate, createTray, destroyTray } from './tray'

function makeAccount(id: string, email: string, resetsAt: number, workspaceName?: string): SavedAccount {
  return {
    id,
    email,
    planType: 'team',
    workspaceName,
    nickname: '',
    fingerprint: `fp-${id}`,
    encryptedAuthBlobRef: `blob-${id}.enc`,
    lastQuotaSnapshot: {
      limitId: 'codex',
      limitName: null,
      primary: { usedPercent: 20, resetsAt, windowDurationMins: 300 },
      secondary: null,
      credits: null,
      planType: 'team',
      refreshedAt: ''
    },
    status: 'ok',
    addedAt: '2026-01-01T00:00:00.000Z',
    lastRefreshedAt: '2026-01-01T00:00:00.000Z'
  }
}

describe('tray dynamic menu', () => {
  const originalResourcesPath = Object.getOwnPropertyDescriptor(process, 'resourcesPath')

  beforeEach(() => {
    Object.defineProperty(process, 'resourcesPath', { value: process.cwd(), configurable: true })
    mocks.trayInstances.length = 0
    mocks.buildFromTemplate.mockClear()
  })

  afterEach(() => {
    destroyTray()
    if (originalResourcesPath) Object.defineProperty(process, 'resourcesPath', originalResourcesPath)
    else Reflect.deleteProperty(process, 'resourcesPath')
  })

  it('rebuilds countdown menu on right-click and switches clicked inactive account', async () => {
    const now = 1_700_000_000
    const showMainWindow = vi.fn()
    const openResetPage = vi.fn()
    const switchAccount = vi.fn()
    const quitApp = vi.fn()
    const host = {
      showMainWindow,
      openResetPage,
      listAccounts: () => ({
        accounts: [
          makeAccount('active', 'a@test.com', now + 7200, 'R&D'),
          makeAccount('next', 'b@test.com', now + 1800, 'Team&Biz')
        ],
        activeAccountId: 'active'
      }),
      switchAccount,
      quitApp
    }

    const template = buildTrayMenuTemplate(host, now)
    const totalItem = template.find((item) => typeof item.label === 'string' && item.label.includes('總剩餘'))
    expect(totalItem?.enabled).toBe(false)
    expect(totalItem?.label).toBe('總剩餘 5h 160% · 2/2')
    const nextItem = template.find((item) => typeof item.label === 'string' && item.label.includes('b@test.com'))
    expect(nextItem?.checked).toBe(false)
    nextItem?.click?.(undefined as never, undefined, undefined as never)
    expect(switchAccount).not.toHaveBeenCalled()
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(switchAccount).toHaveBeenCalledWith('next')

    const activeItem = template.find((item) => typeof item.label === 'string' && item.label.includes('a@test.com'))
    expect(activeItem?.checked).toBe(true)
    activeItem?.click?.(undefined as never, undefined, undefined as never)
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(showMainWindow).toHaveBeenCalledOnce()

    createTray(host)
    const tray = mocks.trayInstances[0]
    tray.emit('right-click')
    expect(mocks.buildFromTemplate).toHaveBeenCalledOnce()
    expect(tray.popUpContextMenu).toHaveBeenCalledOnce()
  })

  it('ignores re-entrant right-click while context menu is open', () => {
    const now = 1_700_000_000
    const host = {
      showMainWindow: vi.fn(),
      openResetPage: vi.fn(),
      listAccounts: () => ({
        accounts: [makeAccount('active', 'a@test.com', now + 7200)],
        activeAccountId: 'active'
      }),
      switchAccount: vi.fn(),
      quitApp: vi.fn()
    }

    createTray(host)
    const tray = mocks.trayInstances[0]
    tray.popUpContextMenu.mockImplementationOnce(() => {
      tray.emit('right-click')
    })
    tray.emit('right-click')
    expect(mocks.buildFromTemplate).toHaveBeenCalledOnce()
    expect(tray.popUpContextMenu).toHaveBeenCalledOnce()
  })
})
