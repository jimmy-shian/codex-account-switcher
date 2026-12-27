export type CodexActionKind = 'switch' | 'restart' | 'start' | 'stop' | 'open'

export interface CodexActionControllerOptions {
  switchCooldownMs?: number
  launchCooldownMs?: number
  openCooldownMs?: number
  now?: () => number
  delay?: (ms: number, signal?: AbortSignal) => Promise<boolean>
}

interface ActiveAction {
  seq: number
  kind: CodexActionKind
  targetId?: string
  controller: AbortController
  done: Promise<void>
}

export function abortableDelay(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(!signal?.aborted)
  if (signal?.aborted) return Promise.resolve(false)
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve(false)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export class CodexActionController {
  private readonly switchCooldownMs: number
  private readonly launchCooldownMs: number
  private readonly openCooldownMs: number
  private readonly now: () => number
  private readonly delay: (ms: number, signal?: AbortSignal) => Promise<boolean>
  private seq = 0
  private active: ActiveAction | null = null
  private lastLaunchAt = 0
  private lastOpenAt = 0

  constructor(options: CodexActionControllerOptions = {}) {
    this.switchCooldownMs = options.switchCooldownMs ?? 2000
    this.launchCooldownMs = options.launchCooldownMs ?? 2000
    this.openCooldownMs = options.openCooldownMs ?? 1500
    this.now = options.now ?? (() => Date.now())
    this.delay = options.delay ?? abortableDelay
  }

  isBusy(): boolean {
    return this.active !== null
  }

  getActiveAction(): { kind: CodexActionKind; targetId?: string } | null {
    if (!this.active) return null
    return { kind: this.active.kind, targetId: this.active.targetId }
  }

  cancel(): boolean {
    if (!this.active || this.active.controller.signal.aborted) return false
    this.active.controller.abort()
    return true
  }

  private beginExclusive(kind: CodexActionKind, targetId?: string): {
    action: ActiveAction
    previous: ActiveAction | null
    finish: () => void
  } {
    const previous = this.active
    if (previous && !previous.controller.signal.aborted) {
      previous.controller.abort()
    }
    let resolveDone!: () => void
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve
    })
    const action: ActiveAction = {
      seq: ++this.seq,
      kind,
      targetId,
      controller: new AbortController(),
      done
    }
    this.active = action
    const finish = () => {
      if (this.active === action) this.active = null
      resolveDone()
    }
    return { action, previous, finish }
  }

  async runSwitch<T>(
    accountId: string,
    fn: (signal: AbortSignal) => Promise<{ result: T; launched?: boolean }>,
    handlers: {
      onDuplicate: () => T
      onCancelled: () => T
    }
  ): Promise<T> {
    if (
      this.active &&
      this.active.kind === 'switch' &&
      this.active.targetId === accountId &&
      !this.active.controller.signal.aborted
    ) {
      return handlers.onDuplicate()
    }

    const { action, previous, finish } = this.beginExclusive('switch', accountId)
    try {
      if (previous) await previous.done
      if (action.controller.signal.aborted) return handlers.onCancelled()

      if (this.lastLaunchAt > 0) {
        const waitMs = this.switchCooldownMs - (this.now() - this.lastLaunchAt)
        if (waitMs > 0) {
          const completed = await this.delay(waitMs, action.controller.signal)
          if (!completed || action.controller.signal.aborted) return handlers.onCancelled()
        }
      }

      const outcome = await fn(action.controller.signal)
      if (!action.controller.signal.aborted && outcome.launched) {
        this.lastLaunchAt = this.now()
      }
      return outcome.result
    } finally {
      finish()
    }
  }

  async runRestart<T>(
    fn: (signal: AbortSignal) => Promise<{ result: T; launched?: boolean }>,
    handlers: {
      onCancelled: () => T
      onThrottled: (waitMs: number) => T
    }
  ): Promise<T> {
    if (!this.active && this.lastLaunchAt > 0) {
      const waitMs = this.launchCooldownMs - (this.now() - this.lastLaunchAt)
      if (waitMs > 0) return handlers.onThrottled(waitMs)
    }

    const { action, previous, finish } = this.beginExclusive('restart')
    try {
      if (previous) await previous.done
      if (action.controller.signal.aborted) return handlers.onCancelled()

      if (this.lastLaunchAt > 0) {
        const waitMs = this.launchCooldownMs - (this.now() - this.lastLaunchAt)
        if (waitMs > 0) return handlers.onThrottled(waitMs)
      }

      const outcome = await fn(action.controller.signal)
      if (!action.controller.signal.aborted && outcome.launched) {
        this.lastLaunchAt = this.now()
      }
      return outcome.result
    } finally {
      finish()
    }
  }

  async runStart<T>(
    fn: (signal: AbortSignal) => Promise<{ result: T; launched?: boolean }>,
    handlers: {
      onBusy: () => T
      onThrottled: (waitMs: number) => T
    }
  ): Promise<T> {
    if (this.active) return handlers.onBusy()
    if (this.lastLaunchAt > 0) {
      const waitMs = this.launchCooldownMs - (this.now() - this.lastLaunchAt)
      if (waitMs > 0) return handlers.onThrottled(waitMs)
    }

    const { action, finish } = this.beginExclusive('start')
    try {
      const outcome = await fn(action.controller.signal)
      if (!action.controller.signal.aborted && outcome.launched) {
        this.lastLaunchAt = this.now()
      }
      return outcome.result
    } finally {
      finish()
    }
  }

  async runStop<T>(
    fn: (signal: AbortSignal) => Promise<T>,
    handlers: {
      onCancelled: () => T
    }
  ): Promise<T> {
    const { action, previous, finish } = this.beginExclusive('stop')
    try {
      if (previous) await previous.done
      if (action.controller.signal.aborted) return handlers.onCancelled()
      return await fn(action.controller.signal)
    } finally {
      finish()
    }
  }

  async runOpenWindow<T>(
    fn: (signal: AbortSignal) => Promise<{ result: T; activated?: boolean }>,
    handlers: {
      onBusy: () => T
      onThrottled: (waitMs: number) => T
    }
  ): Promise<T> {
    if (this.active) return handlers.onBusy()
    const lastWindowActionAt = Math.max(this.lastOpenAt, this.lastLaunchAt)
    if (lastWindowActionAt > 0) {
      const waitMs = this.openCooldownMs - (this.now() - lastWindowActionAt)
      if (waitMs > 0) return handlers.onThrottled(waitMs)
    }

    const { action, finish } = this.beginExclusive('open')
    try {
      const outcome = await fn(action.controller.signal)
      if (!action.controller.signal.aborted && outcome.activated) {
        this.lastOpenAt = this.now()
      }
      return outcome.result
    } finally {
      finish()
    }
  }
}
