import { EventEmitter } from 'events'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SavedAccount } from '@shared/types'
import { AccountService } from './account-service'
import { fingerprintFromAuthContent, stableFingerprintFromAuthContent } from './fingerprint'

const mocks = vi.hoisted(() => ({
  directory: '',
  authFromLogin: '',
  request: vi.fn(),
  start: vi.fn(),
  readAccount: vi.fn(),
  listAccountSessions: vi.fn(),
  switchAccountSession: vi.fn(),
  windows: [] as object[]
}))

const resourcePath = Object.getOwnPropertyDescriptor(process, 'resourcesPath')

vi.mock('electron', () => ({
  BrowserWindow: class extends EventEmitter {
    constructor(public options: { show: boolean }) {
      super()
      mocks.windows.push(this)
    }
    loadURL = vi.fn(async () => {})
    isDestroyed = () => false
    close = () => this.emit('closed')
  },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (content: string) => Buffer.from(`encrypted:${content}`),
    decryptString: (buf: Buffer) => {
      const value = buf.toString()
      if (!value.startsWith('encrypted:')) throw new Error('Cannot decrypt snapshot')
      return value.slice(10)
    }
  }
}))

vi.mock('./paths', () => ({
  getAccountsJsonPath: () => path.join(mocks.directory, 'accounts.json'),
  getLiveAuthPath: () => path.join(mocks.directory, 'auth.json'),
  blobPathForRef: (ref: string) => path.join(mocks.directory, ref),
  resolveCodexExecutable: () => 'codex'
}))
vi.mock('./settings', () => ({ getProxyUrl: () => '', mainText: (text: string) => text }))
vi.mock('https', () => ({ default: { request: mocks.request } }))
vi.mock('./codex-rpc', () => ({
  CodexRpcClient: class {
    constructor(_codex: string, private home: string) {}
    start = mocks.start
    readAccount = mocks.readAccount
    listAccountSessions = (refresh?: boolean) => mocks.listAccountSessions(refresh, this.home)
    switchAccountSession = (sessionId: string, accountId: string, allowBrowserLogin?: boolean) =>
      mocks.switchAccountSession(sessionId, accountId, allowBrowserLogin, this.home)
    loginWithChatgpt = async () => ({ loginId: 'login', authUrl: 'https://example.test' })
    waitLoginCompleted = async () => {
      fs.writeFileSync(path.join(this.home, 'auth.json'), mocks.authFromLogin)
      return { success: true, error: null }
    }
    dispose = vi.fn()
  }
}))

function auth(email = 'account@example.test', accessToken = 'access'): string {
  const encoded = Buffer.from(JSON.stringify({ email })).toString('base64url')
  return JSON.stringify({
    auth_mode: 'chatgpt',
    tokens: { id_token: `test.${encoded}.test`, access_token: accessToken, refresh_token: 'refresh', account_id: 'workspace' }
  })
}

function storeAccount(content: string, status: SavedAccount['status'] = 'snapshot_corrupt'): SavedAccount {
  const account: SavedAccount = {
    id: 'saved-account',
    email: 'account@example.test',
    nickname: 'Existing nickname',
    status,
    encryptedAuthBlobRef: 'snapshot.enc',
    fingerprint: fingerprintFromAuthContent(content),
    stableFingerprint: stableFingerprintFromAuthContent(content) ?? undefined,
    lastQuotaSnapshot: null,
    lastRefreshedAt: null,
    planType: 'plus',
    addedAt: '2026-01-01T00:00:00.000Z'
  }
  fs.writeFileSync(path.join(mocks.directory, 'accounts.json'), JSON.stringify({ version: 1, accounts: [account] }))
  fs.writeFileSync(path.join(mocks.directory, account.encryptedAuthBlobRef), status === 'snapshot_corrupt' ? 'broken' : `encrypted:${content}`)
  return account
}

