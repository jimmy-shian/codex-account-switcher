import { type ChildProcessWithoutNullStreams, spawn, type StdioOptions } from 'child_process'
import fs from 'fs'
import path from 'path'
import * as readline from 'readline'

type JsonRpcRequest = {
  method: string
  id?: number | string
  params?: unknown
}

type JsonRpcResponse = {
  id?: number | string
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

type NotifyHandler = (params: unknown) => void
type LoginCompletion = { loginId?: string | null; success?: boolean; error?: string | null }

type SpawnTarget = {
  command: string
  args: string[]
}

type CodexRpcClientOptions = {
  proxyUrl?: string | null
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function hasRateLimitSignal(value: unknown): boolean {
  const obj = asRecord(value)
  if (!obj) return false
  return (
    obj.primary !== undefined ||
    obj.secondary !== undefined ||
    obj.rateLimits !== undefined ||
    obj.rateLimitsByLimitId !== undefined ||
    obj.limit_id !== undefined ||
    obj.limitId !== undefined
  )
}

function findRateLimitsPayload(value: unknown, depth = 0): unknown | null {
  if (depth > 8) return null
  const obj = asRecord(value)
  if (!obj) {
    if (Array.isArray(value)) {
      for (const item of value) {
        const hit = findRateLimitsPayload(item, depth + 1)
        if (hit) return hit
      }
    }
    return null
  }

  const direct = obj.rate_limits ?? obj.rateLimits
  if (hasRateLimitSignal(direct)) return direct

  for (const child of Object.values(obj)) {
    const hit = findRateLimitsPayload(child, depth + 1)
    if (hit) return hit
  }
  return null
}

const DEFAULT_RPC_TIMEOUT_MS = 20_000
const ACCOUNT_READ_TIMEOUT_MS = 30_000
const LOGIN_START_TIMEOUT_MS = 30_000
const CHAT_SEND_TIMEOUT_MS = 45_000
const DEFAULT_NO_PROXY =
  'localhost,127.0.0.1,::1,.local,*.local,10.*,10.0.0.0/8,192.168.*,192.168.0.0/16,172.16.*,172.17.*,172.18.*,172.19.*,172.20.*,172.21.*,172.22.*,172.23.*,172.24.*,172.25.*,172.26.*,172.27.*,172.28.*,172.29.*,172.30.*,172.31.*,172.16.0.0/12'

export type ChatMessageResult = {
  sessionRateLimits: unknown | null
}

export class CodexRpcClient {
  private proc: ChildProcessWithoutNullStreams | null = null
  private rl: readline.Interface | null = null
  private nextId = 1
  private stderrBuf = ''
  private lastServerRequest: { method: string; params: unknown } | null = null
  private pending = new Map<
    number | string,
    {
      method: string
      resolve: (v: unknown) => void
      reject: (e: Error) => void
      timeout: ReturnType<typeof setTimeout> | null
    }
  >()
  private notifyHandlers = new Map<string, Set<NotifyHandler>>()
  private loginWaitAbort: ((error: Error) => void) | null = null
  private earlyLoginCompletion: LoginCompletion | null = null

  constructor(
    private readonly codexExe: string,
    private readonly codexHome: string,
    private readonly options: CodexRpcClientOptions = {}
  ) {}

  onNotify(method: string, fn: NotifyHandler): () => void {
    let set = this.notifyHandlers.get(method)
    if (!set) {
      set = new Set()
      this.notifyHandlers.set(method, set)
    }
    set.add(fn)
    return () => {
      set!.delete(fn)
    }
  }

  private appendStderr(chunk: Buffer | string): void {
    const s = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    this.stderrBuf = (this.stderrBuf + s).slice(-6000)
  }

  private createChild(): ChildProcessWithoutNullStreams {
    const env: Record<string, string | undefined> = { ...process.env, CODEX_HOME: this.codexHome }
    const proxyUrl = this.options.proxyUrl?.trim()
    if (proxyUrl) {
      env.HTTP_PROXY = proxyUrl
      env.HTTPS_PROXY = proxyUrl
      env.ALL_PROXY = proxyUrl
      env.http_proxy = proxyUrl
      env.https_proxy = proxyUrl
      env.all_proxy = proxyUrl
      env.NO_PROXY = env.NO_PROXY || DEFAULT_NO_PROXY
      env.no_proxy = env.no_proxy || DEFAULT_NO_PROXY
    }
    delete env.ELECTRON_RUN_AS_NODE
    const cwd = this.codexHome
    // 直接內嵌，避免 as const 產生 readonly tuple 與 StdioOptions 不相容
    const stdio: StdioOptions = ['pipe', 'pipe', 'pipe']

    const target = this.resolveSpawnTarget()
    return spawn(target.command, target.args, {
      stdio,
      env,
      cwd,
      windowsHide: true
    }) as ChildProcessWithoutNullStreams
  }

  private resolveSpawnTarget(): SpawnTarget {
    if (process.platform === 'win32' && !this.codexExe.toLowerCase().endsWith('.exe')) {
      const baseDir = path.dirname(this.codexExe)
      const jsPath = path.join(baseDir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
      const nodeExe = path.join(baseDir, 'node.exe')
      if (path.basename(this.codexExe).toLowerCase().startsWith('codex') && fs.existsSync(jsPath)) {
        return {
          command: fs.existsSync(nodeExe) ? nodeExe : 'node',
          args: [jsPath, 'app-server']
        }
      }
    }

    return {
      command: this.codexExe,
      args: ['app-server']
    }
  }

  getLastStderrHint(): string {
    const t = this.stderrBuf.trim()
    return t ? t.slice(-2000) : ''
  }

  getLastServerRequest(): { method: string; params: unknown } | null {
    return this.lastServerRequest
  }

  private buildRpcTimeoutError(method: string, timeoutMs: number): Error {
    const lastServerMethod = this.lastServerRequest?.method ? `；最近服务端请求：${this.lastServerRequest.method}` : ''
    const stderrHint = this.getLastStderrHint()
    const stderrDetail = stderrHint ? `\n--- stderr ---\n${stderrHint}` : ''
    return new Error(`RPC ${method} 超时（${timeoutMs}ms）${lastServerMethod}${stderrDetail}`)
  }

  private rejectPending(id: number | string, error: Error): void {
    const pending = this.pending.get(id)
    if (!pending) return
    this.pending.delete(id)
    if (pending.timeout != null) clearTimeout(pending.timeout)
    pending.reject(error)
  }

  private rejectAllPending(error: Error): void {
    const entries = Array.from(this.pending.keys())
    for (const id of entries) {
      this.rejectPending(id, error)
    }
  }

  async start(): Promise<void> {
    if (this.proc) throw new Error('app-server 已启动')
    this.stderrBuf = ''
    this.proc = this.createChild()
    this.proc.stderr?.on('data', (c: Buffer) => this.appendStderr(c))
    this.proc.on('error', (err) => {
      this.loginWaitAbort?.(err)
      this.rejectAllPending(err)
    })
    this.proc.on('exit', (code, signal) => {
      const hint = this.getLastStderrHint()
      const msg =
        hint.length > 0
          ? `codex app-server 退出 code=${code} signal=${signal}\n--- stderr ---\n${hint}`
          : `codex app-server 退出 code=${code} signal=${signal}`
      const error = new Error(msg)
      this.loginWaitAbort?.(error)
      this.rejectAllPending(error)
    })
    this.rl = readline.createInterface({ input: this.proc.stdout })
    this.rl.on('line', (line) => this.dispatchLine(line))
    await this.handshake()
  }

  private send(msg: JsonRpcRequest | JsonRpcResponse): void {
    if (!this.proc?.stdin) throw new Error('stdin 不可用')
    this.proc.stdin.write(`${JSON.stringify(msg)}\n`)
  }

  private dispatchLine(line: string): void {
    const t = line.trim()
    if (!t) return
    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(t) as Record<string, unknown>
    } catch {
      return
    }
    if (typeof msg.method === 'string' && msg.id !== undefined && msg.result === undefined && msg.error === undefined) {
      this.lastServerRequest = { method: msg.method, params: msg.params }
      this.handleServerRequest(msg as JsonRpcRequest)
      return
    }
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
      const id = msg.id as number | string
      const p = this.pending.get(id)
      if (p) {
        this.pending.delete(id)
        if (p.timeout != null) clearTimeout(p.timeout)
        if (msg.error) {
          const e = msg.error as { message?: string }
          p.reject(new Error(e.message ?? 'JSON-RPC error'))
        } else {
          p.resolve(msg.result)
        }
      }
      return
    }
    if (typeof msg.method === 'string' && msg.id === undefined) {
      const method = msg.method
      const params = msg.params
      const set = this.notifyHandlers.get(method)
      if (method === 'account/login/completed' && !this.loginWaitAbort) {
        this.earlyLoginCompletion = asRecord(params) as LoginCompletion | null
      }
      if (set) {
        for (const fn of set) {
          try {
            fn(params)
          } catch {
            /* ignore */
          }
        }
      }
    }
  }

  private handleServerRequest(msg: JsonRpcRequest): void {
    const id = msg.id!
    if (msg.method === 'account/chatgptAuthTokens/refresh') {
      this.send({ id, result: {} })
      return
    }
    this.send({ id, result: {} })
  }

  private request<T>(method: string, params?: unknown, timeoutMs = DEFAULT_RPC_TIMEOUT_MS): Promise<T> {
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      const timeout =
        timeoutMs > 0
          ? setTimeout(() => {
              this.rejectPending(id, this.buildRpcTimeoutError(method, timeoutMs))
            }, timeoutMs)
          : null
      this.pending.set(id, {
        method,
        resolve: (v) => resolve(v as T),
        reject,
        timeout
      })
      try {
        this.send({ method, id, params })
      } catch (e) {
        this.rejectPending(id, e instanceof Error ? e : new Error(String(e)))
      }
    })
  }

  private async handshake(): Promise<void> {
    await this.request('initialize', {
      clientInfo: {
        name: 'codex-account-switcher',
        title: 'Codex Account Switcher',
        version: '1.0.0'
      },
      capabilities: {
        experimentalApi: true
      }
    })
    this.send({ method: 'initialized', params: {} })
  }

  async loginWithChatgpt(): Promise<{ loginId: string; authUrl: string }> {
    const res = (await this.request('account/login/start', {
      type: 'chatgpt'
    }, LOGIN_START_TIMEOUT_MS)) as {
      loginId?: string
      authUrl?: string
    }
    if (!res?.loginId || !res?.authUrl) {
      throw new Error('account/login/start 未返回 loginId 或 authUrl')
    }
    return { loginId: res.loginId, authUrl: res.authUrl }
  }

  async loginWithChatgptDeviceCode(): Promise<{
    loginId: string
    verificationUrl: string
    userCode: string
  }> {
    const res = (await this.request('account/login/start', {
      type: 'chatgptDeviceCode'
    }, LOGIN_START_TIMEOUT_MS)) as {
      loginId?: string
      verificationUrl?: string
      userCode?: string
    }
    if (!res?.loginId || !res?.verificationUrl || !res?.userCode) {
      throw new Error('account/login/start 未返回设备码登录所需字段')
    }
    return {
      loginId: res.loginId,
      verificationUrl: res.verificationUrl,
      userCode: res.userCode
    }
  }

  waitLoginCompleted(loginId: string, timeoutMs: number): Promise<{ success: boolean; error: string | null }> {
    const early = this.earlyLoginCompletion
    this.earlyLoginCompletion = null
    if (early?.loginId === loginId) return Promise.resolve({ success: !!early.success, error: early.error ?? null })
    return new Promise((resolve, reject) => {
      let to: ReturnType<typeof setTimeout> | undefined
      let offNotify: (() => void) | undefined
      const cleanup = (): void => {
        if (to != null) clearTimeout(to)
        offNotify?.()
        to = undefined
        offNotify = undefined
      }
      this.loginWaitAbort = (error) => {
        this.loginWaitAbort = null
        cleanup()
        reject(error)
      }
      to = setTimeout(() => {
        this.loginWaitAbort = null
        cleanup()
        reject(new Error('登录超时'))
      }, timeoutMs)
      offNotify = this.onNotify('account/login/completed', (params) => {
        const p = params as LoginCompletion | null
        if (p?.loginId !== loginId) return
        this.loginWaitAbort = null
        cleanup()
        resolve({ success: !!p.success, error: p.error ?? null })
      })
    })
  }

  async readAccount(refreshToken: boolean): Promise<unknown> {
    return this.request('account/read', { refreshToken }, ACCOUNT_READ_TIMEOUT_MS)
  }

  async listAccountSessions(refreshWorkspaceMetadata = true): Promise<unknown> {
    return this.request('accountSession/list', { refreshWorkspaceMetadata }, CHAT_SEND_TIMEOUT_MS)
  }

  async switchAccountSession(
    sessionId: string,
    accountId: string,
    allowBrowserLogin = false
  ): Promise<unknown> {
    return this.request(
      'accountSession/switch',
      { sessionId, accountId, allowBrowserLogin },
      CHAT_SEND_TIMEOUT_MS
    )
  }

  async readRateLimits(): Promise<unknown> {
    return this.request('account/rateLimits/read', {})
  }

  async callTool(toolName: string, args: Record<string, unknown>): Promise<unknown> {
    return this.request('tools/call', { name: toolName, arguments: args })
  }

  async listTools(): Promise<unknown> {
    return this.request('tools/list', {})
  }

  private waitTurnCompleted(threadId: string, turnId: string, timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const off = this.onNotify('turn/completed', (params) => {
        const p = params as {
          threadId?: string
          turn?: {
            id?: string
            status?: string
            error?: { message?: string | null } | string | null
          }
        }
        if (p.threadId !== threadId || p.turn?.id !== turnId) return
        cleanup()
        const err = p.turn?.error
        if (err) {
          const msg = typeof err === 'string' ? err : (err.message ?? 'turn 执行失败')
          reject(new Error(msg))
          return
        }
        if (p.turn?.status && p.turn.status !== 'completed') {
          reject(new Error(`turn 未完成，状态=${p.turn.status}`))
          return
        }
        resolve()
      })

      const cleanup = (): void => {
        if (timer != null) clearTimeout(timer)
        off()
        timer = undefined
      }

      timer = setTimeout(() => {
        cleanup()
        reject(new Error('等待 turn/completed 超时'))
      }, timeoutMs)
    })
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }

  private findThreadPathById(threadId: string): string | null {
    const sessionsDir = path.join(this.codexHome, 'sessions')
    if (!fs.existsSync(sessionsDir)) return null
    const suffix = `${threadId}.jsonl`
    const stack = [sessionsDir]
    let found: string | null = null

    while (stack.length > 0) {
      const dir = stack.pop()!
      let entries: fs.Dirent[]
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          stack.push(fullPath)
        } else if (entry.isFile() && entry.name.endsWith(suffix)) {
          found = fullPath
        }
      }
    }

    return found
  }

  private async readLatestRateLimitsFromSession(
    threadPath: string | null | undefined,
    threadId: string | null | undefined
  ): Promise<unknown | null> {
    for (let attempt = 0; attempt < 8; attempt++) {
      const candidatePath = threadPath ?? (threadId ? this.findThreadPathById(threadId) : null)
      try {
        if (candidatePath && fs.existsSync(candidatePath)) {
          const raw = fs.readFileSync(candidatePath, 'utf8')
          const lines = raw
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter((line) => line.length > 0)
          for (let i = lines.length - 1; i >= 0; i--) {
            let item: unknown
            try {
              item = JSON.parse(lines[i])
            } catch {
              continue
            }
            const row = item as {
              type?: string
              payload?: { type?: string; rate_limits?: unknown }
            }
            if (row.type === 'event_msg' && row.payload?.type === 'token_count') {
              const hit = findRateLimitsPayload(row.payload)
              if (hit) return hit
            }
          }
        }
      } catch {
        /* session read failure should not break warmup */
      }
      await this.sleep(250)
    }
    return null
  }

  private async sendChatMessageViaTurnApi(message: string): Promise<ChatMessageResult> {
    const threadRes = (await this.request('thread/start', {}, DEFAULT_RPC_TIMEOUT_MS)) as {
      thread?: { id?: string | null; path?: string | null } | null
      threadId?: string | null
    }
    const threadId = threadRes.thread?.id ?? threadRes.threadId ?? null
    if (!threadId) throw new Error('thread/start 未返回 thread.id')
    const threadPath = threadRes.thread?.path ?? null

    const turnRes = (await this.request('turn/start', {
      threadId,
      input: [{ type: 'text', text: message }]
    }, DEFAULT_RPC_TIMEOUT_MS)) as {
      turn?: { id?: string | null }
    }
    const turnId = turnRes.turn?.id ?? null
    if (!turnId) throw new Error('turn/start 未返回 turn.id')

    await this.waitTurnCompleted(threadId, turnId, 45000)
    return {
      sessionRateLimits: await this.readLatestRateLimitsFromSession(threadPath, threadId)
    }
  }

  async sendChatMessage(message: string): Promise<ChatMessageResult> {
    // 新版 app-server（0.118+）使用 thread/turn 协议
    let firstError: Error | null = null
    try {
      return await this.sendChatMessageViaTurnApi(message)
    } catch (e) {
      firstError = e instanceof Error ? e : new Error(String(e))
      // 继续尝试旧版兼容路径
    }

    // 尝试调用旧版聊天工具
    try {
      const tools = await this.listTools()
      const t = tools as { tools?: Array<{ name?: string }> }
      if (t.tools) {
        const chatTool = t.tools.find(
          (tool) =>
            tool.name?.toLowerCase().includes('chat') ||
            tool.name?.toLowerCase().includes('message') ||
            tool.name?.toLowerCase().includes('send')
        )
        if (chatTool?.name) {
          await this.callTool(chatTool.name, { message })
          return { sessionRateLimits: null }
        }
      }
    } catch {
      // 工具列表不可用，继续尝试下一个接口
    }

    // 兼容部分旧接口
    try {
      await this.request('chat/completions', {
        model: 'gpt-4o',
        messages: [{ role: 'user', content: message }],
        max_tokens: 10
      }, CHAT_SEND_TIMEOUT_MS)
      return { sessionRateLimits: null }
    } catch {
      // 继续尝试
    }

    try {
      await this.request('chat/send', { message }, CHAT_SEND_TIMEOUT_MS)
      return { sessionRateLimits: null }
    } catch {
      const detail = firstError?.message?.trim()
      throw new Error(detail ? `发送聊天消息失败：${detail}` : '发送聊天消息失败')
    }
  }

  dispose(): void {
    if (this.loginWaitAbort) {
      const abort = this.loginWaitAbort
      this.loginWaitAbort = null
      try {
        abort(new Error('已取消登录'))
      } catch {
        /* */
      }
    }
    try {
      this.rl?.close()
    } catch {
      /* */
    }
    this.rl = null
    const proc = this.proc
    this.proc = null
    if (proc) {
      try {
        if (process.platform === 'win32' && typeof proc.pid === 'number' && proc.pid > 0) {
          const killer = spawn('taskkill.exe', ['/F', '/T', '/PID', String(proc.pid)], {
            windowsHide: true,
            stdio: 'ignore'
          })
          killer.on('error', () => {})
          killer.unref()
        }
      } catch {
        void 0
      }
      try {
        proc.kill()
      } catch {
        void 0
      }
    }
    this.rejectAllPending(new Error('codex app-server 已关闭'))
    this.notifyHandlers.clear()
    this.earlyLoginCompletion = null
    this.stderrBuf = ''
    this.lastServerRequest = null
  }
}
