import { contextBridge, ipcRenderer } from 'electron'
import type {
  AppPage,
  AutoSwitchSettings,
  CodexTerminal,
  LoginMode,
  ModelProfileSettings,
  QuotaViewMode,
  ResetNotificationSettings
} from '@shared/types'
import type { ThemeMode } from '@shared/theme'

contextBridge.exposeInMainWorld('codexSwitcher', {
  listAccounts: () => ipcRenderer.invoke('accounts:list'),
  onAccountsUpdated: (listener: () => void) => {
    const onUpdate = () => listener()
    ipcRenderer.on('accounts:updated', onUpdate)
    return () => ipcRenderer.removeListener('accounts:updated', onUpdate)
  },
  onNavigate: (listener: (page: AppPage) => void) => {
    const onNav = (_event: unknown, page: AppPage) => listener(page)
    ipcRenderer.on('app:navigate', onNav)
    return () => ipcRenderer.removeListener('app:navigate', onNav)
  },
  onResetNotice: (listener: (text: string) => void) => {
    const onNotice = (_event: unknown, text: string) => listener(text)
    ipcRenderer.on('reset:notice', onNotice)
    return () => ipcRenderer.removeListener('reset:notice', onNotice)
  },
  consumePendingNavigate: () => ipcRenderer.invoke('app:consumePendingNavigate'),
  addViaLogin: (mode?: LoginMode, accountId?: string) => ipcRenderer.invoke('accounts:addViaLogin', mode, accountId),
  addViaLoginCancel: () => ipcRenderer.invoke('accounts:addViaLoginCancel'),
  isLoginInProgress: () => ipcRenderer.invoke('accounts:isLoginInProgress'),
  clearLoginSession: () => ipcRenderer.invoke('accounts:clearLoginSession'),
  importAuthJsonFile: () => ipcRenderer.invoke('accounts:importAuthJsonFile'),
  exportAuthJsonFile: () => ipcRenderer.invoke('accounts:exportAuthJsonFile'),
  switchAccount: (accountId: string, options?: { restart?: boolean }) =>
    ipcRenderer.invoke('accounts:switch', accountId, options),
  refreshOne: (accountId: string) => ipcRenderer.invoke('accounts:refreshOne', accountId),
  refreshAll: () => ipcRenderer.invoke('accounts:refreshAll'),
  warmupNeverRefreshed: () => ipcRenderer.invoke('accounts:warmupNeverRefreshed'),
  warmupOne: (accountId: string) => ipcRenderer.invoke('accounts:warmupOne', accountId),
  refreshLive: () => ipcRenderer.invoke('accounts:refreshLive'),
  importLive: () => ipcRenderer.invoke('accounts:importLive'),
  updateNickname: (accountId: string, nickname: string) =>
    ipcRenderer.invoke('accounts:updateNickname', accountId, nickname),
  deleteAccount: (accountId: string) => ipcRenderer.invoke('accounts:delete', accountId),
  reorderAccounts: (accountIds: string[]) => ipcRenderer.invoke('accounts:reorder', accountIds),
  getLocale: () => ipcRenderer.invoke('settings:getLocale'),
  setLocale: (locale: string) => ipcRenderer.invoke('settings:setLocale', locale),
  getTheme: () => ipcRenderer.invoke('settings:getTheme'),
  setTheme: (theme: ThemeMode) => ipcRenderer.invoke('settings:setTheme', theme),
  getQuotaViewMode: () => ipcRenderer.invoke('settings:getQuotaViewMode'),
  setQuotaViewMode: (mode: QuotaViewMode) => ipcRenderer.invoke('settings:setQuotaViewMode', mode),
  getResetNotifySettings: () => ipcRenderer.invoke('settings:getResetNotify'),
  setResetNotifySettings: (patch: Partial<ResetNotificationSettings>) =>
    ipcRenderer.invoke('settings:setResetNotify', patch),
  getAutoSwitchSettings: () => ipcRenderer.invoke('settings:getAutoSwitch'),
  setAutoSwitchSettings: (patch: Partial<AutoSwitchSettings>) =>
    ipcRenderer.invoke('settings:setAutoSwitch', patch),
  getAutoWarmupSettings: () => ipcRenderer.invoke('settings:getAutoWarmup'),
  setAutoWarmupEnabled: (enabled: boolean) =>
    ipcRenderer.invoke('settings:setAutoWarmup', enabled),
  getModelProfiles: () => ipcRenderer.invoke('settings:getModelProfiles'),
  setModelProfiles: (patch: Partial<ModelProfileSettings>) =>
    ipcRenderer.invoke('settings:setModelProfiles', patch),
  getModelCatalog: () => ipcRenderer.invoke('settings:getModelCatalog'),
  getProxyUrl: () => ipcRenderer.invoke('settings:getProxyUrl'),
  setProxyUrl: (proxyUrl: string) => ipcRenderer.invoke('settings:setProxyUrl', proxyUrl),
  getPaths: () => ipcRenderer.invoke('paths:get'),
  setCodexExePath: (filePath: string) => ipcRenderer.invoke('paths:setCodexExePath', filePath),
  pickCodexExe: () => ipcRenderer.invoke('paths:pickCodexExe'),
  setCodexWorkDir: (dir: string) => ipcRenderer.invoke('paths:setCodexWorkDir', dir),
  setCodexTerminal: (terminal: CodexTerminal) => ipcRenderer.invoke('paths:setCodexTerminal', terminal),
  listCodexProcesses: () => ipcRenderer.invoke('codex:listProcesses'),
  stopCodex: () => ipcRenderer.invoke('codex:stop'),
  startCodex: () => ipcRenderer.invoke('codex:start'),
  openCodexWindow: () => ipcRenderer.invoke('codex:openWindow'),
  restartCodex: () => ipcRenderer.invoke('codex:restart'),
  cancelCodexAction: () => ipcRenderer.invoke('codex:cancelAction'),
  copyAgentPrompt: () => ipcRenderer.invoke('app:copyAgentPrompt')
})
