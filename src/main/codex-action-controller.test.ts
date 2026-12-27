import { describe, expect, it, vi } from 'vitest'
import { CodexActionController } from './codex-action-controller'

describe('CodexActionController', () => {
  it('cancels an older switch when a newer target switch arrives', async () => {
    let clock = 10_000
    const controller = new CodexActionController({
      switchCooldownMs: 0,
      now: () => clock
    })
    let releaseFirst!: () => void
    const firstSignalAborted = vi.fn()
    const order: string[] = []

    const first = controller.runSwitch(
      'acc-a',
      async (signal) => {
        order.push('start-a')
        signal.addEventListener('abort', firstSignalAborted, { once: true })
        await new Promise<void>((resolve) => {
          releaseFirst = resolve
        })
        order.push(signal.aborted ? 'aborted-a' : 'done-a')
        return { result: signal.aborted ? 'cancelled-a' : 'ok-a', launched: !signal.aborted }
      },
      { onDuplicate: () => 'dup-a', onCancelled: () => 'cancelled-a' }
    )

    const second = controller.runSwitch(
      'acc-b',
      async () => {
        order.push('start-b')
        return { result: 'ok-b', launched: true }
      },
      { onDuplicate: () => 'dup-b', onCancelled: () => 'cancelled-b' }
    )

    expect(firstSignalAborted).toHaveBeenCalledOnce()
    releaseFirst()

    await expect(first).resolves.toBe('cancelled-a')
    await expect(second).resolves.toBe('ok-b')
    expect(order).toEqual(['start-a', 'aborted-a', 'start-b'])
  })

  it('ignores duplicate switch clicks for the same account while in progress', async () => {
    const controller = new CodexActionController({ switchCooldownMs: 0 })
    let release!: () => void

    const first = controller.runSwitch(
      'acc-a',
      async () => {
        await new Promise<void>((resolve) => {
          release = resolve
        })
        return { result: 'ok', launched: true }
      },
      { onDuplicate: () => 'dup', onCancelled: () => 'cancelled' }
    )

    const dup = await controller.runSwitch(
      'acc-a',
      async () => ({ result: 'should-not-run', launched: true }),
      { onDuplicate: () => 'dup', onCancelled: () => 'cancelled' }
    )

    expect(dup).toBe('dup')
    release()
    await expect(first).resolves.toBe('ok')
  })

  it('enforces cooldown interval between consecutive switches and allows cancel during wait', async () => {
    let clock = 5000
    const delays: number[] = []
    let releaseWait!: (completed: boolean) => void
    const controller = new CodexActionController({
      switchCooldownMs: 2000,
      now: () => clock,
      delay: (ms, signal) => {
        delays.push(ms)
        return new Promise<boolean>((resolve) => {
          releaseWait = resolve
          signal?.addEventListener('abort', () => resolve(false), { once: true })
        })
      }
    })

    const first = await controller.runSwitch(
      'acc-a',
      async () => ({ result: 'ok-a', launched: true }),
      { onDuplicate: () => 'dup', onCancelled: () => 'cancelled' }
    )
    expect(first).toBe('ok-a')

    clock += 500
    const second = controller.runSwitch(
      'acc-b',
      async () => ({ result: 'ok-b', launched: true }),
      { onDuplicate: () => 'dup', onCancelled: () => 'cancelled' }
    )

    expect(delays).toEqual([1500])
    expect(controller.cancel()).toBe(true)
    await expect(second).resolves.toBe('cancelled')

    clock += 200
    const third = controller.runSwitch(
      'acc-c',
      async () => ({ result: 'ok-c', launched: true }),
      { onDuplicate: () => 'dup', onCancelled: () => 'cancelled' }
    )
    expect(delays).toEqual([1500, 1300])
    releaseWait(true)
    await expect(third).resolves.toBe('ok-c')
  })

  it('throttles rapid start and openWindow calls and blocks them while switch is active', async () => {
    let clock = 10_000
    const controller = new CodexActionController({
      launchCooldownMs: 2000,
      openCooldownMs: 1500,
      now: () => clock
    })

    const firstStart = await controller.runStart(
      async () => ({ result: 'started', launched: true }),
      { onBusy: () => 'busy', onThrottled: (w) => `wait:${w}` }
    )
    expect(firstStart).toBe('started')

    clock += 400
    const rapidStart = await controller.runStart(
      async () => ({ result: 'started-2', launched: true }),
      { onBusy: () => 'busy', onThrottled: (w) => `wait:${w}` }
    )
    expect(rapidStart).toBe('wait:1600')

    const rapidOpen = await controller.runOpenWindow(
      async () => ({ result: 'opened', activated: true }),
      { onBusy: () => 'busy', onThrottled: (w) => `wait:${w}` }
    )
    expect(rapidOpen).toBe('wait:1100')

    clock += 1600
    const okOpen = await controller.runOpenWindow(
      async () => ({ result: 'opened', activated: true }),
      { onBusy: () => 'busy', onThrottled: (w) => `wait:${w}` }
    )
    expect(okOpen).toBe('opened')

    clock += 500
    const secondOpen = await controller.runOpenWindow(
      async () => ({ result: 'opened-2', activated: true }),
      { onBusy: () => 'busy', onThrottled: (w) => `wait:${w}` }
    )
    expect(secondOpen).toBe('wait:1000')
  })
})
