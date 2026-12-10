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
})
