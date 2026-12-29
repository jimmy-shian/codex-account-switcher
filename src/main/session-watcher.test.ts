import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseSessionLineSignal, SessionQuotaWatcher } from './session-watcher'

describe('session-watcher', () => {
  const dirs: string[] = []
  afterEach(() => {
    for (const dir of dirs) {
      try {
        fs.rmSync(dir, { recursive: true, force: true })
      } catch {
        continue
      }
    }
  })

  it('parses usage_limit_exceeded and quota_exhausted signals and ignores healthy lines', () => {
    expect(
      parseSessionLineSignal(
        JSON.stringify({
          timestamp: '2026-12-29T02:46:03.050Z',
          type: 'event_msg',
          payload: {
            type: 'task_complete',
            error: { message: 'out of credits', codex_error_info: 'usage_limit_exceeded' }
          }
        })
      )
    ).toMatchObject({ kind: 'usage_limit_exceeded' })

    expect(
      parseSessionLineSignal(
        JSON.stringify({
          timestamp: '2026-12-29T02:56:18.000Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            rate_limits: {
              primary: { used_percent: 100 },
              secondary: { used_percent: 12 },
              rate_limit_reached_type: null
            }
          }
        })
      )
    ).toMatchObject({ kind: 'quota_exhausted', primaryUsedPercent: 100, secondaryUsedPercent: 12 })

    expect(
      parseSessionLineSignal(
        JSON.stringify({
          timestamp: '2026-12-29T02:56:18.000Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            rate_limits: {
              primary: { used_percent: 74 },
              secondary: { used_percent: 12 },
              rate_limit_reached_type: null
            }
          }
        })
      )
    ).toBeNull()

    expect(parseSessionLineSignal('{bad json')).toBeNull()
  })

  it('skips existing history on initial scan and triggers on newly appended complete lines', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-test-'))
    dirs.push(dir)
    const file = path.join(dir, 'rollout-1.jsonl')
    const oldLine = `${JSON.stringify({
      timestamp: '2026-12-29T02:46:03.050Z',
      type: 'event_msg',
      payload: { type: 'task_complete', error: { codex_error_info: 'usage_limit_exceeded' } }
    })}\n`
    fs.writeFileSync(file, oldLine, 'utf8')

    const onSignal = vi.fn()
    const watcher = new SessionQuotaWatcher({ sessionsRoot: dir, onSignal })
    watcher.readAppendedLines(file, true)
    expect(onSignal).not.toHaveBeenCalled()

    const half1 = '{"timestamp":"2026-12-29T03:00:00.000Z","type":"event_msg","payload":{"type":"token_count",'
    const half2 = '"rate_limits":{"primary":{"used_percent":100},"secondary":{"used_percent":10}}}}\n'
    fs.appendFileSync(file, half1, 'utf8')
    watcher.readAppendedLines(file, false)
    expect(onSignal).not.toHaveBeenCalled()

    fs.appendFileSync(file, half2, 'utf8')
    watcher.readAppendedLines(file, false)
    expect(onSignal).toHaveBeenCalledTimes(1)
    expect(onSignal.mock.calls[0][0]).toMatchObject({ kind: 'quota_exhausted', primaryUsedPercent: 100 })
  })
})
