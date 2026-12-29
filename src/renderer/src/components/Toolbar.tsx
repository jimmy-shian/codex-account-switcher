import { memo, useMemo } from 'react'
import type { AppPage } from '@shared/types'
import type { QuotaFilterCounts, QuotaFilterValue, TFn } from '../types'
import { AnimatedSelect, type AnimatedSelectOption } from './AnimatedSelect'

function ToolbarIcon({ kind }: { kind: 'add' | 'refresh' | 'import' | 'warmup' | 'copy' | 'settings' }) {
  const common = {
    width: 14,
    height: 14,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 2,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true
  } as const
  if (kind === 'add') {
    return (
      <svg {...common}>
        <path d="M12 5v14" />
        <path d="M5 12h14" />
      </svg>
    )
  }
  if (kind === 'refresh') {
    return (
      <svg {...common}>
        <path d="M21 12a9 9 0 1 1-2.64-6.36" />
        <path d="M21 3v6h-6" />
      </svg>
    )
  }
  if (kind === 'import') {
    return (
      <svg {...common}>
        <path d="M12 3v12" />
        <path d="m7 10 5 5 5-5" />
        <path d="M4 21h16" />
      </svg>
    )
  }
  if (kind === 'warmup') {
    return (
      <svg {...common}>
        <path d="M12 22c4 0 7-2.9 7-7 0-3-2-5.5-3.5-7C14 6.5 13 5 13 2c-3 2-5 4.5-5 8-1-1-1.5-2.5-1.5-4C4.5 8 3 10.5 3 14c0 4.5 4 8 9 8Z" />
      </svg>
    )
  }
  if (kind === 'copy') {
    return (
      <svg {...common}>
        <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
        <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
      </svg>
    )
  }
  return (
    <svg {...common}>
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
    </svg>
  )
}

export const Toolbar = memo(function Toolbar({
  activePage,
  resetSoonCount,
  quotaFilter,
  filterCounts,
  busy,
  t,
  onChangePage,
  onChangeFilter,
  onOpenSettings,
  onAdd,
  onRefreshAll,
  onImportLive,
  onWarmup,
  onCopyAgentPrompt
}: {
  activePage: AppPage
  resetSoonCount: number
  quotaFilter: QuotaFilterValue
  filterCounts: QuotaFilterCounts
  busy: boolean
  t: TFn
  onChangePage: (page: AppPage) => void
  onChangeFilter: (value: QuotaFilterValue) => void
  onOpenSettings: () => void
  onAdd: () => void
  onRefreshAll: () => void
  onImportLive: () => void
  onWarmup: () => void
  onCopyAgentPrompt: () => void
}) {
  const filterOptions: AnimatedSelectOption<QuotaFilterValue>[] = useMemo(
    () => [
      { value: 'all', label: t(`全部 ${filterCounts.all}`) },
      { value: 'available', label: t(`可用 ${filterCounts.available}`) },
      { value: 'empty', label: t(`无额度 ${filterCounts.empty}`) },
      { value: 'blocked', label: t(`封禁 ${filterCounts.blocked}`) }
    ],
    [filterCounts.all, filterCounts.available, filterCounts.empty, filterCounts.blocked, t]
  )

  return (
    <header className="toolbar">
      <div className="toolbar-left">
        <span className="toolbar-title">
          {t('Codex 切号器')}
          <span className="toolbar-version">v{__APP_VERSION__}</span>
        </span>
        <nav className="view-tabs" aria-label={t('页面')}>
          <button
            type="button"
            className={`view-tab${activePage === 'accounts' ? ' is-active' : ''}`}
            onClick={() => onChangePage('accounts')}
          >
            {t('账号')}
          </button>
          <button
            type="button"
            className={`view-tab${activePage === 'resets' ? ' is-active' : ''}`}
            onClick={() => onChangePage('resets')}
          >
            <span>{t('待重置')}</span>
            {resetSoonCount > 0 ? <span className="view-tab-count">{resetSoonCount}</span> : null}
          </button>
        </nav>
        {activePage === 'accounts' ? (
          <AnimatedSelect
            className="animated-select-filter"
            ariaLabel={t('筛选')}
            value={quotaFilter}
            options={filterOptions}
            onChange={onChangeFilter}
          />
        ) : null}
      </div>
      <div className="toolbar-actions">
        <button type="button" className="btn btn-toolbar" onClick={onAdd} title={t('添加')} aria-label={t('添加')}>
          <ToolbarIcon kind="add" />
          <span className="btn-label">{t('添加')}</span>
        </button>
        <button type="button" className="btn btn-toolbar" onClick={onRefreshAll} disabled={busy} title={t('刷新')} aria-label={t('刷新')}>
          <ToolbarIcon kind="refresh" />
          <span className="btn-label">{t('刷新')}</span>
        </button>
        <button type="button" className="btn btn-toolbar btn-sync" onClick={onImportLive} disabled={busy} title={t('汇入 Live')} aria-label={t('汇入')}>
          <ToolbarIcon kind="import" />
          <span className="btn-label">{t('汇入')}</span>
        </button>
        <button type="button" className="btn btn-toolbar" onClick={onWarmup} title={t('预热')} aria-label={t('预热')}>
          <ToolbarIcon kind="warmup" />
          <span className="btn-label">{t('预热')}</span>
        </button>
        <button type="button" className="btn btn-toolbar" onClick={onCopyAgentPrompt} title={t('复制提示词')} aria-label={t('提示词')}>
          <ToolbarIcon kind="copy" />
          <span className="btn-label">{t('提示词')}</span>
        </button>
        <button
          type="button"
          className="btn btn-toolbar btn-settings"
          onClick={onOpenSettings}
          title={t('设置')}
          aria-label={t('设置')}
        >
          <ToolbarIcon kind="settings" />
          <span className="btn-label">{t('设置')}</span>
        </button>
      </div>
    </header>
  )
})
