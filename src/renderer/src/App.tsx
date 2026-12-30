import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  AppPage,
  AutoSwitchSettings,
  LiveSessionInfo,
  LoginMode,
  ModelCatalogSnapshot,
  ModelProfileSettings,
  QuotaViewMode,
  ResetNotificationSettings,
  SavedAccount
} from '@shared/types'
import { DEFAULT_AUTO_SWITCH_SETTINGS, normalizeAutoSwitchSettings } from '@shared/auto-switch'
import { DEFAULT_AUTO_WARMUP_SETTINGS, normalizeAutoWarmupSettings } from '@shared/auto-warmup'
import {
  DEFAULT_MODEL_PROFILE_SETTINGS,
  EMPTY_MODEL_CATALOG,
  normalizeModelProfileSettings
} from '@shared/model-config'
import { isQuotaViewMode } from '@shared/types'
import { getNearestResetTs, getQuotaDisplayWindows } from '@shared/quota-summary'
import {
  buildResetSoonItems,
  DEFAULT_RESET_NOTIFY_SETTINGS,
  normalizeResetNotifySettings
} from '@shared/reset-notify'
import { isUiLocale, type UiLocale } from '@shared/i18n'
import { AccountTable, buildAccountRows } from './components/AccountTable'
import { LiveBanner, LoginWaitHint } from './components/LiveBanner'
import { DeleteConfirmModal, LoginModeModal, RefreshIndicator, ToastStack, WarmupConfirmModal } from './components/Modals'
import { PathSettings } from './components/PathSettings'
import { ResetSoonPage } from './components/ResetSoonPage'
import { SettingsPanel } from './components/SettingsPanel'
import './components/settings-panel.css'
import { Toolbar } from './components/Toolbar'
import { useQuotaOperation, useToast, useTranslate } from './hooks/useAppState'
import { useHotkeys } from './hooks/useHotkeys'
import { usePaths } from './hooks/usePaths'
import { useTheme } from './hooks/useTheme'
import { cleanErrorMessage, countByQuotaFilter, importSummaryText, matchesQuotaFilter } from './lib/account-view'
import type { DeleteTarget, QuotaFilterValue, SortConfig, SortField, WarmupConfirmTarget } from './types'
import type { ListResult } from './vite-env'

const WARMUP_CONFIRM_SECONDS = 3

