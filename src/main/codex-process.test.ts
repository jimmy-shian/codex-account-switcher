import { describe, expect, it, vi } from 'vitest'
import type { CodexLaunchResult } from '@shared/types'

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => process.cwd(),
    getPath: () => process.cwd()
  }
}))

import { isDesktopCodexProcess, openCodexWindow, parseProcessPathsJson } from './codex-process'

function makeLaunchResult(overrides: Partial<CodexLaunchResult> = {}): CodexLaunchResult {
  return {
    launched: true,
    via: 'appx',
    exePath: 'OpenAI.Codex_2p2nqsd0c76g0!App',
    workDir: process.cwd(),
    pid: 9999,
    message: '已启动 Codex 桌面版应用',
    ...overrides
  }
}

describe('openCodexWindow', () => {
  it('focuses existing AppX ChatGPT window without calling shell:AppsFolder launch', async () => {
    const focusWindowByPids = vi.fn(async () => true)
    const launch = vi.fn(() => makeLaunchResult())

    const res = await openCodexWindow({
      getOverride: () => '',
      resolveAppxId: () => 'OpenAI.Codex_2p2nqsd0c76g0!App',
      listRunning: async () => [
        { pid: 10252, name: 'ChatGPT.exe', exePath: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex\\app\\ChatGPT.exe' },
        { pid: 12984, name: 'codex.exe', exePath: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex\\codex.exe' }
      ],
      focusWindowByPids,
      launch
    })

    expect(res.launched).toBe(true)
    expect(res.via).toBe('appx')
    expect(res.pid).toBe(10252)
    expect(focusWindowByPids).toHaveBeenCalledWith([10252], false)
    expect(launch).not.toHaveBeenCalled()
  })

  it('falls back to launch when AppX ChatGPT has no visible window handle', async () => {
    const focusWindowByPids = vi.fn(async () => false)
    const launch = vi.fn(() => makeLaunchResult())

    const res = await openCodexWindow({
      getOverride: () => '',
      resolveAppxId: () => 'OpenAI.Codex_2p2nqsd0c76g0!App',
      listRunning: async () => [
        { pid: 10252, name: 'ChatGPT.exe', exePath: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex\\app\\ChatGPT.exe' }
      ],
      focusWindowByPids,
      launch
    })

    expect(focusWindowByPids).toHaveBeenCalledWith([10252], false)
    expect(launch).toHaveBeenCalledTimes(1)
    expect(res.pid).toBe(9999)
  })

  it('launches AppX Desktop when only CLI codex.exe is running', async () => {
    const focusWindowByPids = vi.fn(async () => true)
    const launch = vi.fn(() => makeLaunchResult())

    await openCodexWindow({
      getOverride: () => '',
      resolveAppxId: () => 'OpenAI.Codex_2p2nqsd0c76g0!App',
      listRunning: async () => [{ pid: 43956, name: 'codex.exe', exePath: '' }],
      focusWindowByPids,
      launch
    })

    expect(focusWindowByPids).not.toHaveBeenCalled()
    expect(launch).toHaveBeenCalledTimes(1)
  })

  it('focuses CLI window with title fallback when custom override is used', async () => {
    const focusWindowByPids = vi.fn(async () => true)
    const launch = vi.fn(() => makeLaunchResult({ via: 'wt' }))

    const res = await openCodexWindow({
      getOverride: () => 'C:\\tools\\codex.exe',
      resolveAppxId: () => 'OpenAI.Codex_2p2nqsd0c76g0!App',
      listRunning: async () => [{ pid: 2222, name: 'codex.exe', exePath: 'C:\\tools\\codex.exe' }],
      focusWindowByPids,
      launch
    })

    expect(focusWindowByPids).toHaveBeenCalledWith([2222], true)
    expect(launch).not.toHaveBeenCalled()
    expect(res.pid).toBe(2222)
  })

  it('distinguishes Desktop App processes from standalone CLI processes', () => {
    expect(
      isDesktopCodexProcess({
        pid: 1,
        name: 'ChatGPT.exe',
        exePath: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1\\app\\ChatGPT.exe'
      })
    ).toBe(true)
    expect(
      isDesktopCodexProcess({
        pid: 2,
        name: 'codex.exe',
        exePath: 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1\\app\\resources\\codex.exe'
      })
    ).toBe(true)
    expect(
      isDesktopCodexProcess({
        pid: 3,
        name: 'codex.exe',
        exePath: 'C:\\Users\\botsz\\AppData\\Local\\Microsoft\\WinGet\\Links\\codex.exe'
      })
    ).toBe(false)
    expect(
      isDesktopCodexProcess({
        pid: 4,
        name: 'codex-x86_64-pc-windows-msvc.exe',
        exePath: 'C:\\Users\\botsz\\AppData\\Local\\Microsoft\\WinGet\\Links\\codex.exe'
      })
    ).toBe(false)
    expect(
      isDesktopCodexProcess({
        pid: 5,
        name: 'codex-code-mode-host.exe',
        exePath: 'C:\\Users\\botsz\\AppData\\Local\\Microsoft\\WinGet\\Packages\\OpenAI.Codex_Microsoft.Winget.Source_8wekyb3d8bbwe\\codex-code-mode-host.exe'
      })
    ).toBe(false)
  })

  it('parses Get-CimInstance process path JSON for single and multiple rows', () => {
    const single = parseProcessPathsJson(
      '{"ProcessId":18496,"ExecutablePath":"C:\\\\Program Files\\\\WindowsApps\\\\OpenAI.Codex\\\\app\\\\resources\\\\codex.exe"}'
    )
    expect(single.get(18496)).toBe('C:\\Program Files\\WindowsApps\\OpenAI.Codex\\app\\resources\\codex.exe')

    const multi = parseProcessPathsJson(
      '[{"ProcessId":1,"ExecutablePath":"C:\\\\a.exe"},{"ProcessId":2,"ExecutablePath":null},{"ProcessId":3,"ExecutablePath":"C:\\\\b.exe"}]'
    )
    expect(multi.get(1)).toBe('C:\\a.exe')
    expect(multi.has(2)).toBe(false)
    expect(multi.get(3)).toBe('C:\\b.exe')
    expect(parseProcessPathsJson('')).toEqual(new Map())
  })
})
