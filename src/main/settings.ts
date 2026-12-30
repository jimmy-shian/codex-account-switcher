import fs from 'fs'
import os from 'os'
import path from 'path'
import { app } from 'electron'
import { isUiLocale, localize, type UiLocale } from '@shared/i18n'
import { isThemeMode, type ThemeMode } from '@shared/theme'
import {
  isQuotaViewMode,
  type AutoSwitchSettings,
  type AutoWarmupSettings,
  type CodexTerminal,
  type ModelProfileSettings,
  type QuotaViewMode,
  type ResetNotificationSettings
} from '@shared/types'
import {
  DEFAULT_MODEL_PROFILE_SETTINGS,
  normalizeModelProfileSettings
} from '@shared/model-config'
import {
  DEFAULT_AUTO_WARMUP_SETTINGS,
  normalizeAutoWarmupLastResetAt,
  normalizeAutoWarmupSettings
} from '@shared/auto-warmup'
import {
  DEFAULT_AUTO_SWITCH_SETTINGS,
  normalizeAutoSwitchSettings
} from '@shared/auto-switch'
import {
  DEFAULT_RESET_NOTIFY_SETTINGS,
  normalizeResetNotifySettings
} from '@shared/reset-notify'

export type { CodexTerminal }

interface SettingsFile {
  version: 1
  locale: UiLocale
  theme?: ThemeMode
  quotaViewMode?: QuotaViewMode
  /** 空字串代表直連，不經 proxy */
  proxyUrl?: string
  /** 自訂 codex 執行檔路徑；空字串代表自動偵測 */
  codexExePath?: string
  /** 啟動 codex 的工作目錄；空字串代表當前目錄 */
  codexWorkDir?: string
  /** 啟動 codex 使用的終端機 */
  codexTerminal?: CodexTerminal
  /** 重啟 codex 前等待的毫秒數，讓舊程序優雅退出 */
  codexStopGraceMs?: number
  resetNotifyEnabled?: boolean
  resetNotifyThresholdsMins?: number[]
  autoSwitchEnabled?: boolean
  autoSwitchIncludeFree?: boolean
  autoSwitchPreferFree?: boolean
  autoSwitchPriorityAccountId?: string | null
  autoWarmup5hEnabled?: boolean
  autoWarmupLastResetAt?: Record<string, number>
  autoWarmupCooldownUntil?: Record<string, number>
  autoWarmupLastWeeklyResetAt?: Record<string, number>
  modelProfiles?: ModelProfileSettings
}

const DEFAULT_LOCALE: UiLocale = 'zh-CN'
const DEFAULT_PROXY_URL = ''
const DEFAULT_THEME: ThemeMode = 'system'
const DEFAULT_QUOTA_VIEW: QuotaViewMode = 'both'

function getSettingsPath(): string {
  return path.join(app.getPath('userData'), 'settings.json')
}

function readSettings(): Partial<SettingsFile> {
  try {
    const p = getSettingsPath()
    if (!fs.existsSync(p)) return {}
    return JSON.parse(fs.readFileSync(p, 'utf8')) as Partial<SettingsFile>
  } catch {
    return {}
  }
}

const CODEX_TERMINALS: CodexTerminal[] = ['auto', 'wt', 'cmd', 'none']

export function isCodexTerminal(value: unknown): value is CodexTerminal {
  return typeof value === 'string' && CODEX_TERMINALS.includes(value as CodexTerminal)
}

