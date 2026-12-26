import { memo, useMemo, useState } from 'react'
import type { UiLocale } from '@shared/i18n'
import { formatReset } from '@shared/quota-summary'
import {
  buildResetSoonItems,
  formatCountdownPrecise,
  type ResetKindFilter
} from '@shared/reset-notify'
import type { SavedAccount } from '@shared/types'
import { planBadgeClass, planBadgeText } from '../lib/account-view'
import type { TFn } from '../types'

type RangeFilter = 24 | 72 | 'all'

const RANGE_OPTIONS: Array<{ value: RangeFilter; label: string }> = [
  { value: 24, label: '24小时' },
  { value: 72, label: '72小时' },
  { value: 'all', label: '全部' }
]

const KIND_OPTIONS: Array<{ value: ResetKindFilter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: '5h', label: '5小时' },
  { value: '7d', label: '周额度' },
  { value: 'reset_credit', label: '重置券' }
]

export const ResetSoonPage = memo(function ResetSoonPage({
  accounts,
  activeId,
  locale,
  nowSec,
  busy,
  t,
  onSwitch,
  onOpenCodexWindow,
  onRefreshAll,
  onCopyEmail
}: {
  accounts: SavedAccount[]
  activeId: string | null
  locale: UiLocale
  nowSec: number
  busy: boolean
  t: TFn
  onSwitch: (id: string) => void
  onOpenCodexWindow: () => void
  onRefreshAll: () => void
  onCopyEmail: (email: string) => void
}) {
  const [range, setRange] = useState<RangeFilter>(72)
  const [kindFilter, setKindFilter] = useState<ResetKindFilter>('all')
  const [onlyWithQuota, setOnlyWithQuota] = useState(false)

  const items = useMemo(
    () =>
      buildResetSoonItems(accounts, activeId, locale, nowSec, {
        maxHours: range === 'all' ? null : range,
        onlyWithQuota,
        kindFilter
      }),
    [accounts, activeId, locale, nowSec, range, onlyWithQuota, kindFilter]
  )

  const recommendedKey = useMemo(
    () => items.find((item) => item.hasUsableQuota && !item.isActive)?.key ?? null,
    [items]
  )

  return (
    <section className="reset-page" aria-label={t('即将重置')}>
      <div className="reset-toolbar">
        <div className="reset-filters">
          <div className="reset-range-group" role="group" aria-label={t('额度筛选')}>
            {KIND_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                className={`reset-seg-btn${kindFilter === opt.value ? ' is-active' : ''}`}
                onClick={() => setKindFilter(opt.value)}
              >
                {t(opt.label)}
              </button>
            ))}
          </div>
          <div className="reset-range-group" role="group" aria-label={t('时间范围')}>
            {RANGE_OPTIONS.map((opt) => (
              <button
                key={String(opt.value)}
                type="button"
                className={`reset-seg-btn${range === opt.value ? ' is-active' : ''}`}
                onClick={() => setRange(opt.value)}
              >
                {t(opt.label)}
              </button>
            ))}
          </div>
          <button
            type="button"
            className={`btn btn-sm ${onlyWithQuota ? 'btn-sync' : 'btn-ghost'}`}
            aria-pressed={onlyWithQuota}
            onClick={() => setOnlyWithQuota((prev) => !prev)}
          >
            {t('仅有额度')}
          </button>
        </div>
        <div className="reset-meta">
          <span className="reset-count">{t(`共 ${items.length} 项`)}</span>
          <button type="button" className="btn btn-sm btn-toolbar" disabled={busy} onClick={onRefreshAll}>
            {t('刷新全部')}
          </button>
        </div>
      </div>

      {items.length === 0 ? (
        <div className="empty">{t('无即将重置账号')}</div>
      ) : (
        <div className="reset-list">
          {items.map((item) => {
            const a = item.account
            const planText = planBadgeText(a.lastQuotaSnapshot?.planType ?? a.planType)
            const isRecommended = item.key === recommendedKey
            const urgencyCls = item.urgency > 0 ? `reset-urgency-${item.urgency}` : ''
            const remainingLabel =
              item.kind === 'reset_credit'
                ? `${item.creditCount ?? 0}${t('张')}`
                : item.remainingPercent == null
                  ? t('未提供')
                  : item.remainingPercent > 0
                    ? `${t('剩')} ${item.remainingPercent}%`
                    : t('已用完')
            const barWidth =
              item.kind === 'reset_credit'
                ? 100
                : item.remainingPercent == null
                  ? 0
                  : Math.max(0, Math.min(100, item.remainingPercent))
            const secondarySummary: string[] = []
            if (item.fiveHourRemaining != null) secondarySummary.push(`5h ${item.fiveHourRemaining}%`)
            if (item.sevenDayRemaining != null) secondarySummary.push(`7d ${item.sevenDayRemaining}%`)
            const wsSub = a.workspaceId
              ? `WS ${a.workspaceId.slice(0, 8).toUpperCase()}${a.workspaceName ? ` · ${a.workspaceName}` : ''}`
              : `AUTH ${(a.stableFingerprint ?? a.fingerprint).slice(0, 12).toUpperCase()}`

            return (
              <div
                key={item.key}
                className={[
                  'reset-row',
                  item.isActive ? 'is-active' : '',
                  isRecommended ? 'is-recommended' : '',
                  urgencyCls
                ]
                  .filter(Boolean)
                  .join(' ')}
              >
                <div className="reset-col-account">
                  <div className="account-primary">
                    <span
                      className="account-email account-copy"
                      role="button"
                      tabIndex={0}
                      title={a.email}
                      onClick={() => onCopyEmail(a.email)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          onCopyEmail(a.email)
                        }
                      }}
                    >
                      {a.email}
                    </span>
                    {item.isActive ? <span className="plan-badge plan-badge-active">{t('当前')}</span> : null}
                    {isRecommended ? <span className="plan-badge plan-badge-recommend">{t('建议切换')}</span> : null}
                    <span className={planBadgeClass(planText)}>{planText}</span>
                  </div>
                  <div className="account-sub">
                    {wsSub}
                    {secondarySummary.length > 0 ? ` · ${secondarySummary.join(' · ')}` : ''}
                  </div>
                </div>

                <div className="reset-col-timer">
                  <div className="reset-countdown">{formatCountdownPrecise(item.resetsAt, nowSec, locale)}</div>
                  <div className="reset-source">
                    {item.sourceLabel} · {formatReset(item.resetsAt)}
                  </div>
                </div>

                <div className="reset-col-quota">
                  <div className="quota-block-head">
                    <span>{item.sourceLabel || t('额度')}</span>
                    <strong>{remainingLabel}</strong>
                  </div>
                  {item.kind !== 'reset_credit' ? (
                    <div className={item.kind === '5h' ? 'quota-track quota-track-green' : 'quota-track quota-track-blue'}>
                      <div
                        className={item.kind === '5h' ? 'quota-fill quota-fill-green' : 'quota-fill quota-fill-blue'}
                        style={{ width: `${barWidth}%` }}
                      />
                    </div>
                  ) : null}
                </div>

                <div className="reset-col-action">
                  {item.isActive ? (
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost reset-switch-btn"
                      onClick={onOpenCodexWindow}
                    >
                      {t('使用中')}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-sm btn-primary reset-switch-btn"
                      onClick={() => onSwitch(a.id)}
                    >
                      {t('切换')}
                    </button>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
})