function respond(statusCode: number, body: object, delay?: Promise<void>): void {
  mocks.request.mockImplementationOnce((_options, callback) => {
    const request = Object.assign(new EventEmitter(), {
      setTimeout: vi.fn(),
      write: vi.fn(),
      end: () => {
        void (delay ?? Promise.resolve()).then(() => {
          const response = Object.assign(new EventEmitter(), { statusCode })
          callback(response)
          response.emit('data', Buffer.from(JSON.stringify(body)))
          response.emit('end')
        })
      }
    })
    return request
  })
}

describe('saved credentials and quota refresh', () => {
  beforeEach(() => {
    mocks.directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-switcher-test-'))
    Object.defineProperty(process, 'resourcesPath', { value: mocks.directory, configurable: true })
    mocks.windows.length = 0
    mocks.start.mockReset().mockResolvedValue(undefined)
    mocks.readAccount.mockReset()
    mocks.listAccountSessions.mockReset()
    mocks.switchAccountSession.mockReset()
    mocks.request.mockReset()
  })

  afterEach(() => {
    if (resourcePath) Object.defineProperty(process, 'resourcesPath', resourcePath)
    else Reflect.deleteProperty(process, 'resourcesPath')
    fs.rmSync(mocks.directory, { recursive: true, force: true })
  })

  it('opens the window during startup and replaces a broken snapshot in place after login', async () => {
    const previous = storeAccount(auth())
    mocks.authFromLogin = auth('account@example.test', 'new-access')
    let finishStartup!: () => void
    mocks.start.mockReturnValueOnce(new Promise<void>((resolve) => { finishStartup = resolve }))

    const service = new AccountService()
    const login = service.addViaLogin('embedded', previous.id)
    expect(mocks.windows[0]).toMatchObject({ options: { show: true } })
    await expect(service.addViaLogin('embedded')).rejects.toThrow('已有登录正在进行')
    finishStartup()

    await expect(login).resolves.toMatchObject({ id: previous.id, nickname: previous.nickname, status: 'ok' })
    const [updated] = service.listAccounts().accounts
    expect(updated.encryptedAuthBlobRef).not.toBe(previous.encryptedAuthBlobRef)
    expect(fs.readFileSync(path.join(mocks.directory, updated.encryptedAuthBlobRef), 'utf8')).toBe(`encrypted:${mocks.authFromLogin}`)
    expect(mocks.readAccount).not.toHaveBeenCalled()
    expect(mocks.request).not.toHaveBeenCalled()
  })

  it('keeps the original row and snapshot if the login belongs to a different email', async () => {
    const previous = storeAccount(auth())
    mocks.authFromLogin = auth('someone-else@example.test')
    const service = new AccountService()

    await expect(service.addViaLogin('embedded', previous.id)).rejects.toThrow('请使用原账号重新登录')
    expect(service.listAccounts().accounts).toEqual([previous])
    expect(fs.readFileSync(path.join(mocks.directory, previous.encryptedAuthBlobRef), 'utf8')).toBe('broken')
  })

  it('keeps the original snapshot when cancelled during app-server startup', async () => {
    const previous = storeAccount(auth())
    let finishStartup!: () => void
    mocks.start.mockReturnValueOnce(new Promise<void>((resolve) => { finishStartup = resolve }))
    const service = new AccountService()
    const login = service.addViaLogin('embedded', previous.id)
    service.cancelAddViaLogin()
    finishStartup()

    await expect(login).rejects.toThrow('已取消登录')
    expect(service.listAccounts().accounts).toEqual([previous])
    expect(mocks.windows).toHaveLength(1)
  })

  it('skips unusable offline accounts and restores a matching active account from Live auth', async () => {
    const previous = storeAccount(auth())
    const service = new AccountService()
    await expect(service.refreshAutomatically()).resolves.toBe(false)
    const live = auth('account@example.test', 'live-access')
    fs.writeFileSync(path.join(mocks.directory, 'auth.json'), live)
    respond(200, { rate_limit: { primary_window: { used_percent: 12, limit_window_seconds: 18000 } } })
    respond(200, { credits: [] })

    await expect(service.refreshAutomatically()).resolves.toBe(true)
    expect(service.listAccounts().accounts[0]).toMatchObject({ status: 'ok', lastQuotaSnapshot: { primary: { usedPercent: 12 } } })
    expect(fs.readFileSync(path.join(mocks.directory, previous.encryptedAuthBlobRef), 'utf8')).toBe(`encrypted:${live}`)
  })

  it('persists a rotated credential even if the subsequent quota request fails', async () => {
    const previous = storeAccount(auth(), 'ok')
    respond(401, {})
    respond(200, { access_token: 'new-access', refresh_token: 'new-refresh' })
    respond(503, {})
    mocks.readAccount.mockRejectedValueOnce(new Error('temporary token service unavailable'))
    const service = new AccountService()

    await expect(service.refreshOne(previous.id)).resolves.toMatchObject({ status: 'app_server_failed' })
    const stored = fs.readFileSync(path.join(mocks.directory, previous.encryptedAuthBlobRef), 'utf8')
    expect(JSON.parse(stored.slice(10)).tokens).toMatchObject({ access_token: 'new-access', refresh_token: 'new-refresh' })
  })

  it('keeps fresh login credentials when an older refresh finishes afterward', async () => {
    const previous = storeAccount(auth(), 'unauthorized')
    let finishRefresh!: () => void
    const pendingRequest = new Promise<void>((resolve) => { finishRefresh = resolve })
    respond(401, {}, pendingRequest)
    respond(400, { error: 'invalid_grant' })
    mocks.authFromLogin = auth('account@example.test', 'new-access')
    const service = new AccountService()

    const oldRefresh = service.refreshOne(previous.id)
    expect(service.refreshOne(previous.id)).toBe(oldRefresh)
    const updated = await service.addViaLogin('embedded', previous.id)
    finishRefresh()
    await oldRefresh

    const [stored] = service.listAccounts().accounts
    expect(stored).toEqual(updated)
    expect(stored.status).toBe('ok')
  })

  it('sends tokens.account_id instead of API org id and allows personal plus business accounts with the same email', async () => {
    const makeJwt = (payload: Record<string, unknown>) =>
      `h.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.s`
    const personalAuth = JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: {
        id_token: makeJwt({
          email: 'user@company.test',
          'https://api.openai.com/auth': {
            chatgpt_plan_type: 'plus',
            chatgpt_account_id: 'ws-personal',
            organizations: [{ id: 'org-default', is_default: true }]
          }
        }),
        access_token: 'personal-access',
        refresh_token: 'personal-refresh',
        account_id: 'ws-personal'
      }
    })
    const businessAuth = JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: {
        id_token: makeJwt({
          email: 'user@company.test',
          'https://api.openai.com/auth': {
            chatgpt_plan_type: 'self_serve_business',
            chatgpt_account_id: 'ws-business',
            organizations: [{ id: 'org-default', is_default: true }]
          }
        }),
        access_token: 'biz-access',
        refresh_token: 'biz-refresh',
        account_id: 'ws-business'
      }
    })

    const service = new AccountService()
    mocks.authFromLogin = personalAuth
    const personal = await service.addViaLogin('embedded')
    mocks.authFromLogin = businessAuth
    const business = await service.addViaLogin('embedded')

    expect(personal.id).not.toBe(business.id)
    expect(personal.workspaceId).toBe('ws-personal')
    expect(business.workspaceId).toBe('ws-business')
    expect(service.listAccounts().accounts).toHaveLength(2)

    respond(200, {
      plan_type: 'self_serve_business',
      rate_limit: { primary_window: { used_percent: 25, limit_window_seconds: 18000 } }
    })
    respond(200, { credits: [] })
    await service.refreshOne(business.id)

    expect(mocks.request.mock.calls[0][0].headers['ChatGPT-Account-ID']).toBe('ws-business')

    const switched = await service.switchAccount(business.id)
    expect(switched.success).toBe(true)
    expect(switched.activeAccountId).toBe(business.id)
    expect(JSON.parse(fs.readFileSync(path.join(mocks.directory, 'auth.json'), 'utf8')).tokens.account_id).toBe('ws-business')
  })

  it('does not leak top-level live auth fields into another account on switch', async () => {
    const previous = storeAccount(auth('biz@company.test', 'biz-access'), 'ok')
    fs.writeFileSync(
      path.join(mocks.directory, 'auth.json'),
      JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-old', extra_live_only: 'leak', tokens: { account_id: 'other' } })
    )
    const service = new AccountService()
    const switched = await service.switchAccount(previous.id)
    expect(switched.success).toBe(true)
    const written = JSON.parse(fs.readFileSync(path.join(mocks.directory, 'auth.json'), 'utf8'))
    expect(written.auth_mode).toBe('chatgpt')
    expect(written.OPENAI_API_KEY).toBeNull()
    expect(written.extra_live_only).toBeUndefined()
  })

  it('discovers business workspace automatically during refresh and ignores deleted sibling workspace', async () => {
    const makeJwt = (payload: Record<string, unknown>) =>
      `h.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.s`
    const personalAuth = JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: {
        id_token: makeJwt({
          email: 'owner@nkust.edu.tw',
          'https://api.openai.com/auth': { chatgpt_plan_type: 'free', chatgpt_account_id: 'ws-personal' }
        }),
        access_token: 'shared-access',
        refresh_token: 'shared-refresh',
        account_id: 'ws-personal'
      }
    })
    const service = new AccountService()
    mocks.authFromLogin = personalAuth
    const personal = await service.addViaLogin('embedded')

    respond(200, {
      email: 'owner@nkust.edu.tw',
      plan_type: 'free',
      rate_limit: { secondary_window: { used_percent: 0, limit_window_seconds: 2592000 } }
    })
    respond(200, { credits: [] })
    respond(200, {
      account_ordering: ['ws-personal', 'ws-biz'],
      accounts: {
        'ws-personal': { account: { account_id: 'ws-personal', plan_type: 'free', structure: 'personal', name: 'Personal' } },
        'ws-biz': { account: { account_id: 'ws-biz', plan_type: 'business', structure: 'workspace', name: 'Lab Biz' } }
      }
    })
    respond(200, {
      email: 'owner@nkust.edu.tw',
      plan_type: 'business',
      rate_limit: {
        primary_window: { used_percent: 15, limit_window_seconds: 18000 },
        secondary_window: { used_percent: 30, limit_window_seconds: 604800 }
      }
    })
    respond(200, { credits: [] })

    await service.refreshOne(personal.id)
    const accounts = service.listAccounts().accounts
    expect(accounts).toHaveLength(2)
    const biz = accounts.find((item) => item.workspaceId === 'ws-biz')
    expect(biz).toMatchObject({
      email: 'owner@nkust.edu.tw',
      planType: 'business',
      workspaceName: 'Lab Biz',
      status: 'ok'
    })
    expect(mocks.request.mock.calls[3][0].headers['ChatGPT-Account-ID']).toBe('ws-biz')

    service.deleteAccount(biz!.id)
    respond(200, {
      email: 'owner@nkust.edu.tw',
      plan_type: 'free',
      rate_limit: { secondary_window: { used_percent: 0, limit_window_seconds: 2592000 } }
    })
    respond(200, { credits: [] })
    respond(200, {
      account_ordering: ['ws-personal', 'ws-biz'],
      accounts: {
        'ws-personal': { account: { account_id: 'ws-personal', plan_type: 'free' } },
        'ws-biz': { account: { account_id: 'ws-biz', plan_type: 'business' } }
      }
    })
    await service.refreshOne(personal.id)
    expect(service.listAccounts().accounts).toHaveLength(1)
  })

  it('keeps existing personal row and adds business row when relogging same email into another workspace', async () => {
    const makeJwt = (payload: Record<string, unknown>) =>
      `h.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.s`
    const personalAuth = JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: {
        id_token: makeJwt({ email: 'member@nkust.edu.tw', 'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' } }),
        access_token: 'p-access',
        refresh_token: 'p-refresh',
        account_id: 'ws-personal'
      }
    })
    const businessAuth = JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: {
        id_token: makeJwt({ email: 'member@nkust.edu.tw', 'https://api.openai.com/auth': { chatgpt_plan_type: 'business' } }),
        access_token: 'b-access',
        refresh_token: 'b-refresh',
        account_id: 'ws-business'
      }
    })
    const service = new AccountService()
    mocks.authFromLogin = personalAuth
    const personal = await service.addViaLogin('embedded')
    mocks.authFromLogin = businessAuth
    const business = await service.addViaLogin('embedded', personal.id)

    expect(business.id).not.toBe(personal.id)
    expect(business.workspaceId).toBe('ws-business')
    expect(service.listAccounts().accounts).toHaveLength(2)
  })

  it('releases loginSession immediately on cancel so a new login can start right away', async () => {
    let finishFirst!: () => void
    mocks.start.mockReturnValueOnce(new Promise<void>((resolve) => { finishFirst = resolve }))
    mocks.authFromLogin = auth('retry@example.test', 'retry-access')
    const service = new AccountService()

    const first = service.addViaLogin('embedded')
    expect(service.isLoginInProgress()).toBe(true)
    service.cancelAddViaLogin()
    expect(service.isLoginInProgress()).toBe(false)

    const second = service.addViaLogin('embedded')
    expect(service.isLoginInProgress()).toBe(true)
    finishFirst()

    await expect(first).rejects.toThrow('已取消登录')
    await expect(second).resolves.toMatchObject({ email: 'retry@example.test', status: 'ok' })
    expect(service.isLoginInProgress()).toBe(false)
  })

  it('aligns mismatched workspace access_token via accountSession/switch before writing live auth', async () => {
    const makeJwt = (payload: Record<string, unknown>) =>
      `h.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.s`
    const personalAccess = makeJwt({
      email: 'member@nkust.edu.tw',
      'https://api.openai.com/auth': { chatgpt_plan_type: 'free', chatgpt_account_id: 'ws-personal' }
    })
    const teamAccess = makeJwt({
      email: 'member@nkust.edu.tw',
      'https://api.openai.com/auth': { chatgpt_plan_type: 'team', chatgpt_account_id: 'ws-team' }
    })
    const brokenTeamAuth = JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: {
        id_token: personalAccess,
        access_token: personalAccess,
        refresh_token: 'shared-refresh',
        account_id: 'ws-team'
      }
    })
    const account = storeAccount(brokenTeamAuth, 'ok')
    const storePath = path.join(mocks.directory, 'accounts.json')
    const storeData = JSON.parse(fs.readFileSync(storePath, 'utf8'))
    storeData.accounts[0].workspaceId = 'ws-team'
    storeData.accounts[0].planType = 'team'
    fs.writeFileSync(storePath, JSON.stringify(storeData))

    let seedAccountId: string | null = null
    mocks.listAccountSessions.mockImplementationOnce(async (_refresh: boolean, home: string) => {
      const seed = JSON.parse(fs.readFileSync(path.join(home, 'auth.json'), 'utf8'))
      seedAccountId = seed.tokens.account_id
      return { activeSessionId: 'sess-1', sessions: [{ sessionId: 'sess-1', isActive: true }] }
    })
    mocks.switchAccountSession.mockImplementationOnce(
      async (_sessionId: string, targetWs: string, _allowBrowser: boolean, home: string) => {
        const updated = JSON.stringify({
          auth_mode: 'chatgpt',
          tokens: {
            id_token: personalAccess,
            access_token: teamAccess,
            refresh_token: 'shared-refresh',
            account_id: targetWs
          }
        })
        fs.writeFileSync(path.join(home, 'auth.json'), updated)
        return { activeSessionId: 'sess-1', sessions: [] }
      }
    )

    const service = new AccountService()
    const switched = await service.switchAccount(account.id)
    expect(switched.success).toBe(true)
    expect(seedAccountId).toBe('ws-personal')
    expect(mocks.switchAccountSession).toHaveBeenCalledWith('sess-1', 'ws-team', false, expect.any(String))

    const liveWritten = JSON.parse(fs.readFileSync(path.join(mocks.directory, 'auth.json'), 'utf8'))
    expect(liveWritten.tokens.account_id).toBe('ws-team')
    expect(liveWritten.tokens.access_token).toBe(teamAccess)

    const persistedBlob = fs.readFileSync(path.join(mocks.directory, account.encryptedAuthBlobRef), 'utf8')
    expect(JSON.parse(persistedBlob.slice(10)).tokens.access_token).toBe(teamAccess)
  })

  it('aborts switch without overwriting live auth when workspace alignment requires browser login', async () => {
    const makeJwt = (payload: Record<string, unknown>) =>
      `h.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.s`
    const personalAccess = makeJwt({
      email: 'sso@company.test',
      'https://api.openai.com/auth': { chatgpt_plan_type: 'free', chatgpt_account_id: 'ws-personal' }
    })
    const brokenTeamAuth = JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: {
        id_token: personalAccess,
        access_token: personalAccess,
        refresh_token: 'shared-refresh',
        account_id: 'ws-sso'
      }
    })
    const account = storeAccount(brokenTeamAuth, 'ok')
    const storePath = path.join(mocks.directory, 'accounts.json')
    const storeData = JSON.parse(fs.readFileSync(storePath, 'utf8'))
    storeData.accounts[0].workspaceId = 'ws-sso'
    fs.writeFileSync(storePath, JSON.stringify(storeData))

    const previousLive = JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'keep-me', account_id: 'ws-keep' } })
    fs.writeFileSync(path.join(mocks.directory, 'auth.json'), previousLive)

    mocks.listAccountSessions.mockResolvedValueOnce({ activeSessionId: 'sess-sso', sessions: [] })
    mocks.switchAccountSession.mockResolvedValueOnce({ auth_url: 'https://auth.openai.com/sso', login_id: 'login-sso' })

    const service = new AccountService()
    const switched = await service.switchAccount(account.id)
    expect(switched.success).toBe(false)
    expect(switched.warning).toBe('该工作区需要重新登录')
    expect(fs.readFileSync(path.join(mocks.directory, 'auth.json'), 'utf8')).toBe(previousLive)
  })

  it('aborts switch without writing live auth when signal is aborted during alignment', async () => {
    const makeJwt = (payload: Record<string, unknown>) =>
      `h.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.s`
    const personalAccess = makeJwt({
      email: 'abort@company.test',
      'https://api.openai.com/auth': { chatgpt_plan_type: 'free', chatgpt_account_id: 'ws-personal' }
    })
    const brokenTeamAuth = JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: {
        id_token: personalAccess,
        access_token: personalAccess,
        refresh_token: 'shared-refresh',
        account_id: 'ws-team'
      }
    })
    const account = storeAccount(brokenTeamAuth, 'ok')
    const storePath = path.join(mocks.directory, 'accounts.json')
    const storeData = JSON.parse(fs.readFileSync(storePath, 'utf8'))
    storeData.accounts[0].workspaceId = 'ws-team'
    fs.writeFileSync(storePath, JSON.stringify(storeData))

    const previousLive = JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'keep-me', account_id: 'ws-keep' } })
    fs.writeFileSync(path.join(mocks.directory, 'auth.json'), previousLive)

    const abortController = new AbortController()
    mocks.listAccountSessions.mockImplementationOnce(async () => {
      abortController.abort()
      return { activeSessionId: 'sess-abort', sessions: [] }
    })

    const service = new AccountService()
    const switched = await service.switchAccount(account.id, { signal: abortController.signal })
    expect(switched.success).toBe(false)
    expect(switched.cancelled).toBe(true)
    expect(fs.readFileSync(path.join(mocks.directory, 'auth.json'), 'utf8')).toBe(previousLive)
  })
})
