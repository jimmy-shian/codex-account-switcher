import { useEffect, useRef } from 'react'
import { UI_LOCALE_LABELS, UI_LOCALES, type UiLocale } from '@shared/i18n'
import { AVAILABLE_RESET_NOTIFY_THRESHOLDS, formatThresholdLabel } from '@shared/reset-notify'
import { THEME_MODES, themeModeLabel, type ThemeMode } from '@shared/theme'
import { resolveEffortOptions } from '@shared/model-config'
import type {
  AutoSwitchSettings,
  ModelCatalogSnapshot,
  ModelProfileSettings,
  ResetNotificationSettings
} from '@shared/types'
import type { TFn } from '../types'
import { AnimatedComboBox, AnimatedSelect, type AnimatedSelectOption } from './AnimatedSelect'
import './settings-panel.css'

export function SettingsPanel({
  open,
  themeMode,
  locale,
  proxyUrl,
  proxySaving,
  resetNotify,
  autoSwitch,
  autoWarmupEnabled,
  modelProfiles,
  modelCatalog,
  modelProfilesSaving,
  hasAccounts,
  t,
  onClose,
  onChangeTheme,
  onChangeLocale,
  onChangeProxy,
  onSaveProxy,
  onChangeResetNotify,
  onChangeAutoSwitch,
  onChangeAutoWarmup,
  onChangeModelProfiles,
  onSaveModelProfiles,
  onImportAuthJson,
  onExportAuthJson
}: {
  open: boolean
  themeMode: ThemeMode
  locale: UiLocale
  proxyUrl: string
  proxySaving: boolean
  resetNotify: ResetNotificationSettings
  autoSwitch: AutoSwitchSettings
  autoWarmupEnabled: boolean
  modelProfiles: ModelProfileSettings
  modelCatalog: ModelCatalogSnapshot
  modelProfilesSaving: boolean
  hasAccounts: boolean
  t: TFn
  onClose: () => void
  onChangeTheme: (mode: ThemeMode) => void
  onChangeLocale: (value: UiLocale) => void
  onChangeProxy: (value: string) => void
  onSaveProxy: () => void
  onChangeResetNotify: (patch: Partial<ResetNotificationSettings>) => void
  onChangeAutoSwitch: (patch: Partial<AutoSwitchSettings>) => void
  onChangeAutoWarmup: (enabled: boolean) => void
  onChangeModelProfiles: (next: ModelProfileSettings) => void
  onSaveModelProfiles: () => void
  onImportAuthJson: () => void
  onExportAuthJson: () => void
}) {
  const panelRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented) onClose()
    }
    window.addEventListener('keydown', onKey)
    // 聚焦首個選項，關閉後焦點由呼叫端處理
    try {
      panelRef.current?.querySelector<HTMLElement>('input, button')?.focus()
    } catch {
      /* 忽略 */
    }
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  if (!open) return null

  const localeOptions: AnimatedSelectOption<UiLocale>[] = UI_LOCALES.map((item) => ({
    value: item,
    label: UI_LOCALE_LABELS[item]
  }))
  const modelOptions = modelCatalog.models.map((item) => item.slug)
  const paidEffortOptions = resolveEffortOptions(modelCatalog, modelProfiles.paid.model)
  const freeEffortOptions = resolveEffortOptions(modelCatalog, modelProfiles.free.model)

  return (
    <div className="modal-back" onClick={(e) => {
      if (e.target === e.currentTarget) onClose()
    }}>
      <div ref={panelRef} className="modal modal-settings" role="dialog" aria-modal="true" aria-label={t('设置')}>
        <div className="modal-settings-head">
          <h3>{t('设置')}</h3>
          <button type="button" className="btn btn-sm btn-ghost" onClick={onClose} aria-label={t('关闭')}>
            ✕
          </button>
        </div>

        <div className="settings-section">
          <div className="settings-section-title">{t('外观')}</div>
          <div className="settings-theme-group" role="radiogroup" aria-label={t('主题')}>
            {THEME_MODES.map((m) => (
              <label key={m} className={`settings-theme-option${themeMode === m ? ' is-checked' : ''}`}>
                <input
                  type="radio"
                  name="theme-mode"
                  value={m}
                  checked={themeMode === m}
                  onChange={() => onChangeTheme(m)}
                />
                <span>{themeModeLabel(m, locale)}</span>
              </label>
            ))}
          </div>
        </div>

        <div className="settings-section">
          <div className="settings-section-title">{t('语言')}</div>
          <AnimatedSelect
            wrapperClassName="animated-select-settings-locale-wrap"
            ariaLabel={t('语言')}
            value={locale}
            options={localeOptions}
            onChange={onChangeLocale}
          />
        </div>

        <div className="settings-section">
          <div className="settings-section-title">Proxy</div>
          <div className="settings-proxy-row">
            <input
              className="proxy-input settings-proxy-input"
              type="text"
              value={proxyUrl}
              placeholder={t('直连留空')}
              aria-label="Proxy"
              onChange={(e) => onChangeProxy(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') onSaveProxy()
              }}
            />
            <button type="button" className="btn btn-sm btn-toolbar settings-proxy-btn" disabled={proxySaving} onClick={onSaveProxy}>
              {proxySaving ? t('保存中…') : t('保存')}
            </button>
          </div>
        </div>

        <div className="settings-section">
          <div className="settings-section-title">{t('自动化')}</div>
          <div className="settings-toggle-row">
            <label className="settings-notify-toggle">
              <input
                type="checkbox"
                checked={autoSwitch.enabled}
                onChange={(e) => onChangeAutoSwitch({ enabled: e.target.checked })}
              />
              <span>{t('自动切换')}</span>
            </label>
            <label className="settings-notify-toggle">
              <input
                type="checkbox"
                checked={autoSwitch.includeFree}
                onChange={(e) => onChangeAutoSwitch({ includeFree: e.target.checked })}
              />
              <span>{t('纳入 Free')}</span>
            </label>
            <label className="settings-notify-toggle">
              <input
                type="checkbox"
                checked={autoWarmupEnabled}
                onChange={(e) => onChangeAutoWarmup(e.target.checked)}
              />
              <span>{t('5h 预热')}</span>
            </label>
          </div>
        </div>

        <div className="settings-section">
          <div className="settings-section-head">
            <div className="settings-section-title">{t('模型预设')}</div>
            <button
              type="button"
              className="btn btn-sm btn-toolbar settings-proxy-btn"
              disabled={modelProfilesSaving}
              onClick={onSaveModelProfiles}
            >
              {modelProfilesSaving ? t('保存中…') : t('保存')}
            </button>
          </div>
          <label className="settings-notify-toggle">
            <input
              type="checkbox"
              checked={modelProfiles.enabled}
              onChange={(e) =>
                onChangeModelProfiles({
                  ...modelProfiles,
                  enabled: e.target.checked
                })
              }
            />
            <span>{t('切换时套用')}</span>
          </label>
          <div className="settings-model-grid">
            <span className="settings-model-label">{t('付费')}</span>
            <AnimatedComboBox
              wrapperClassName="animated-select-compact"
              disabled={!modelProfiles.enabled}
              value={modelProfiles.paid.model}
              options={modelOptions}
              placeholder={t('模型')}
              ariaLabel={`${t('付费')} ${t('模型')}`}
              onChange={(value) =>
                onChangeModelProfiles({
                  ...modelProfiles,
                  paid: { ...modelProfiles.paid, model: value }
                })
              }
            />
            <AnimatedComboBox
              wrapperClassName="animated-select-compact"
              align="right"
              disabled={!modelProfiles.enabled}
              value={modelProfiles.paid.reasoningEffort}
              options={paidEffortOptions}
              placeholder={t('思考')}
              ariaLabel={`${t('付费')} ${t('思考')}`}
              onChange={(value) =>
                onChangeModelProfiles({
                  ...modelProfiles,
                  paid: { ...modelProfiles.paid, reasoningEffort: value }
                })
              }
            />
            <span className="settings-model-label">{t('免费')}</span>
            <AnimatedComboBox
              wrapperClassName="animated-select-compact"
              disabled={!modelProfiles.enabled}
              value={modelProfiles.free.model}
              options={modelOptions}
              placeholder={t('模型')}
              ariaLabel={`${t('免费')} ${t('模型')}`}
              onChange={(value) =>
                onChangeModelProfiles({
                  ...modelProfiles,
                  free: { ...modelProfiles.free, model: value }
                })
              }
            />
            <AnimatedComboBox
              wrapperClassName="animated-select-compact"
              align="right"
              disabled={!modelProfiles.enabled}
              value={modelProfiles.free.reasoningEffort}
              options={freeEffortOptions}
              placeholder={t('思考')}
              ariaLabel={`${t('免费')} ${t('思考')}`}
              onChange={(value) =>
                onChangeModelProfiles({
                  ...modelProfiles,
                  free: { ...modelProfiles.free, reasoningEffort: value }
                })
              }
            />
          </div>
        </div>

        <div className="settings-section">
          <div className="settings-section-title">{t('重置通知')}</div>
          <label className="settings-notify-toggle">
            <input
              type="checkbox"
              checked={resetNotify.enabled}
              onChange={(e) => onChangeResetNotify({ enabled: e.target.checked })}
            />
            <span>{t('启用')}</span>
          </label>
          <div className="settings-threshold-group" role="group" aria-label={t('通知时间')}>
            {AVAILABLE_RESET_NOTIFY_THRESHOLDS.map((mins) => {
              const checked = resetNotify.thresholdsMins.includes(mins)
              const toggle = () => {
                const next = checked
                  ? resetNotify.thresholdsMins.filter((item) => item !== mins)
                  : [...resetNotify.thresholdsMins, mins].sort((a, b) => a - b)
                onChangeResetNotify({ thresholdsMins: next })
              }
              return (
                <button
                  key={mins}
                  type="button"
                  disabled={!resetNotify.enabled}
                  className={`settings-threshold-btn${checked ? ' is-checked' : ''}`}
                  aria-pressed={checked}
                  onClick={toggle}
                >
                  {formatThresholdLabel(mins, locale)}
                </button>
              )
            })}
          </div>
        </div>

        <div className="settings-section">
          <div className="settings-section-title">{t('备份')}</div>
          <div className="settings-backup-row">
            <button type="button" className="btn btn-toolbar settings-backup-btn" onClick={onImportAuthJson}>
              {t('导入')}
            </button>
            <button
              type="button"
              className="btn btn-toolbar settings-backup-btn"
              disabled={!hasAccounts}
              onClick={onExportAuthJson}
            >
              {t('导出')}
            </button>
          </div>
        </div>

        <div className="modal-actions">
          <button type="button" className="btn btn-primary" onClick={onClose}>
            {t('完成')}
          </button>
        </div>
      </div>
    </div>
  )
}
