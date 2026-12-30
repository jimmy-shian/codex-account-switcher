import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseSessionLineSignal, parseSessionMetaLine, SessionQuotaWatcher } from './session-watcher'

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

  it('parses session_meta creator_account_id and all quota signal variants', () => {
    expect(
      parseSessionMetaLine(
        JSON.stringify({
          timestamp: '2026-12-30T08:44:49.444Z',
          type: 'session_meta',
          payload: {
            creator_account_id: 'd95cefd0-a5a2-43a6-945a-253f3e5e151e',
            timestamp: '2026-12-30T08:44:02.818Z'
          }
        })
      )
    ).toEqual({
      accountWorkspaceId: 'd95cefd0-a5a2-43a6-945a-253f3e5e151e',
      sessionStartedAtMs: Date.parse('2026-12-30T08:44:02.818Z')
    })

    expect(
      parseSessionLineSignal(
        JSON.stringify({
          timestamp: '2026-12-29T02:46:03.050Z',
          type: 'event_msg',
          payload: {
            type: 'task_complete',
            error: { message: 'out of credits', codex_error_info: 'usage_limit_exceeded' }
          }
        }),
        'rollout.jsonl',
        0,
        { accountWorkspaceId: 'ws-a', sessionStartedAtMs: 1000 }
      )
    ).toMatchObject({ kind: 'usage_limit_exceeded', accountWorkspaceId: 'ws-a', sessionStartedAtMs: 1000 })

    expect(
      parseSessionLineSignal(
        JSON.stringify({
          timestamp: '2026-12-29T02:56:18.000Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            rate_limits: {
              limit_id: 'codex',
              plan_type: 'team',
              primary: { used_percent: 100, window_minutes: 300, resets_at: 1798613542 },
              secondary: { used_percent: 12, window_minutes: 10080, resets_at: 1799200342 },
              rate_limit_reached_type: null
            }
          }
        })
      )
    ).toMatchObject({
      kind: 'quota_exhausted',
      limitId: 'codex',
      planType: 'team',
      primaryUsedPercent: 100,
      secondaryUsedPercent: 12,
      primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1798613542 }
    })

    expect(
      parseSessionLineSignal(
        JSON.stringify({
          timestamp: '2026-12-29T02:56:18.000Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            rate_limits: {
              limit_id: 'codex',
              plan_type: 'plus',
              primary: { used_percent: 74, window_minutes: 300, resets_at: 1798630890 },
              secondary: { used_percent: 12, window_minutes: 10080, resets_at: 1799199635 },
              rate_limit_reached_type: null
            }
          }
        })
      )
    ).toMatchObject({
      kind: 'quota_update',
      limitId: 'codex',
      planType: 'plus',
      primaryUsedPercent: 74,
      secondaryUsedPercent: 12
    })

    expect(
      parseSessionLineSignal(
        JSON.stringify({
          timestamp: '2026-12-30T06:32:58.702Z',
          type: 'event_msg',
          payload: {
            type: 'token_count',
            rate_limits: {
              limit_id: 'premium',
              primary: null,
              secondary: null,
              plan_type: 'team',
              rate_limit_reached_type: 'workspace_owner_credits_depleted'
            }
          }
        })
      )
    ).toMatchObject({
      kind: 'quota_exhausted',
      limitId: 'premium',
      rateLimitReachedType: 'workspace_owner_credits_depleted'
    })

    expect(parseSessionLineSignal(JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message' } }))).toBeNull()
    expect(parseSessionLineSignal('{bad json')).toBeNull()
  })

  it('lazily loads creator_account_id from pre-existing files on first append and handles partial lines', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-test-'))
    dirs.push(dir)
    const file = path.join(dir, 'rollout-1.jsonl')
    const metaLine = `${JSON.stringify({
      timestamp: '2026-12-30T06:18:49.000Z',
      type: 'session_meta',
      payload: {
        creator_account_id: 'bd874bf5-1111-2222-3333-444455556666',
        timestamp: '2026-12-30T06:18:46.000Z'
      }
    })}\n`
    const oldLine = `${JSON.stringify({
      timestamp: '2026-12-30T06:20:00.000Z',
      type: 'event_msg',
      payload: { type: 'task_complete', error: { codex_error_info: 'usage_limit_exceeded' } }
    })}\n`
    fs.writeFileSync(file, metaLine + oldLine, 'utf8')

    const onSignal = vi.fn()
    const watcher = new SessionQuotaWatcher({ sessionsRoot: dir, onSignal })
    watcher.readAppendedLines(file, true)
    expect(onSignal).not.toHaveBeenCalled()

    const half1 = '{"timestamp":"2026-12-30T06:33:07.000Z","type":"event_msg","payload":{"type":"token_count",'
    const half2 = '"rate_limits":{"limit_id":"codex","primary":{"used_percent":100,"window_minutes":300,"resets_at":1798613542},"secondary":{"used_percent":16}}}}\n'
    fs.appendFileSync(file, half1, 'utf8')
    watcher.readAppendedLines(file, false)
    expect(onSignal).not.toHaveBeenCalled()

    fs.appendFileSync(file, half2, 'utf8')
    watcher.readAppendedLines(file, false)
    expect(onSignal).toHaveBeenCalledTimes(1)
    expect(onSignal.mock.calls[0][0]).toMatchObject({
      kind: 'quota_exhausted',
      primaryUsedPercent: 100,
      accountWorkspaceId: 'bd874bf5-1111-2222-3333-444455556666',
      sessionStartedAtMs: Date.parse('2026-12-30T06:18:46.000Z')
    })
  })

  it('skips oversized non-quota lines across chunks and still parses subsequent exhaustion signals', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-large-'))
    dirs.push(dir)
    const file = path.join(dir, 'rollout-large.jsonl')
    const metaLine = `${JSON.stringify({
      timestamp: '2026-12-30T10:00:00.000Z',
      type: 'session_meta',
      payload: {
        creator_account_id: 'ws-large-1',
        timestamp: '2026-12-30T10:00:00.000Z'
      }
    })}\n`
    const hugeBlobLine = `${JSON.stringify({
      timestamp: '2026-12-30T10:00:01.000Z',
      type: 'response_item',
      payload: { data: 'A'.repeat(600_000) }
    })}\n`
    const exhaustLine = `${JSON.stringify({
      timestamp: '2026-12-30T10:00:02.000Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        rate_limits: {
          limit_id: 'codex',
          plan_type: 'plus',
          primary: { used_percent: 100, window_minutes: 300, resets_at: 1798620000 },
          secondary: { used_percent: 30, window_minutes: 10080, resets_at: 1799200000 }
        }
      }
    })}\n`
    fs.writeFileSync(file, metaLine + hugeBlobLine + exhaustLine, 'utf8')

    const onSignal = vi.fn()
    const watcher = new SessionQuotaWatcher({ sessionsRoot: dir, onSignal })
    watcher.readAppendedLines(file, false)
    expect(onSignal).toHaveBeenCalledTimes(1)
    expect(onSignal.mock.calls[0][0]).toMatchObject({
      kind: 'quota_exhausted',
      accountWorkspaceId: 'ws-large-1',
      primaryUsedPercent: 100
    })
  })

  it('keeps hot poll stopped when idle and stops polling automatically after hot files become idle', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-idle-'))
    dirs.push(dir)
    const now = new Date()
    const dayDir = path.join(
      dir,
      String(now.getFullYear()),
      String(now.getMonth() + 1).padStart(2, '0'),
      String(now.getDate()).padStart(2, '0')
    )
    fs.mkdirSync(dayDir, { recursive: true })
    const oldFile = path.join(dayDir, 'rollout-old.jsonl')
    fs.writeFileSync(oldFile, '{"type":"session_meta","payload":{"creator_account_id":"ws-old"}}\n', 'utf8')
    const oldTime = new Date(Date.now() - 60 * 60_000)
    fs.utimesSync(oldFile, oldTime, oldTime)

    const onSignal = vi.fn()
    const watcher = new SessionQuotaWatcher({
      sessionsRoot: dir,
      onSignal,
      pollIntervalMs: 40,
      hotFileIdleMs: 120,
      watchCoalesceMs: 10
    })
    watcher.start()
    try {
      expect(watcher.getActiveHotFileCount()).toBe(0)
      expect(watcher.isHotPollRunning()).toBe(false)

      const liveFile = path.join(dayDir, 'rollout-live.jsonl')
      const fd = fs.openSync(liveFile, 'a')
      try {
        fs.writeSync(
          fd,
          `${JSON.stringify({
            timestamp: '2026-12-30T10:01:00.000Z',
            type: 'session_meta',
            payload: { creator_account_id: 'ws-live', timestamp: '2026-12-30T10:01:00.000Z' }
          })}\n`
        )
        await new Promise((resolve) => setTimeout(resolve, 60))
        expect(watcher.getActiveHotFileCount()).toBeGreaterThanOrEqual(1)
        expect(watcher.isHotPollRunning()).toBe(true)

        fs.writeSync(
          fd,
          `${JSON.stringify({
            timestamp: '2026-12-30T10:01:01.000Z',
            type: 'event_msg',
            payload: { type: 'task_complete', error: { codex_error_info: 'usage_limit_exceeded' } }
          })}\n`
        )
        await new Promise((resolve) => setTimeout(resolve, 100))
        expect(onSignal).toHaveBeenCalledTimes(1)
        expect(onSignal.mock.calls[0][0]).toMatchObject({
          kind: 'usage_limit_exceeded',
          accountWorkspaceId: 'ws-live'
        })
      } finally {
        fs.closeSync(fd)
      }

      await new Promise((resolve) => setTimeout(resolve, 260))
      expect(watcher.getActiveHotFileCount()).toBe(0)
      expect(watcher.isHotPollRunning()).toBe(false)
    } finally {
      watcher.stop()
    }
  })
})