function writeSettings(patch: Partial<SettingsFile>): void {
  const current = readSettings()
  const content: SettingsFile = {
    version: 1,
    locale: isUiLocale(current.locale) ? current.locale : DEFAULT_LOCALE,
    theme: isThemeMode(current.theme) ? current.theme : DEFAULT_THEME,
    quotaViewMode: isQuotaViewMode(current.quotaViewMode) ? current.quotaViewMode : DEFAULT_QUOTA_VIEW,
    proxyUrl: typeof current.proxyUrl === 'string' ? current.proxyUrl : DEFAULT_PROXY_URL,
    codexExePath: typeof current.codexExePath === 'string' ? current.codexExePath : '',
    codexWorkDir: typeof current.codexWorkDir === 'string' ? current.codexWorkDir : '',
    codexTerminal: isCodexTerminal(current.codexTerminal) ? current.codexTerminal : 'auto',
    codexStopGraceMs: typeof current.codexStopGraceMs === 'number' ? current.codexStopGraceMs : 1500,
    resetNotifyEnabled:
      typeof current.resetNotifyEnabled === 'boolean'
        ? current.resetNotifyEnabled
        : DEFAULT_RESET_NOTIFY_SETTINGS.enabled,
    resetNotifyThresholdsMins:
      current.resetNotifyThresholdsMins === undefined
        ? [...DEFAULT_RESET_NOTIFY_SETTINGS.thresholdsMins]
        : normalizeResetNotifySettings({
            enabled: true,
            thresholdsMins: current.resetNotifyThresholdsMins
          }).thresholdsMins,
    autoSwitchEnabled:
      typeof current.autoSwitchEnabled === 'boolean'
        ? current.autoSwitchEnabled
        : DEFAULT_AUTO_SWITCH_SETTINGS.enabled,
    autoSwitchIncludeFree:
      typeof current.autoSwitchIncludeFree === 'boolean'
        ? current.autoSwitchIncludeFree
        : DEFAULT_AUTO_SWITCH_SETTINGS.includeFree,
    autoSwitchPreferFree:
      current.autoSwitchIncludeFree === true && typeof current.autoSwitchPreferFree === 'boolean'
        ? current.autoSwitchPreferFree
        : DEFAULT_AUTO_SWITCH_SETTINGS.preferFree,
    autoSwitchPriorityAccountId:
      typeof current.autoSwitchPriorityAccountId === 'string' && current.autoSwitchPriorityAccountId.trim().length > 0
        ? current.autoSwitchPriorityAccountId.trim()
        : DEFAULT_AUTO_SWITCH_SETTINGS.priorityAccountId,
    autoWarmup5hEnabled:
      typeof current.autoWarmup5hEnabled === 'boolean'
        ? current.autoWarmup5hEnabled
        : DEFAULT_AUTO_WARMUP_SETTINGS.enabled,
    autoWarmupLastResetAt: normalizeAutoWarmupLastResetAt(current.autoWarmupLastResetAt),
    autoWarmupCooldownUntil: normalizeAutoWarmupLastResetAt(current.autoWarmupCooldownUntil),
    autoWarmupLastWeeklyResetAt: normalizeAutoWarmupLastResetAt(current.autoWarmupLastWeeklyResetAt),
    modelProfiles:
      current.modelProfiles === undefined
        ? normalizeModelProfileSettings(DEFAULT_MODEL_PROFILE_SETTINGS)
        : normalizeModelProfileSettings(current.modelProfiles),
    ...patch
  }
  try {
    fs.mkdirSync(path.dirname(getSettingsPath()), { recursive: true })
    fs.writeFileSync(getSettingsPath(), `${JSON.stringify(content, null, 2)}\n`, 'utf8')
  } catch {
    /* 設定寫入失敗時保留目前設定，不中斷操作 */
  }
}

export function getLocale(): UiLocale {
  const parsed = readSettings()
  return isUiLocale(parsed?.locale) ? parsed.locale : DEFAULT_LOCALE
}

export function setLocale(locale: UiLocale): void {
  if (!isUiLocale(locale)) return
  writeSettings({ locale })
}

export function getTheme(): ThemeMode {
  const parsed = readSettings()
  return isThemeMode(parsed?.theme) ? parsed.theme : DEFAULT_THEME
}

export function setTheme(mode: ThemeMode): ThemeMode {
  if (!isThemeMode(mode)) return getTheme()
  writeSettings({ theme: mode })
  return mode
}

export function getQuotaViewMode(): QuotaViewMode {
  const parsed = readSettings()
  return isQuotaViewMode(parsed?.quotaViewMode) ? parsed.quotaViewMode : DEFAULT_QUOTA_VIEW
}

export function setQuotaViewMode(mode: QuotaViewMode): QuotaViewMode {
  if (!isQuotaViewMode(mode)) return getQuotaViewMode()
  writeSettings({ quotaViewMode: mode })
  return mode
}

/** 取得 proxy 位址；空字串代表直連 */
export function getProxyUrl(): string {
  const parsed = readSettings()
  return typeof parsed.proxyUrl === 'string' ? parsed.proxyUrl.trim() : DEFAULT_PROXY_URL
}

/** 設定 proxy 位址；傳入空字串代表直連 */
export function setProxyUrl(proxyUrl: string): string {
  const normalized = proxyUrl.trim()
  writeSettings({ proxyUrl: normalized })
  return normalized
}