export default function App() {
  const [accounts, setAccounts] = useState<SavedAccount[]>([])
  const [activeId, setActiveId] = useState<string | null>(null)
  const [activePage, setActivePage] = useState<AppPage>('accounts')
  const [liveInfo, setLiveInfo] = useState<LiveSessionInfo | null>(null)
  const [quotaFilter, setQuotaFilter] = useState<QuotaFilterValue>('all')
  const [sortConfig, setSortConfig] = useState<SortConfig | null>(null)
  const [loginInProgress, setLoginInProgress] = useState(false)
  const [loginModalTarget, setLoginModalTarget] = useState<{ accountId?: string; email?: string } | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [warmupConfirm, setWarmupConfirm] = useState<WarmupConfirmTarget | null>(null)
  const [warmupCountdown, setWarmupCountdown] = useState(WARMUP_CONFIRM_SECONDS)
  const [locale, setLocale] = useState<UiLocale>('zh-CN')
  const [proxyUrl, setProxyUrl] = useState('')
  const [proxySaving, setProxySaving] = useState(false)
  const [resetNotify, setResetNotify] = useState<ResetNotificationSettings>(DEFAULT_RESET_NOTIFY_SETTINGS)
  const [autoSwitch, setAutoSwitch] = useState<AutoSwitchSettings>(DEFAULT_AUTO_SWITCH_SETTINGS)
  const [autoWarmupEnabled, setAutoWarmupEnabled] = useState<boolean>(DEFAULT_AUTO_WARMUP_SETTINGS.enabled)
  const [modelProfiles, setModelProfiles] = useState<ModelProfileSettings>(DEFAULT_MODEL_PROFILE_SETTINGS)
  const [modelCatalog, setModelCatalog] = useState<ModelCatalogSnapshot>(EMPTY_MODEL_CATALOG)
  const [modelProfilesSaving, setModelProfilesSaving] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [quotaViewMode, setQuotaViewMode] = useState<QuotaViewMode>('both')
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000))
  const [switchingCount, setSwitchingCount] = useState(0)
  const loginPendingRef = useRef(false)
  const switchOpSeqRef = useRef(0)

  const t = useTranslate(locale)
  const { toasts, showToast, showError } = useToast()
  const quota = useQuotaOperation(loginInProgress)
  const paths = usePaths()
  const theme = useTheme()

  const onRestartCodex = useCallback(async () => {
    try {
      showToast(t((await paths.restart()).message))
    } catch (e) {
      showError(e)
    }
  }, [paths.restart, showError, showToast, t])

  /** 依目前狀態決定啟動或關閉，與工具列按鈕共用同一個動作 */
  const onToggleCodex = useCallback(async () => {
    try {
      showToast(t((await paths.toggle()).message))
    } catch (e) {
      showError(e)
    }
  }, [paths.toggle, showError, showToast, t])

  // onImportLive / onAdd 定義在下方，用 ref 讓快捷鍵能呼叫最新版本
  const onImportLiveRef = useRef<() => void>(() => {})
  const onAddRef = useRef<() => void>(() => {})

  // Ctrl+Shift+R 重啟、Q 啟動/關閉切換、S 匯入 Live、N 新增
  useHotkeys({
    r: () => void onRestartCodex(),
    q: () => void onToggleCodex(),
    s: () => onImportLiveRef.current(),
    n: () => onAddRef.current()
  })

  useEffect(() => {
    document.documentElement.lang = locale
    document.title = t('Codex 切号器')
  }, [locale, t])

  useEffect(() => {
    void (async () => {
      try {
        const saved = await window.codexSwitcher.getLocale()
        if (isUiLocale(saved)) setLocale(saved)
      } catch {
        /* 讀不到設定時維持預設語言 */
      }
      try {
        const savedProxy = await window.codexSwitcher.getProxyUrl()
        if (typeof savedProxy === 'string') setProxyUrl(savedProxy)
      } catch {
        /* 讀不到設定時維持直連 */
      }
      try {
        const savedView = await window.codexSwitcher.getQuotaViewMode()
        if (isQuotaViewMode(savedView)) setQuotaViewMode(savedView)
      } catch {
        /* 讀不到時維持 both */
      }
      try {
        const savedNotify = await window.codexSwitcher.getResetNotifySettings()
        setResetNotify(normalizeResetNotifySettings(savedNotify))
      } catch {
        return
      }
      try {
        const savedAutoSwitch = await window.codexSwitcher.getAutoSwitchSettings()
        setAutoSwitch(normalizeAutoSwitchSettings(savedAutoSwitch))
      } catch {
        return
      }
      try {
        const savedAutoWarmup = await window.codexSwitcher.getAutoWarmupSettings()
        setAutoWarmupEnabled(normalizeAutoWarmupSettings(savedAutoWarmup).enabled)
      } catch {
        return
      }
      try {
        const savedProfiles = await window.codexSwitcher.getModelProfiles()
        setModelProfiles(normalizeModelProfileSettings(savedProfiles))
      } catch {
        return
      }
      try {
        const pendingPage = await window.codexSwitcher.consumePendingNavigate()
        if (pendingPage === 'accounts' || pendingPage === 'resets') setActivePage(pendingPage)
      } catch {
        return
      }
      try {
        const inProgress = await window.codexSwitcher.isLoginInProgress()
        if (inProgress) setLoginInProgress(true)
      } catch {
        return
      }
    })()
  }, [])

  useEffect(() => {
    const stopNavigate = window.codexSwitcher.onNavigate((page) => {
      if (page === 'accounts' || page === 'resets') setActivePage(page)
    })
    const stopNotice = window.codexSwitcher.onResetNotice((text) => {
      showToast(text)
    })
    return () => {
      stopNavigate()
      stopNotice()
    }
  }, [showToast])

  useEffect(() => {
    const intervalMs = activePage === 'resets' ? 1000 : 60_000
    setNowSec(Math.floor(Date.now() / 1000))
    const timer = window.setInterval(() => {
      setNowSec(Math.floor(Date.now() / 1000))
    }, intervalMs)
    return () => window.clearInterval(timer)
  }, [activePage])

  const refreshModelCatalog = useCallback(async () => {
    try {
      const catalog = await window.codexSwitcher.getModelCatalog()
      if (catalog && Array.isArray(catalog.models) && Array.isArray(catalog.reasoningEfforts)) {
        setModelCatalog(catalog)
      }
    } catch {
      return
    }
  }, [])

  const applyListState = useCallback((r: ListResult) => {
    setAccounts(r.accounts)
    setActiveId(r.activeAccountId)
  }, [])

  useEffect(() => {
    let disposed = false
    const loadAccounts = async () => {
      try {
        const list = await window.codexSwitcher.listAccounts()
        if (!disposed) {
          applyListState(list)
          void refreshModelCatalog()
        }
      } catch (e) {
        if (!disposed) showError(e)
      }
    }
    const stopListening = window.codexSwitcher.onAccountsUpdated(loadAccounts)
    void loadAccounts()
    return () => {
      disposed = true
      stopListening()
    }
  }, [applyListState, refreshModelCatalog, showError])

  useEffect(() => {
    if (!warmupConfirm) return
    setWarmupCountdown(WARMUP_CONFIRM_SECONDS)
    const timer = window.setInterval(() => {
      setWarmupCountdown((n) => (n > 0 ? n - 1 : 0))
    }, 1000)
    return () => window.clearInterval(timer)
  }, [warmupConfirm])

  const filtered = useMemo(() => {
    const result = accounts.filter((a) => matchesQuotaFilter(a, quotaFilter, locale))
    if (!sortConfig) return result
    return [...result].sort((a, b) => {
      const asc = sortConfig.dir === 'asc'
      if (sortConfig.field === 'reset') {
        const aTs = getNearestResetTs(a.lastQuotaSnapshot, nowSec)
        const bTs = getNearestResetTs(b.lastQuotaSnapshot, nowSec)
        // 無資料沉底：無論 asc/desc 都在最後
        if (aTs == null && bTs == null) return a.email.localeCompare(b.email)
        if (aTs == null) return 1
        if (bTs == null) return -1
        if (aTs === bTs) return a.email.localeCompare(b.email)
        return asc ? (aTs < bTs ? -1 : 1) : aTs < bTs ? 1 : -1
      }
      const aDisplay = getQuotaDisplayWindows(a.lastQuotaSnapshot, locale)
      const bDisplay = getQuotaDisplayWindows(b.lastQuotaSnapshot, locale)
      const aWindow = sortConfig.field === '5h' ? aDisplay.fiveHour : aDisplay.sevenDay
      const bWindow = sortConfig.field === '5h' ? bDisplay.fiveHour : bDisplay.sevenDay
      const aVal = aWindow.provided && aWindow.remaining != null ? aWindow.remaining : -1
      const bVal = bWindow.provided && bWindow.remaining != null ? bWindow.remaining : -1
      if (aVal === bVal) return 0
      return asc ? (aVal < bVal ? -1 : 1) : aVal < bVal ? 1 : -1
    })
  }, [accounts, locale, quotaFilter, sortConfig, nowSec])

  const filterCounts = useMemo(() => countByQuotaFilter(accounts, locale), [accounts, locale])
  const resetSoonCount = useMemo(
    () =>
      new Set(
        buildResetSoonItems(accounts, activeId, locale, nowSec, { maxHours: 24 }).map((item) => item.account.id)
      ).size,
    [accounts, activeId, locale, nowSec]
  )
  const rows = useMemo(
    () => buildAccountRows(filtered, activeId, quota.ui, t, locale, nowSec),
    [activeId, filtered, quota.ui, t, locale, nowSec]
  )

  const onChangeLocale = async (next: UiLocale) => {
    setLocale(next)
    try {
      const saved = await window.codexSwitcher.setLocale(next)
      if (isUiLocale(saved)) setLocale(saved)
    } catch {
      /* 寫入失敗時畫面仍使用已切換的語言 */
    }
  }

  const onChangeViewMode = async (next: QuotaViewMode) => {
    setQuotaViewMode(next)
    setNowSec(Math.floor(Date.now() / 1000))
    try {
      const saved = await window.codexSwitcher.setQuotaViewMode(next)
      if (isQuotaViewMode(saved)) setQuotaViewMode(saved)
    } catch {
      /* 寫入失敗時畫面仍使用已切換的模式 */
    }
  }

  const onSaveProxy = async () => {
    setProxySaving(true)
    try {
      const saved = await window.codexSwitcher.setProxyUrl(proxyUrl)
      setProxyUrl(saved)
      showToast(saved ? t(`已保存 Proxy：${saved}`) : t('已设为直连'))
    } catch (e) {
      showError(e)
    } finally {
      setProxySaving(false)
    }
  }

  const onChangeResetNotify = async (patch: Partial<ResetNotificationSettings>) => {
    const optimistic = normalizeResetNotifySettings({
      enabled: patch.enabled ?? resetNotify.enabled,
      thresholdsMins: patch.thresholdsMins ?? resetNotify.thresholdsMins
    })
    setResetNotify(optimistic)
    try {
      const saved = await window.codexSwitcher.setResetNotifySettings(patch)
      setResetNotify(normalizeResetNotifySettings(saved))
    } catch (e) {
      showError(e)
    }
  }

  const onChangeAutoSwitch = async (patch: Partial<AutoSwitchSettings>) => {
    const nextIncludeFree = patch.includeFree ?? autoSwitch.includeFree
    const optimistic = normalizeAutoSwitchSettings({
      enabled: patch.enabled ?? autoSwitch.enabled,
      includeFree: nextIncludeFree,
      preferFree: nextIncludeFree ? (patch.preferFree ?? autoSwitch.preferFree) : false,
      priorityAccountId:
        patch.priorityAccountId !== undefined ? patch.priorityAccountId : autoSwitch.priorityAccountId
    })
    setAutoSwitch(optimistic)
    try {
      const saved = await window.codexSwitcher.setAutoSwitchSettings(patch)
      setAutoSwitch(normalizeAutoSwitchSettings(saved))
    } catch (e) {
      showError(e)
    }
  }

  const onChangeAutoWarmup = async (enabled: boolean) => {
    setAutoWarmupEnabled(enabled)
    try {
      const saved = await window.codexSwitcher.setAutoWarmupEnabled(enabled)
      setAutoWarmupEnabled(normalizeAutoWarmupSettings(saved).enabled)
    } catch (e) {
      showError(e)
    }
  }

  const onSaveModelProfiles = async () => {
    setModelProfilesSaving(true)
    try {
      const saved = await window.codexSwitcher.setModelProfiles(modelProfiles)
      setModelProfiles(normalizeModelProfileSettings(saved))
      void refreshModelCatalog()
      showToast(t('已保存'))
    } catch (e) {
      showError(e)
    } finally {
      setModelProfilesSaving(false)
    }
  }

  const onLogin = async (mode: LoginMode, accountId?: string) => {
    if (loginPendingRef.current) return
    loginPendingRef.current = true
    setLoginInProgress(true)
    let stuckLogin = false
    try {
      const r = await window.codexSwitcher.addViaLogin(mode, accountId)
      applyListState(r)
      showToast(t(accountId ? '账号已重新登录' : '账号已添加'))
    } catch (e) {
      const msg = cleanErrorMessage(e instanceof Error ? e.message : String(e))
      if (msg.includes('已有登录正在进行') || msg.includes('已有登入正在進行')) {
        stuckLogin = true
        setLoginInProgress(true)
        showToast(t('已有登录正在进行'))
      } else if (msg === '已取消登录') {
        showToast(t('已取消登录'))
      } else if (msg !== '已取消') {
        showToast(t(msg))
      }
    } finally {
      loginPendingRef.current = false
      if (!stuckLogin) setLoginInProgress(false)
    }
  }

  const onCancelLogin = useCallback(() => {
    void window.codexSwitcher.addViaLoginCancel().finally(() => {
      loginPendingRef.current = false
      setLoginInProgress(false)
    })
  }, [])

  const openLoginModal = useCallback((accountId?: string, email?: string) => {
    if (loginPendingRef.current) return
    setLoginModalTarget({ accountId, email })
  }, [])

  const onRefreshAll = useCallback(async () => {
    const operationId = quota.enter({ mode: 'all' })
    if (operationId == null) {
      showToast(t(loginInProgress ? '已有登录正在进行' : '刷新中'))
      return
    }
    try {
      const r = await window.codexSwitcher.refreshAll()
      if (!quota.isActive(operationId)) return
      applyListState(r)
      showToast(t('已刷新全部'))
    } catch (e) {
      if (quota.isActive(operationId)) showError(e)
    } finally {
      quota.exit(operationId)
    }
  }, [applyListState, loginInProgress, quota, showError, showToast, t])

  /** 匯入目前 Live auth.json，再刷新全部額度 */
  const onImportLive = async () => {
    const operationId = quota.enter({ mode: 'all' })
    if (operationId == null) return
    try {
      const r = await window.codexSwitcher.importLive()
      if (!quota.isActive(operationId)) return
      applyListState(r)
      const r2 = await window.codexSwitcher.refreshAll()
      if (!quota.isActive(operationId)) return
      applyListState(r2)
      setLiveInfo(null)
      showToast(t('已汇入并刷新'))
    } catch (e) {
      if (quota.isActive(operationId)) showError(e)
    } finally {
      quota.exit(operationId)
    }
  }

  const onImportAuthJson = async () => {
    const operationId = quota.enter({ mode: 'all' })
    if (operationId == null) return
    try {
      const r = await window.codexSwitcher.importAuthJsonFile()
      if (!quota.isActive(operationId)) return
      applyListState(r)
      setLiveInfo(null)
      showToast(importSummaryText(r.importSummary, t))
    } catch (e) {
      if (!quota.isActive(operationId)) return
      const msg = cleanErrorMessage(e instanceof Error ? e.message : String(e))
      if (msg !== '已取消') showToast(t(msg))
    } finally {
      quota.exit(operationId)
    }
  }

  const onExportAuthJson = async () => {
    try {
      const r = await window.codexSwitcher.exportAuthJsonFile()
      showToast(t(`已导出 ${r.accountCount} 个账号 JSON：${r.directoryPath}`))
    } catch (e) {
      const msg = cleanErrorMessage(e instanceof Error ? e.message : String(e))
      if (msg !== '已取消') showToast(t(msg))
    }
  }

  const onWarmup = async () => {
    const operationId = quota.enter({ mode: 'warmup' }, { force: true })
    if (operationId == null) return
    try {
      const r = await window.codexSwitcher.warmupNeverRefreshed()
      if (!quota.isActive(operationId)) return
      applyListState(r)
      setLiveInfo(null)
      if (r.attempted === 0) {
        showToast(t('没有命中 95% 以上额度的账号'))
      } else if (r.failed > 0) {
        const detail = r.lastMessage ? t(`：${r.lastMessage}`) : ''
        showToast(
          r.warmed > 0
            ? t(`已预热 ${r.warmed} 个，失败 ${r.failed} 个${detail}`)
            : t(`一键预热失败${detail}`)
        )
      } else {
        showToast(t(`已预热 ${r.warmed} 个 95% 以上账号`))
      }
    } catch (e) {
      if (quota.isActive(operationId)) showError(e)
    } finally {
      quota.exit(operationId)
    }
  }

  const onSwitch = useCallback(
    async (id: string) => {
      const seq = ++switchOpSeqRef.current
      setSwitchingCount((n) => n + 1)
      try {
        const r = await window.codexSwitcher.switchAccount(id, { restart: true })
        applyListState(r)
        if (r.cancelled) {
          if (seq === switchOpSeqRef.current) showToast(t('已取消'))
          return
        }
        if (r.throttled) {
          showToast(t(r.warning))
          return
        }
        if (!r.success) throw new Error(r.warning)
        void paths.refreshRunning()
        if (r.restart) {
          showToast(t(r.restart.message))
        } else {
          showToast(t('已切换'))
        }
      } catch (e) {
        if (seq === switchOpSeqRef.current) showError(e)
      } finally {
        setSwitchingCount((n) => Math.max(0, n - 1))
      }
    },
    [applyListState, paths.refreshRunning, showError, showToast, t]
  )

  const onCancelCodexAction = useCallback(() => {
    void window.codexSwitcher.cancelCodexAction()
  }, [])

  const onRefreshRow = useCallback(
    async (id: string) => {
      const operationId = quota.enter({ mode: 'row', accountId: id })
      if (operationId == null) {
        showToast(t(loginInProgress ? '已有登录正在进行' : '刷新中'))
        return
      }
      try {
        const r = await window.codexSwitcher.refreshOne(id)
        if (!quota.isActive(operationId)) return
        applyListState(r)
        showToast(t('已刷新'))
      } catch (e) {
        if (quota.isActive(operationId)) showError(e)
      } finally {
        quota.exit(operationId)
      }
    },
    [applyListState, loginInProgress, quota, showError, showToast, t]
  )

  const onWarmupRow = async (id: string) => {
    const operationId = quota.enter({ mode: 'rowWarmup', accountId: id }, { force: true })
    if (operationId == null) return
    try {
      const r = await window.codexSwitcher.warmupOne(id)
      if (!quota.isActive(operationId)) return
      applyListState(r)
      showToast(t(r.warmupMessage))
    } catch (e) {
      if (quota.isActive(operationId)) showError(e)
    } finally {
      quota.exit(operationId)
    }
  }

  const confirmWarmup = async () => {
    const target = warmupConfirm
    if (!target || warmupCountdown > 0) return
    setWarmupConfirm(null)
    if (target.mode === 'row') await onWarmupRow(target.accountId)
    else await onWarmup()
  }

  const confirmDelete = async () => {
    if (!deleteTarget) return
    setDeleting(true)
    try {
      const r = await window.codexSwitcher.deleteAccount(deleteTarget.id)
      applyListState(r)
      setDeleteTarget(null)
      showToast(t('账号已删除'))
    } catch (e) {
      showError(e)
    } finally {
      setDeleting(false)
    }
  }

  const onCopyEmail = useCallback(
    (email: string) => {
      const done = () => showToast(t('已复制：') + email)
      const fallback = () => {
        try {
          const ta = document.createElement('textarea')
          ta.value = email
          ta.style.position = 'fixed'
          ta.style.opacity = '0'
          document.body.appendChild(ta)
          ta.select()
          document.execCommand('copy')
          document.body.removeChild(ta)
          done()
        } catch {
          // 剪貼簿不可用時至少把帳號顯示出來，方便手動複製
          showToast(email)
        }
      }
      try {
        const p = navigator.clipboard?.writeText(email)
        if (p && typeof (p as Promise<void>).then === 'function') {
          void (p as Promise<void>).then(done, fallback)
        } else {
          fallback()
        }
      } catch {
        fallback()
      }
    },
    [showToast, t]
  )

  const onSort = useCallback((field: SortField) => {
    setSortConfig((c) => ({ field, dir: c?.field === field && c.dir === 'asc' ? 'desc' : 'asc' }))
  }, [])

  const onSwitchCb = useCallback((id: string) => void onSwitch(id), [onSwitch])
  const onOpenCodexWindowCb = useCallback(async () => {
    try {
      const r = await window.codexSwitcher.openCodexWindow()
      showToast(t(r.message))
    } catch (e) {
      showError(e)
    }
  }, [showError, showToast, t])
  const onRefreshRowCb = useCallback((id: string) => void onRefreshRow(id), [onRefreshRow])
  const onWarmupRowCb = useCallback(
    (id: string, email: string) => setWarmupConfirm({ mode: 'row', accountId: id, email }),
    []
  )
  const onDeleteCb = useCallback((id: string, email: string) => setDeleteTarget({ id, email }), [])

  const onTogglePathSettings = useCallback(() => paths.setOpen(!paths.open), [paths.setOpen, paths.open])
  const onPickCodexExe = useCallback(() => void paths.pickCodexExe(), [paths.pickCodexExe])
  const onCommitCodexExe = useCallback((value: string) => void paths.commitCodexExe(value), [paths.commitCodexExe])
  const onCommitWorkDir = useCallback((value: string) => void paths.commitWorkDir(value), [paths.commitWorkDir])
  const onChangeTerminal = useCallback(
    (value: Parameters<typeof paths.changeTerminal>[0]) => void paths.changeTerminal(value),
    [paths.changeTerminal]
  )
  const onRestartCodexCb = useCallback(() => void onRestartCodex(), [onRestartCodex])
  const onToggleCodexCb = useCallback(() => void onToggleCodex(), [onToggleCodex])

  onImportLiveRef.current = () => void onImportLive()
  onAddRef.current = () => openLoginModal()

  return (
    <div className="app">
      <Toolbar
        activePage={activePage}
        resetSoonCount={resetSoonCount}
        quotaFilter={quotaFilter}
        filterCounts={filterCounts}
        busy={quota.ui.mode !== 'idle'}
        t={t}
        onChangePage={setActivePage}
        onChangeFilter={setQuotaFilter}
        onOpenSettings={() => {
          setSettingsOpen(true)
          void refreshModelCatalog()
        }}
        onAdd={() => openLoginModal()}
        onRefreshAll={() => void onRefreshAll()}
        onImportLive={() => void onImportLive()}
        onWarmup={() => setWarmupConfirm({ mode: 'batch' })}
        onCopyAgentPrompt={() => {
          void window.codexSwitcher.copyAgentPrompt().then(() => {
            showToast(t('已复制'))
          })
        }}
      />
      <PathSettings
        codexExeOverride={paths.paths.codexExePathOverride}
        codexExeResolved={paths.paths.codexExePathResolved}
        codexWorkDir={paths.paths.codexWorkDir}
        codexWorkDirOverride={paths.paths.codexWorkDirOverride ?? ''}
        codexTerminal={paths.paths.codexTerminal}
        open={paths.open}
        running={paths.running}
        busy={paths.busy}
        t={t}
        onToggle={onTogglePathSettings}
        onPickCodexExe={onPickCodexExe}
        onCommitCodexExe={onCommitCodexExe}
        onCommitWorkDir={onCommitWorkDir}
        onChangeTerminal={onChangeTerminal}
        onToggleCodex={onToggleCodexCb}
      />
      {loginInProgress ? (
        <LoginWaitHint onCancel={onCancelLogin} t={t} />
      ) : null}
      {liveInfo ? <LiveBanner liveInfo={liveInfo} locale={locale} refreshUi={quota.ui} t={t} /> : null}

      <div className="table-wrap">
        {activePage === 'resets' ? (
          <ResetSoonPage
            accounts={accounts}
            activeId={activeId}
            locale={locale}
            nowSec={nowSec}
            t={t}
            onSwitch={onSwitchCb}
            onOpenCodexWindow={onOpenCodexWindowCb}
            onCopyEmail={onCopyEmail}
          />
        ) : filtered.length === 0 ? (
          <div className="empty">
            {accounts.length === 0 ? t('暂无账号') : t('无匹配账号')}
          </div>
        ) : (
          <AccountTable
            rows={rows}
            locale={locale}
            sortConfig={sortConfig}
            nowSec={nowSec}
            busy={quota.ui.mode !== 'idle'}
            t={t}
            onSort={onSort}
            onSwitch={onSwitchCb}
            loginInProgress={loginInProgress}
            onRelogin={(id) => {
              const hit = accounts.find((item) => item.id === id)
              openLoginModal(id, hit?.email)
            }}
            onOpenCodexWindow={onOpenCodexWindowCb}
            onRefreshRow={onRefreshRowCb}
            onWarmupRow={onWarmupRowCb}
            onDelete={onDeleteCb}
            onCopyEmail={onCopyEmail}
          />
        )}
      </div>

      {switchingCount > 0 ? (
        <RefreshIndicator
          text={t('切换中...')}
          onCancel={onCancelCodexAction}
          cancelLabel={t('取消')}
        />
      ) : quota.ui.mode !== 'idle' ? (
        <RefreshIndicator
          text={
            quota.ui.mode === 'warmup' || quota.ui.mode === 'rowWarmup' ? t('预热中...') : t('额度刷新中...')
          }
        />
      ) : null}
      {toasts.length > 0 ? <ToastStack toasts={toasts} /> : null}

      {warmupConfirm ? (
        <WarmupConfirmModal
          target={warmupConfirm}
          countdown={warmupCountdown}
          t={t}
          onCancel={() => setWarmupConfirm(null)}
          onConfirm={() => void confirmWarmup()}
        />
      ) : null}

      {deleteTarget ? (
        <DeleteConfirmModal
          target={deleteTarget}
          deleting={deleting}
          t={t}
          onCancel={() => setDeleteTarget(null)}
          onConfirm={() => void confirmDelete()}
        />
      ) : null}

      {loginModalTarget ? (
        <LoginModeModal
          email={loginModalTarget.email}
          t={t}
          onCancel={() => setLoginModalTarget(null)}
          onSelect={(mode) => {
            const target = loginModalTarget
            setLoginModalTarget(null)
            void onLogin(mode, target.accountId)
          }}
        />
      ) : null}

      <SettingsPanel
        open={settingsOpen}
        themeMode={theme.mode}
        locale={locale}
        proxyUrl={proxyUrl}
        proxySaving={proxySaving}
        resetNotify={resetNotify}
        autoSwitch={autoSwitch}
        autoWarmupEnabled={autoWarmupEnabled}
        modelProfiles={modelProfiles}
        modelCatalog={modelCatalog}
        modelProfilesSaving={modelProfilesSaving}
        accounts={accounts}
        hasAccounts={accounts.length > 0}
        t={t}
        onClose={() => setSettingsOpen(false)}
        onChangeTheme={theme.setTheme}
        onChangeLocale={(next) => void onChangeLocale(next)}
        onChangeProxy={setProxyUrl}
        onSaveProxy={() => void onSaveProxy()}
        onChangeResetNotify={(patch) => void onChangeResetNotify(patch)}
        onChangeAutoSwitch={(patch) => void onChangeAutoSwitch(patch)}
        onChangeAutoWarmup={(enabled) => void onChangeAutoWarmup(enabled)}
        onChangeModelProfiles={setModelProfiles}
        onSaveModelProfiles={() => void onSaveModelProfiles()}
        onImportAuthJson={() => void onImportAuthJson()}
        onExportAuthJson={() => void onExportAuthJson()}
      />
    </div>
  )
}
