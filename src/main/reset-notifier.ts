import { Notification } from 'electron'
import type { SavedAccount } from '@shared/types'
import { localize, type UiLocale } from '@shared/i18n'
import { collectDueResetNotices, formatResetNoticeMessage } from '@shared/reset-notify'
import { getLocale, getResetNotifySettings } from './settings'
import { resolveAppIcon } from './tray'

const CHECK_INTERVAL_MS = 30_000
const INITIAL_CHECK_DELAY_MS = 3_000
const MAX_INDIVIDUAL_NOTICES = 3

export interface ResetNotifierOptions {
  listAccounts: () => SavedAccount[]
  onOpenResetPage: () => void
  onForegroundNotice: (text: string) => void
}

export class ResetNotifier {
  private readonly sentKeys = new Set<string>()
  private readonly activeNotifications = new Set<Notification>()
  private intervalTimer: NodeJS.Timeout | null = null
  private initialTimer: NodeJS.Timeout | null = null

  constructor(private readonly options: ResetNotifierOptions) {}

  start(): void {
    this.stop()
    this.initialTimer = setTimeout(() => {
      this.initialTimer = null
      this.checkNow()
    }, INITIAL_CHECK_DELAY_MS)
    this.intervalTimer = setInterval(() => this.checkNow(), CHECK_INTERVAL_MS)
  }

  stop(): void {
    if (this.initialTimer) {
      clearTimeout(this.initialTimer)
      this.initialTimer = null
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer)
      this.intervalTimer = null
    }
  }

  private pruneExpiredKeys(nowSec: number): void {
    for (const key of this.sentKeys) {
      const parts = key.split(':')
      const resetsAt = Number(parts[parts.length - 2])
      if (Number.isFinite(resetsAt) && resetsAt <= nowSec) {
        this.sentKeys.delete(key)
      }
    }
  }

  private emitSystemNotification(title: string, body: string): void {
    if (!Notification.isSupported()) return
    try {
      const notice = new Notification({
        title,
        body,
        icon: resolveAppIcon()
      })
      this.activeNotifications.add(notice)
      const cleanup = () => this.activeNotifications.delete(notice)
      notice.on('close', cleanup)
      notice.on('click', () => {
        cleanup()
        this.options.onOpenResetPage()
      })
      notice.show()
    } catch {
      return
    }
  }

  checkNow(nowSec = Math.floor(Date.now() / 1000)): number {
    this.pruneExpiredKeys(nowSec)
    const settings = getResetNotifySettings()
    const locale: UiLocale = getLocale()
    const due = collectDueResetNotices(this.options.listAccounts(), settings, this.sentKeys, nowSec, locale)
    if (due.length === 0) return 0

    for (const event of due) {
      this.sentKeys.add(event.key)
    }

    if (due.length > MAX_INDIVIDUAL_NOTICES) {
      const first = formatResetNoticeMessage(due[0], nowSec, locale)
      const title = `${due.length}${localize('个账号额度即将重置', locale)}`
      this.emitSystemNotification(title, first.body)
      this.options.onForegroundNotice(`${title} · ${first.body}`)
      return due.length
    }

    for (const event of due) {
      const msg = formatResetNoticeMessage(event, nowSec, locale)
      this.emitSystemNotification(msg.title, msg.body)
      this.options.onForegroundNotice(`${msg.title} · ${msg.body}`)
    }
    return due.length
  }
}