/** 自訂 codex 執行檔路徑；空字串代表自動偵測 */
export function getCodexExePathOverride(): string {
  const parsed = readSettings()
  return typeof parsed.codexExePath === 'string' ? parsed.codexExePath.trim() : ''
}

export function setCodexExePath(value: string): string {
  const normalized = value.trim()
  writeSettings({ codexExePath: normalized })
  return normalized
}

/** 預設工作目錄：當前目錄（開發時＝專案根目錄，打包後＝ exe 所在目錄） */
export function getCodexWorkDir(): string {
  const override = getCodexWorkDirOverride()
  if (override) return override
  try {
    const cwd = process.cwd()
    if (cwd && fs.existsSync(cwd)) return cwd
  } catch {
    /* 取不到當前目錄時退回使用者 home */
  }
  return os.homedir()
}

/** 未正規化的覆寫值；空字串＝自動。供 UI 區分自動/自定義顯示。 */
export function getCodexWorkDirOverride(): string {
  const parsed = readSettings()
  const value = typeof parsed.codexWorkDir === 'string' ? parsed.codexWorkDir.trim() : ''
  return value
}

export function setCodexWorkDir(value: string): string {
  const normalized = value.trim()
  writeSettings({ codexWorkDir: normalized })
  return normalized
}

export function getCodexTerminal(): CodexTerminal {
  const parsed = readSettings()
  return isCodexTerminal(parsed.codexTerminal) ? parsed.codexTerminal : 'auto'
}

export function setCodexTerminal(value: CodexTerminal): CodexTerminal {
  if (!isCodexTerminal(value)) return getCodexTerminal()
  writeSettings({ codexTerminal: value })
  return value
}

export function getCodexStopGraceMs(): number {
  const parsed = readSettings()
  const value = typeof parsed.codexStopGraceMs === 'number' ? parsed.codexStopGraceMs : 1500
  return value >= 0 && value <= 10000 ? value : 1500
}

/** 一次取齊路徑與啟動設定，讓 IPC 回傳一致的快照 */
export interface LaunchSettings {
  codexExePath: string
  codexWorkDir: string
  codexTerminal: CodexTerminal
  codexStopGraceMs: number
}

export function getLaunchSettings(): LaunchSettings {
  return {
    codexExePath: getCodexExePathOverride(),
    codexWorkDir: getCodexWorkDir(),
    codexTerminal: getCodexTerminal(),
    codexStopGraceMs: getCodexStopGraceMs()
  }
}

export function getResetNotifySettings(): ResetNotificationSettings {
  const parsed = readSettings()
  return normalizeResetNotifySettings({
    enabled: parsed.resetNotifyEnabled,
    thresholdsMins: parsed.resetNotifyThresholdsMins
  })
}

export function setResetNotifySettings(patch: Partial<ResetNotificationSettings>): ResetNotificationSettings {
  const current = getResetNotifySettings()
  const next = normalizeResetNotifySettings({
    enabled: patch.enabled ?? current.enabled,
    thresholdsMins: patch.thresholdsMins ?? current.thresholdsMins
  })
  writeSettings({
    resetNotifyEnabled: next.enabled,
    resetNotifyThresholdsMins: next.thresholdsMins
  })
  return next
}

export function getAutoSwitchSettings(): AutoSwitchSettings {
  const parsed = readSettings()
  return normalizeAutoSwitchSettings({
    enabled: parsed.autoSwitchEnabled,
    includeFree: parsed.autoSwitchIncludeFree,
    preferFree: parsed.autoSwitchPreferFree,
    priorityAccountId: parsed.autoSwitchPriorityAccountId
  })
}

export function setAutoSwitchSettings(patch: Partial<AutoSwitchSettings>): AutoSwitchSettings {
  const current = getAutoSwitchSettings()
  const includeFree = patch.includeFree ?? current.includeFree
  const next = normalizeAutoSwitchSettings({
    enabled: patch.enabled ?? current.enabled,
    includeFree,
    preferFree: includeFree ? (patch.preferFree ?? current.preferFree) : false,
    priorityAccountId: patch.priorityAccountId !== undefined ? patch.priorityAccountId : current.priorityAccountId
  })
  writeSettings({
    autoSwitchEnabled: next.enabled,
    autoSwitchIncludeFree: next.includeFree,
    autoSwitchPreferFree: next.preferFree,
    autoSwitchPriorityAccountId: next.priorityAccountId
  })
  return next
}

