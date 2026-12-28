import { Menu, nativeImage, Tray, type MenuItemConstructorOptions, type NativeImage } from 'electron'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { formatTotalRemainingLabel, summarizeTotalRemainingQuota } from '@shared/auto-switch'
import { buildTrayResetEntries } from '@shared/reset-notify'
import type { SavedAccount } from '@shared/types'
import { getAutoSwitchSettings, getLocale, mainText } from './settings'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export interface TrayHost {
  showMainWindow: () => void
  openResetPage: () => void
  listAccounts: () => { accounts: SavedAccount[]; activeAccountId: string | null }
  switchAccount: (accountId: string) => void | Promise<void>
  quitApp: () => void
}

let tray: Tray | null = null
let balloonShown = false
let menuOpening = false

function defer(action: () => void): void {
  setImmediate(() => {
    try {
      action()
    } catch {
      return
    }
  })
}

function escapeMenuLabel(text: string): string {
  return text.replace(/&/g, '&&')
}

export function buildTrayMenuTemplate(
  host: TrayHost,
  nowSec = Math.floor(Date.now() / 1000)
): MenuItemConstructorOptions[] {
  const locale = getLocale()
  const { accounts, activeAccountId } = host.listAccounts()
  const { includeFree } = getAutoSwitchSettings()
  const totalSummary = summarizeTotalRemainingQuota(accounts, includeFree)
  const totalLabel = mainText(formatTotalRemainingLabel(totalSummary))
  const entries = buildTrayResetEntries(accounts, activeAccountId, locale, nowSec)
  const resetItems: MenuItemConstructorOptions[] =
    entries.length === 0
      ? [{ label: mainText('无即将重置账号'), enabled: false }]
      : entries.map((entry) => ({
          label: escapeMenuLabel(entry.label),
          type: 'checkbox',
          checked: entry.isActive,
          click: () =>
            defer(() => {
              if (entry.isActive) host.showMainWindow()
              else void host.switchAccount(entry.accountId)
            })
        }))

  return [
    { label: mainText('显示主窗口'), click: () => defer(() => host.showMainWindow()) },
    { label: mainText('即将重置'), click: () => defer(() => host.openResetPage()) },
    { type: 'separator' },
    { label: escapeMenuLabel(totalLabel), enabled: false },
    { type: 'separator' },
    ...resetItems,
    { type: 'separator' },
    { label: mainText('退出'), click: () => defer(() => host.quitApp()) }
  ]
}

export function resolveAppIcon(): string {
  const iconName = process.platform === 'win32' ? 'icon.ico' : 'icon.png'
  const candidates = [
    path.join(process.resourcesPath, 'build', iconName),
    path.join(process.resourcesPath, iconName),
    path.join(__dirname, '../../build', iconName),
    path.join(__dirname, '../../../build', iconName)
  ]
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? candidates[candidates.length - 1]
}

function resolveTrayImage(): NativeImage {
  return nativeImage.createFromPath(resolveAppIcon())
}

export function isTrayAvailable(): boolean {
  return tray != null
}

export function createTray(host: TrayHost): void {
  if (tray) return
  try {
    tray = new Tray(resolveTrayImage())
  } catch {
    tray = null
    return
  }
  tray.setToolTip(mainText('Codex 切号器'))
  tray.on('click', () => host.showMainWindow())
  tray.on('right-click', () => {
    if (!tray || menuOpening) return
    menuOpening = true
    try {
      const menu = Menu.buildFromTemplate(buildTrayMenuTemplate(host))
      tray.popUpContextMenu(menu)
    } catch {
      return
    } finally {
      menuOpening = false
    }
  })
}

export function updateTrayLocale(): void {
  try {
    tray?.setToolTip(mainText('Codex 切号器'))
  } catch {
    return
  }
}

export function notifyHiddenToTray(): void {
  if (balloonShown || !tray || process.platform !== 'win32') return
  balloonShown = true
  try {
    tray.displayBalloon({
      icon: resolveTrayImage(),
      title: mainText('Codex 切号器'),
      content: mainText('已缩小到系统托盘')
    })
  } catch {
    /* 气泡通知失败不影响功能 */
  }
}

export function destroyTray(): void {
  menuOpening = false
  try {
    tray?.destroy()
  } catch {
    /* ignore */
  }
  tray = null
}
