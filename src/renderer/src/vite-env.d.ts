/// <reference types="vite/client" />

import type { UiLocale } from '@shared/i18n'
import type { ThemeMode } from '@shared/theme'
import type {
  AppPage,
  AutoSwitchSettings,
  AutoWarmupSettings,
  CodexLaunchResult,
  CodexProcessInfo,
  CodexRestartResult,
  CodexStopResult,
  CodexTerminal,
  ExportAuthJsonSummary,
  ImportAuthJsonSummary,
  LiveSessionInfo,
  LoginMode,
  ModelCatalogSnapshot,
  ModelProfileSettings,
  PathsSnapshot,
  QuotaViewMode,
  ResetNotificationSettings,
  SavedAccount,
  SwitchResult
} from '@shared/types'

export type { PathsSnapshot }

export interface ListResult {
  accounts: SavedAccount[]
  activeAccountId: string | null
  liveAuthPresent: boolean
}

export interface RefreshLiveResult extends ListResult {
  live: LiveSessionInfo
}

export interface SwitchResponse extends SwitchResult, ListResult {}

export interface ImportAuthJsonResponse extends ListResult {
  importSummary: ImportAuthJsonSummary
}

export interface WarmupResult extends ListResult {
  attempted: number
  warmed: number
  failed: number
  lastMessage: string | null
}

export interface WarmupOneResponse extends ListResult {
  warmupMode: 'warmed' | 'refreshed' | 'failed'
  warmupMessage: string
}

declare global {
  const __APP_VERSION__: string
  interface Window {
    codexSwitcher: {
      listAccounts: () => Promise<ListResult>
      onAccountsUpdated: (listener: () => void) => () => void
      onNavigate: (listener: (page: AppPage) => void) => () => void
      onResetNotice: (listener: (text: string) => void) => () => void
      consumePendingNavigate: () => Promise<AppPage | null>
      addViaLogin: (mode?: LoginMode, accountId?: string) => Promise<ListResult>
      addViaLoginCancel: () => Promise<void>
      isLoginInProgress: () => Promise<boolean>
      clearLoginSession: () => Promise<void>
      importAuthJsonFile: () => Promise<ImportAuthJsonResponse>
      exportAuthJsonFile: () => Promise<ExportAuthJsonSummary>
      switchAccount: (accountId: string, options?: { restart?: boolean }) => Promise<SwitchResponse>
      refreshOne: (accountId: string) => Promise<ListResult>
      refreshAll: () => Promise<ListResult>
      warmupNeverRefreshed: () => Promise<WarmupResult>
      warmupOne: (accountId: string) => Promise<WarmupOneResponse>
      refreshLive: () => Promise<RefreshLiveResult>
      importLive: () => Promise<ListResult>
      updateNickname: (accountId: string, nickname: string) => Promise<ListResult>
      deleteAccount: (accountId: string) => Promise<ListResult>
      reorderAccounts: (accountIds: string[]) => Promise<ListResult>
      getLocale: () => Promise<UiLocale>
      setLocale: (locale: UiLocale) => Promise<UiLocale>
      getTheme: () => Promise<ThemeMode>
      setTheme: (theme: ThemeMode) => Promise<ThemeMode>
      getQuotaViewMode: () => Promise<QuotaViewMode>
      setQuotaViewMode: (mode: QuotaViewMode) => Promise<QuotaViewMode>
      getResetNotifySettings: () => Promise<ResetNotificationSettings>
      setResetNotifySettings: (patch: Partial<ResetNotificationSettings>) => Promise<ResetNotificationSettings>
      getAutoSwitchSettings: () => Promise<AutoSwitchSettings>
      setAutoSwitchSettings: (patch: Partial<AutoSwitchSettings>) => Promise<AutoSwitchSettings>
      getAutoWarmupSettings: () => Promise<AutoWarmupSettings>
      setAutoWarmupEnabled: (enabled: boolean) => Promise<AutoWarmupSettings>
      getModelProfiles: () => Promise<ModelProfileSettings>
      setModelProfiles: (patch: Partial<ModelProfileSettings>) => Promise<ModelProfileSettings>
      getModelCatalog: () => Promise<ModelCatalogSnapshot>
      getProxyUrl: () => Promise<string>
      setProxyUrl: (proxyUrl: string) => Promise<string>
      getPaths: () => Promise<PathsSnapshot>
      setCodexExePath: (filePath: string) => Promise<PathsSnapshot>
      pickCodexExe: () => Promise<PathsSnapshot>
      setCodexWorkDir: (dir: string) => Promise<PathsSnapshot>
      setCodexTerminal: (terminal: CodexTerminal) => Promise<PathsSnapshot>
      listCodexProcesses: () => Promise<CodexProcessInfo[]>
      stopCodex: () => Promise<CodexStopResult>
      startCodex: () => Promise<CodexLaunchResult>
      openCodexWindow: () => Promise<CodexLaunchResult>
      restartCodex: () => Promise<CodexRestartResult>
      cancelCodexAction: () => Promise<{ cancelled: boolean }>
      copyAgentPrompt: () => Promise<string>
    }
  }
}

export {}