export function getAutoWarmupSettings(): AutoWarmupSettings {
  const parsed = readSettings()
  return normalizeAutoWarmupSettings({
    enabled: parsed.autoWarmup5hEnabled,
    lastResetAt: parsed.autoWarmupLastResetAt,
    cooldownUntil: parsed.autoWarmupCooldownUntil,
    lastWeeklyResetAt: parsed.autoWarmupLastWeeklyResetAt
  })
}

export function setAutoWarmupEnabled(enabled: boolean): AutoWarmupSettings {
  const current = getAutoWarmupSettings()
  const next: AutoWarmupSettings = {
    enabled: typeof enabled === 'boolean' ? enabled : current.enabled,
    lastResetAt: current.lastResetAt,
    cooldownUntil: current.cooldownUntil,
    lastWeeklyResetAt: current.lastWeeklyResetAt
  }
  writeSettings({
    autoWarmup5hEnabled: next.enabled,
    autoWarmupLastResetAt: next.lastResetAt,
    autoWarmupCooldownUntil: next.cooldownUntil,
    autoWarmupLastWeeklyResetAt: next.lastWeeklyResetAt
  })
  return next
}

export function markAutoWarmupResetHandled(accountId: string, resetsAt: number): void {
  if (!accountId || !Number.isFinite(resetsAt) || resetsAt <= 0) return
  const current = getAutoWarmupSettings()
  const normalized = Math.floor(resetsAt > 1e12 ? resetsAt / 1000 : resetsAt)
  if ((current.lastResetAt[accountId] ?? 0) >= normalized) return
  writeSettings({
    autoWarmupLastResetAt: {
      ...current.lastResetAt,
      [accountId]: normalized
    }
  })
}

export function setAutoWarmupCooldown(
  accountId: string,
  cooldownUntilSec: number,
  weeklyResetAtSec?: number | null
): void {
  if (!accountId || !Number.isFinite(cooldownUntilSec) || cooldownUntilSec <= 0) return
  const current = getAutoWarmupSettings()
  const normalized = Math.floor(cooldownUntilSec > 1e12 ? cooldownUntilSec / 1000 : cooldownUntilSec)
  const patch: Partial<SettingsFile> = {
    autoWarmupCooldownUntil: {
      ...current.cooldownUntil,
      [accountId]: normalized
    }
  }
  if (typeof weeklyResetAtSec === 'number' && Number.isFinite(weeklyResetAtSec) && weeklyResetAtSec > 0) {
    patch.autoWarmupLastWeeklyResetAt = {
      ...current.lastWeeklyResetAt,
      [accountId]: Math.floor(weeklyResetAtSec > 1e12 ? weeklyResetAtSec / 1000 : weeklyResetAtSec)
    }
  }
  writeSettings(patch)
}

export function removeAutoWarmupAccount(accountId: string): void {
  const current = getAutoWarmupSettings()
  const hasReset = accountId in current.lastResetAt
  const hasCooldown = accountId in current.cooldownUntil
  const hasWeekly = accountId in current.lastWeeklyResetAt
  if (!hasReset && !hasCooldown && !hasWeekly) return
  const nextReset = { ...current.lastResetAt }
  const nextCooldown = { ...current.cooldownUntil }
  const nextWeekly = { ...current.lastWeeklyResetAt }
  delete nextReset[accountId]
  delete nextCooldown[accountId]
  delete nextWeekly[accountId]
  writeSettings({
    autoWarmupLastResetAt: nextReset,
    autoWarmupCooldownUntil: nextCooldown,
    autoWarmupLastWeeklyResetAt: nextWeekly
  })
}

export function getModelProfileSettings(): ModelProfileSettings {
  const parsed = readSettings()
  return normalizeModelProfileSettings(parsed.modelProfiles)
}

export function setModelProfileSettings(patch: Partial<ModelProfileSettings>): ModelProfileSettings {
  const current = getModelProfileSettings()
  const next = normalizeModelProfileSettings({
    enabled: patch.enabled ?? current.enabled,
    paid: patch.paid ?? current.paid,
    free: patch.free ?? current.free
  })
  writeSettings({ modelProfiles: next })
  return next
}

/** main process 直接顯示的文案（視窗標題、系統對話框）走這裡 */
export function mainText(text: string): string {
  return localize(text, getLocale())
}