import type { LoginMode } from '@shared/types'
import type { ToastItem } from '../hooks/useAppState'
import type { DeleteTarget, TFn, WarmupConfirmTarget } from '../types'

export function LoginModeModal({
  email,
  t,
  onSelect,
  onCancel
}: {
  email?: string
  t: TFn
  onSelect: (mode: LoginMode) => void
  onCancel: () => void
}) {
  return (
    <div className="modal-back" role="presentation" onClick={onCancel}>
      <div className="modal modal-login-mode" role="dialog" aria-modal="true" aria-label={t('选择登录方式')} onClick={(e) => e.stopPropagation()}>
        <h3>{t('选择登录方式')}</h3>
        {email ? <p className="modal-target">{email}</p> : null}
        <div className="modal-actions modal-actions-column">
          <button type="button" className="btn btn-primary" onClick={() => onSelect('external')}>
            {t('外部浏览器')}
          </button>
          <button type="button" className="btn btn-toolbar" onClick={() => onSelect('embedded')}>
            {t('内嵌窗口')}
          </button>
          <button type="button" className="btn btn-toolbar" onClick={() => onSelect('device')}>
            {t('设备码')}
          </button>
          <button type="button" className="btn btn-ghost" onClick={onCancel}>
            {t('取消')}
          </button>
        </div>
      </div>
    </div>
  )
}

export function WarmupConfirmModal({
  target,
  countdown,
  t,
  onCancel,
  onConfirm
}: {
  target: WarmupConfirmTarget
  countdown: number
  t: TFn
  onCancel: () => void
  onConfirm: () => void
}) {
  const locked = countdown > 0
  return (
    <div className="modal-back" role="presentation" onClick={onCancel}>
      <div className="modal modal-warmup" role="dialog" onClick={(e) => e.stopPropagation()}>
        <h3>{t('确认预热')}</h3>
        <p className="modal-text">{t('发送 hi 刷新额度')}</p>
        <p className="modal-target">
          {target.mode === 'row' ? target.email : t('剩余 95% 以上账号')}
        </p>
        <div className="modal-actions">
          <button type="button" className="btn btn-ghost" onClick={onCancel}>
            {t('取消')}
          </button>
          <button type="button" className="btn btn-warmup" disabled={locked} onClick={onConfirm}>
            {locked ? t(`${countdown} 秒后开始`) : t('确定预热')}
          </button>
        </div>
      </div>
    </div>
  )
}

export function DeleteConfirmModal({
  target,
  deleting,
  t,
  onCancel,
  onConfirm
}: {
  target: DeleteTarget
  deleting: boolean
  t: TFn
  onCancel: () => void
  onConfirm: () => void
}) {
  return (
    <div className="modal-back" role="presentation" onClick={() => !deleting && onCancel()}>
      <div className="modal" role="dialog" onClick={(e) => e.stopPropagation()}>
        <h3>{t('确认删除')}</h3>
        <p className="modal-text">
          {t('删除')} <strong>{target.email}</strong>？
        </p>
        <div className="modal-actions">
          <button type="button" className="btn btn-ghost" disabled={deleting} onClick={onCancel}>
            {t('取消')}
          </button>
          <button type="button" className="btn btn-danger" disabled={deleting} onClick={onConfirm}>
            {deleting ? t('删除中…') : t('删除')}
          </button>
        </div>
      </div>
    </div>
  )
}

export function Toast({ message }: { message: string }) {
  return (
    <div className="toast" role="status">
      {message}
    </div>
  )
}

/** 右下角堆叠式通知：最多 3 则，新通知从下方滑入把旧通知往上推挤 */
export function ToastStack({ toasts }: { toasts: ToastItem[] }) {
  return (
    <div className="toast-stack" role="status" aria-live="polite">
      {toasts.map((item) => (
        <div key={item.id} className="toast toast-item">
          {item.message}
        </div>
      ))}
    </div>
  )
}

export function RefreshIndicator({
  text,
  onCancel,
  cancelLabel
}: {
  text: string
  onCancel?: () => void
  cancelLabel?: string
}) {
  return (
    <div className={`global-refreshing-float${onCancel ? ' is-interactive' : ''}`}>
      <span className="quota-spinner" aria-hidden />
      <span>{text}</span>
      {onCancel ? (
        <button type="button" className="btn btn-sm btn-ghost" onClick={onCancel}>
          {cancelLabel ?? '取消'}
        </button>
      ) : null}
    </div>
  )
}
