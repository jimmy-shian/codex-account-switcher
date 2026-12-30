import { randomUUID } from 'crypto'
import { BrowserWindow, clipboard, dialog, session, shell } from 'electron'
import fs from 'fs'
import https from 'https'
import net from 'net'
import os from 'os'
import path from 'path'
import tls from 'tls'
import zlib from 'zlib'
import type {
  AccountStatus,
  AccountsStoreFile,
  ExportAuthJsonSummary,
  ImportAuthJsonSummary,
  LiveSessionInfo,
  LiveSessionStatus,
  LoginMode,
  QuotaCredits,
  QuotaSnapshot,
  QuotaWindow,
  ResetCreditsInfo,
  SavedAccount,
  SwitchResult
} from '@shared/types'
import { getQuotaDisplayWindows } from '@shared/quota-summary'
import {
  decodeJwtPayload,
  extractAccessTokenFromAuthContent,
  extractAccessTokenWorkspaceId,
  extractAccountClaimsFromAuthContent,
  extractStringTokenFromAuthContent,
  extractWorkspaceHeaderFromAuthContent,
  extractWorkspaceIdOnlyFromAuthContent,
  extractWorkspacesFromAccountsCheck,
  isAccessTokenWorkspaceAligned,
  replaceAccountIdInAuthContent
} from './auth-identity'
import { atomicWriteAuthJson, atomicWriteFile, backupLiveAuthIfExists } from './auth-atomic'
import { readEncryptedBlob, writeEncryptedBlob } from './crypto-blob'
import { CodexRpcClient } from './codex-rpc'
import { fingerprintFromAuthContent, stableFingerprintFromAuthContent } from './fingerprint'
import { mapRateLimitsToSnapshot, mapTokenCountRateLimitsToSnapshot, mapUsagePayloadToSnapshot } from './quota-map'
import { blobPathForRef, getAccountsJsonPath, getCodexDir, getLiveAuthPath, resolveCodexExecutable } from './paths'
import { getProxyUrl, mainText } from './settings'

const LOGIN_TIMEOUT_MS = 15 * 60 * 1000
/** 內嵌登入窗的 session 分區；Google 帳號殘留就卡在這裡 */
export const LOGIN_PARTITION = 'persist:codex-login'
export type { LoginMode }
const AUTH_JSON_EXPORT_TYPE = 'codex-account-switcher-export'
const AUTH_JSON_EXPORT_VERSION = 1
const IMPORTED_JSON_EMAIL_PLACEHOLDER = '（JSON 导入，刷新后显示邮箱）'
const IMPORTED_EXPORT_EMAIL_PLACEHOLDER = '（备份导入，刷新后显示邮箱）'
const REFRESH_CONCURRENCY = 8
const BATCH_WARMUP_MIN_REMAINING_PERCENT = 95
const USAGE_ENDPOINT_URL = 'https://chatgpt.com/backend-api/wham/usage'
const RESET_CREDITS_ENDPOINT_URL = 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits'
const ACCOUNTS_CHECK_ENDPOINT_URL = 'https://chatgpt.com/backend-api/accounts/check/v4-2023-04-27'
const USAGE_FETCH_TIMEOUT_MS = 15000
const AUX_FETCH_TIMEOUT_MS = 5000
const WORKSPACE_DISCOVERY_COOLDOWN_MS = 10 * 60_000
const DEFAULT_AUTH_ISSUER = 'https://auth.openai.com'
const DEFAULT_AUTH_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann'
const REFRESH_TOKEN_SCOPES = 'openid profile email'
const ACCESS_TOKEN_REFRESH_AHEAD_SECONDS = 60

const ACCOUNT_STATUSES: AccountStatus[] = [
  'ok',
  'unauthorized',
  'no_quota',
  'app_server_failed',
  'snapshot_corrupt',
  'idle',
  'refreshing'
]

type ImportPlainOutcome = 'imported' | 'updated' | 'skipped'

type ImportAuthMetadata = {
  email?: string
  nickname?: string
  planType?: string | null
  addedAt?: string
  lastRefreshedAt?: string | null
  lastQuotaSnapshot?: QuotaSnapshot | null
  status?: AccountStatus
}

type ImportAuthEntry = {
  content: string
  placeholderEmail: string
  metadata?: ImportAuthMetadata
}

type RefreshAccountPatch = Partial<
  Pick<
    SavedAccount,
    | 'email'
    | 'planType'
    | 'workspaceId'
    | 'workspaceName'
    | 'lastQuotaSnapshot'
    | 'lastRefreshedAt'
    | 'status'
    | 'fingerprint'
    | 'stableFingerprint'
  >
>

function emptyStore(): AccountsStoreFile {
  return { version: 1, accounts: [] }
}

function loadStore(): AccountsStoreFile {
  const p = getAccountsJsonPath()
  if (!fs.existsSync(p)) return emptyStore()
  try {
    const raw = fs.readFileSync(p, 'utf8')
    const o = JSON.parse(raw) as AccountsStoreFile
    if (!o.accounts) o.accounts = []
    return o
  } catch {
    return emptyStore()
  }
}

function saveStore(store: AccountsStoreFile): void {
  const p = getAccountsJsonPath()
  atomicWriteFile(p, JSON.stringify(store, null, 2))
}

function readAuthJsonFromHome(codexHome: string): string {
  const p = path.join(codexHome, 'auth.json')
  if (!fs.existsSync(p)) throw new Error('临时目录未生成 auth.json')
  return fs.readFileSync(p, 'utf8')
}

function tryParseJsonObject(content: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(content)
    return asRecord(parsed)
  } catch {
    return null
  }
}

function normalizeAuthContentForRuntime(content: string): string {
  const target = tryParseJsonObject(content)
  if (!target) return content

  const merged: Record<string, unknown> = { ...target }
  if (merged.auth_mode === undefined && asRecord(target.tokens)) {
    merged.auth_mode = 'chatgpt'
  }
  if (merged.OPENAI_API_KEY === undefined) merged.OPENAI_API_KEY = null
  if (typeof merged.last_refresh !== 'string' || merged.last_refresh.trim().length === 0) {
    merged.last_refresh = new Date().toISOString()
  }

  return JSON.stringify(merged, null, 2)
}

function writeAuthToHome(codexHome: string, content: string): void {
  if (!fs.existsSync(codexHome)) fs.mkdirSync(codexHome, { recursive: true })
  const p = path.join(codexHome, 'auth.json')
  atomicWriteAuthJson(p, normalizeAuthContentForRuntime(content))
}

function parseChatgptAccount(readRes: unknown): { email: string | null; planType: string | null } {
  const r = readRes as {
    account?: { type?: string; email?: string; planType?: string } | null
  }
  const a = r.account
  if (!a) return { email: null, planType: null }
  if (a.type === 'apiKey') return { email: null, planType: null }
  return { email: a.email ?? null, planType: a.planType ?? null }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function messageFromUnknown(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isUnauthorizedRefreshError(error: unknown): boolean {
  const authCode = /^(?:invalid_grant|invalid_token|refresh_token_(?:expired|reused|invalidated))$/i
  if (error instanceof HttpStatusError) return error.statusCode === 401 || authCode.test(error.code ?? '')
  const message = messageFromUnknown(error)
  if (/^RPC .* 超时/.test(message)) return false
  return /\b401\b|\bunauthori[sz]ed\b|\binvalid_grant\b|refresh_token_(?:expired|reused|invalidated)|\btoken (?:has expired|was already used|was invalidated|has been revoked)\b/i.test(message)
}

function statusFromRefreshError(error: unknown): 'unauthorized' | 'app_server_failed' {
  return isUnauthorizedRefreshError(error) ? 'unauthorized' : 'app_server_failed'
}

function emptyImportAuthJsonSummary(files = 0): ImportAuthJsonSummary {
  return {
    files,
    accounts: 0,
    imported: 0,
    updated: 0,
    skipped: 0,
    failed: 0,
    accountIds: [],
    errors: []
  }
}

function mergeImportAuthJsonSummary(target: ImportAuthJsonSummary, source: ImportAuthJsonSummary): void {
  target.files += source.files
  target.accounts += source.accounts
  target.imported += source.imported
  target.updated += source.updated
  target.skipped += source.skipped
  target.failed += source.failed
  for (const accountId of source.accountIds) {
    if (!target.accountIds.includes(accountId)) target.accountIds.push(accountId)
  }
  target.errors.push(...source.errors)
}

function countImportPlainOutcome(summary: ImportAuthJsonSummary, outcome: ImportPlainOutcome): void {
  summary.accounts += 1
  if (outcome === 'imported') summary.imported += 1
  else if (outcome === 'updated') summary.updated += 1
  else summary.skipped += 1
}

function addImportedAccountId(summary: ImportAuthJsonSummary, accountId: string): void {
  if (!summary.accountIds.includes(accountId)) summary.accountIds.push(accountId)
}

function stringFromMetadata(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function nullableStringFromMetadata(value: unknown): string | null | undefined {
  if (value === null) return null
  return stringFromMetadata(value)
}

function quotaSnapshotFromMetadata(value: unknown): QuotaSnapshot | null | undefined {
  if (value === null) return null
  if (asRecord(value)) return value as QuotaSnapshot
  return undefined
}

function accountStatusFromMetadata(value: unknown): AccountStatus | undefined {
  if (typeof value !== 'string') return undefined
  if (!ACCOUNT_STATUSES.includes(value as AccountStatus)) return undefined
  return value === 'refreshing' ? 'idle' : (value as AccountStatus)
}

function parseJsonObjectOrThrow(content: string, label: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch {
    throw new Error(`${label} 不是合法的 JSON，格式有误`)
  }
  const obj = asRecord(parsed)
  if (!obj) throw new Error(`${label} 不是 JSON 对象，格式有误`)
  return obj
}

function stringifyAuthJsonValue(value: unknown, label: string): string {
  let parsed = value
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value)
    } catch {
      throw new Error(`${label} 的 authJson 字符串不是有效 JSON`)
    }
  }
  if (!asRecord(parsed)) throw new Error(`${label} 的 authJson 不是 JSON 对象，格式有误`)
  return JSON.stringify(parsed, null, 2)
}

/** 匯入前確認內容看起來是 codex auth.json，避免匯入後才發現是一般 JSON */
function assertAuthJsonTokens(content: string, label: string): void {
  const obj = parseJsonObjectOrThrow(content, label)
  if (extractAccessTokenFromAuthContent(content)) return
  const apiKey = obj.OPENAI_API_KEY
  if (typeof apiKey === 'string' && apiKey.trim().length > 0) return
  throw new Error(`${label} 找不到 tokens.access_token，也不是 API key 模式，可能不是 codex auth.json`)
}

function metadataFromExportedAccount(account: Record<string, unknown>): ImportAuthMetadata {
  const metadata: ImportAuthMetadata = {}
  const email = stringFromMetadata(account.email)
  const nickname = stringFromMetadata(account.nickname)
  const planType = nullableStringFromMetadata(account.planType)
  const addedAt = stringFromMetadata(account.addedAt)
  const lastRefreshedAt = nullableStringFromMetadata(account.lastRefreshedAt)
  const lastQuotaSnapshot = quotaSnapshotFromMetadata(account.lastQuotaSnapshot)
  const status = accountStatusFromMetadata(account.status)

  if (email) metadata.email = email
  if (nickname) metadata.nickname = nickname
  if (planType !== undefined) metadata.planType = planType
  if (addedAt) metadata.addedAt = addedAt
  if (lastRefreshedAt !== undefined) metadata.lastRefreshedAt = lastRefreshedAt
  if (lastQuotaSnapshot !== undefined) metadata.lastQuotaSnapshot = lastQuotaSnapshot
  if (status) metadata.status = status
  return metadata
}

function parseAuthJsonImportEntries(filePath: string, content: string): ImportAuthEntry[] {
  const fileLabel = path.basename(filePath)
  const parsed = parseJsonObjectOrThrow(content, fileLabel)

  if (parsed.type === AUTH_JSON_EXPORT_TYPE) {
    if (parsed.version !== AUTH_JSON_EXPORT_VERSION) {
      throw new Error(`${fileLabel} 的备份版本是 ${String(parsed.version)}，目前只支持版本 ${AUTH_JSON_EXPORT_VERSION}`)
    }
    if (!Array.isArray(parsed.accounts)) {
      throw new Error(`${fileLabel} 缺少 accounts 数组，不是本工具导出的备份`)
    }
    if (parsed.accounts.length === 0) {
      throw new Error(`${fileLabel} 的 accounts 数组是空的，没有账号可导入`)
    }
    return parsed.accounts.map((item, index) => {
      const account = asRecord(item)
      if (!account) throw new Error(`${fileLabel} 第 ${index + 1} 个账号不是 JSON 对象`)
      const label = `${fileLabel} 第 ${index + 1} 个账号`
      const metadata = metadataFromExportedAccount(account)
      const entryContent = stringifyAuthJsonValue(account.authJson, label)
      assertAuthJsonTokens(entryContent, label)
      return {
        content: entryContent,
        placeholderEmail: metadata.email ?? IMPORTED_EXPORT_EMAIL_PLACEHOLDER,
        metadata
      }
    })
  }

  assertAuthJsonTokens(content, fileLabel)
  return [{ content, placeholderEmail: IMPORTED_JSON_EMAIL_PLACEHOLDER }]
}

function exportAccountLabel(account: SavedAccount): string {
  return account.nickname || account.email || account.id
}

function sanitizeExportFileName(value: string): string {
  let safe = value
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '')

  if (!safe) safe = 'account'
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(safe)) safe = `_${safe}`
  return safe.length > 120 ? safe.slice(0, 120).replace(/[. ]+$/g, '') : safe
}

function exportFileBaseName(account: SavedAccount, index: number): string {
  const parts = [account.nickname, account.email]
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !part.startsWith('（'))
  const uniqueParts = parts.filter((part, partIndex) => parts.indexOf(part) === partIndex)
  return sanitizeExportFileName(uniqueParts.join(' - ') || `account-${index + 1}-${account.id.slice(0, 8)}`)
}

function uniqueExportFilePath(directoryPath: string, baseName: string, usedPaths: Set<string>): string {
  let suffix = 0
  while (true) {
    const name = suffix === 0 ? `${baseName}.json` : `${baseName} (${suffix + 1}).json`
    const candidate = path.join(directoryPath, name)
    const key = candidate.toLowerCase()
    if (!usedPaths.has(key) && !fs.existsSync(candidate)) {
      usedPaths.add(key)
      return candidate
    }
    suffix += 1
  }
}

function uniqueAccountIds(accountIds: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const accountId of accountIds) {
    if (seen.has(accountId)) continue
    seen.add(accountId)
    out.push(accountId)
  }
  return out
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIndex = 0
  const workerCount = Math.min(Math.max(1, limit), items.length)

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const index = nextIndex
        nextIndex += 1
        if (index >= items.length) return
        results[index] = await worker(items[index], index)
      }
    })
  )

  return results
}

function toNullableNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim().length > 0) {
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }
  return null
}

function hasWindowSignal(value: unknown): boolean {
  const obj = asRecord(value)
  if (!obj) return false
  return (
    toNullableNumber(obj.usedPercent) != null ||
    toNullableNumber(obj.windowDurationMins) != null ||
    toNullableNumber(obj.resetsAt) != null
  )
}

function pickBucketForCompletenessCheck(rateRaw: unknown): Record<string, unknown> | null {
  const root = asRecord(rateRaw)
  if (!root) return null

  const byId = asRecord(root.rateLimitsByLimitId)
  if (byId) {
    const codex = asRecord(byId.codex)
    if (codex) return codex
    for (const key of Object.keys(byId)) {
      const item = asRecord(byId[key])
      if (item) return item
    }
  }
  return asRecord(root.rateLimits)
}

function isRateLimitsPayloadIncomplete(rateRaw: unknown): boolean {
  const bucket = pickBucketForCompletenessCheck(rateRaw)
  if (!bucket) return true

  const primary = asRecord(bucket.primary)
  const secondary = asRecord(bucket.secondary)
  const hasPrimary = hasWindowSignal(primary)
  const hasSecondary = hasWindowSignal(secondary)
  if (!hasPrimary && !hasSecondary) return true

  const primaryDuration = toNullableNumber(primary?.windowDurationMins)
  const secondaryDuration = toNullableNumber(secondary?.windowDurationMins)
  return primaryDuration == null && secondaryDuration == null
}

function extractRefreshTokenFromAuthContent(content: string): string | null {
  return extractStringTokenFromAuthContent(content, ['refresh_token', 'refreshtoken'])
}

function extractTokenExp(token: string | null): number | null {
  if (!token) return null
  const exp = decodeJwtPayload(token)?.exp
  return typeof exp === 'number' && Number.isFinite(exp) ? exp : null
}

function shouldRefreshAccessToken(accessToken: string | null): boolean {
  const exp = extractTokenExp(accessToken)
  if (exp == null) return false
  return exp <= Math.floor(Date.now() / 1000) + ACCESS_TOKEN_REFRESH_AHEAD_SECONDS
}

function extractClientIdClaim(token: string | null): string | null {
  if (!token) return null
  const clientId = decodeJwtPayload(token)?.client_id
  return typeof clientId === 'string' && clientId.trim().length > 0 ? clientId.trim() : null
}

function shouldUseDeviceCodeLogin(err: unknown): boolean {
  const msg = String(err instanceof Error ? err.message : err).toLowerCase()
  return (
    msg.includes('failed to start login server') ||
    msg.includes('already in use') ||
    msg.includes('port 127.0.0.1:1455')
  )
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function quotaMutationSignature(snapshot: QuotaSnapshot | null): string {
  if (!snapshot) return 'null'
  const extras = (snapshot.buckets ?? [])
    .map(
      (b) =>
        `${b.limitId}:${b.primary?.usedPercent ?? ''}:${b.primary?.resetsAt ?? ''}:${b.secondary?.usedPercent ?? ''}:${b.secondary?.resetsAt ?? ''}`
    )
    .join('|')
  return [
    snapshot.limitId,
    snapshot.primary?.usedPercent ?? '',
    snapshot.primary?.resetsAt ?? '',
    snapshot.secondary?.usedPercent ?? '',
    snapshot.secondary?.resetsAt ?? '',
    extras
  ].join('#')
}

function summarizeWindow(window: QuotaWindow | null | undefined): Record<string, number | null> | null {
  if (!window) return null
  return {
    usedPercent: window.usedPercent ?? null,
    resetsAt: window.resetsAt ?? null,
    windowDurationMins: window.windowDurationMins ?? null
  }
}

function summarizeSnapshot(snapshot: QuotaSnapshot | null): Record<string, unknown> | null {
  if (!snapshot) return null
  return {
    limitId: snapshot.limitId,
    planType: snapshot.planType ?? null,
    primary: summarizeWindow(snapshot.primary),
    secondary: summarizeWindow(snapshot.secondary),
    signature: quotaMutationSignature(snapshot)
  }
}

function summarizeAuthContent(content: string): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch {
    return {
      parseOk: false,
      hasAccessToken: false,
      topLevelKeys: []
    }
  }
  const root = asRecord(parsed)
  const tokens = asRecord(root?.tokens)
  const meta = asRecord(root?.meta)
  return {
    parseOk: true,
    hasAccessToken: !!extractAccessTokenFromAuthContent(content),
    hasTokensObject: !!tokens,
    topLevelKeys: root ? Object.keys(root) : [],
    tokenKeys: tokens ? Object.keys(tokens) : [],
    metaKeys: meta ? Object.keys(meta) : []
  }
}

function shouldWarmupInBatch(snapshot: QuotaSnapshot | null): boolean {
  if (!snapshot) return false
  const display = getQuotaDisplayWindows(snapshot)
  return [display.fiveHour, display.sevenDay].some(
    (item) => item.provided && item.remaining != null && item.remaining >= BATCH_WARMUP_MIN_REMAINING_PERCENT
  )
}

function proxyPortLabel(proxyUrl: string): string {
  try {
    return new URL(proxyUrl).port || proxyUrl
  } catch {
    return proxyUrl
  }
}

function compactErrorMessage(message: string): string {
  return message.replace(/\s+/g, ' ').trim().slice(0, 300)
}

/** 檔案系統錯誤碼轉成人看得懂的原因，避免直接丟 ENOENT / EPERM */
const FS_ERROR_HINTS: Record<string, string> = {
  ENOENT: '文件不存在或已被移动',
  EACCES: '没有访问该路径的权限',
  EPERM: '没有访问该路径的权限',
  EISDIR: '选中的是文件夹，不是文件',
  ENOTDIR: '路径中的某一段不是文件夹',
  EBUSY: '文件被其他程序占用',
  ENOSPC: '磁盘空间不足',
  EROFS: '目标是只读位置，无法写入'
}

function describeFsError(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code === 'string' && FS_ERROR_HINTS[code]) return FS_ERROR_HINTS[code]
  return compactErrorMessage(messageFromUnknown(error))
}

type WarmupCaptureResult = {
  email: string | null
  planType: string | null
  credits: QuotaCredits | null
  sessionRaw: unknown | null
  sessionSnapshot: QuotaSnapshot | null
  authoritativeSnapshot: QuotaSnapshot | null
  messageSent: boolean
  sendError: string | null
}

export type WarmupOneResult = {
  account: SavedAccount
  mode: 'warmed' | 'refreshed' | 'failed'
  message: string
}

export type WarmupBatchResult = {
  attempted: number
  warmed: number
  failed: number
  lastMessage: string | null
}

class HttpStatusError extends Error {
  readonly code: string | null

  constructor(readonly statusCode: number, body: Buffer) {
    super(`HTTP status ${statusCode}`)
    const error = tryParseJsonObject(body.toString('utf8'))?.error
    this.code = stringFromMetadata(asRecord(error)?.code) ?? stringFromMetadata(error) ?? null
  }
}

type JsonHttpRequestOptions = {
  method?: 'GET' | 'POST'
  headers?: Record<string, string>
  body?: string | Buffer | null
}

function safeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim()
}

function buildUsageRequestHeaders(accessToken: string, workspaceId?: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${accessToken}`,
    Accept: 'application/json',
    'Accept-Encoding': 'identity',
    Connection: 'close'
  }
  if (workspaceId) headers['ChatGPT-Account-ID'] = workspaceId
  return headers
}

function parseProxyUrl(proxyUrl: string): { host: string; port: number; authHeader: string | null } {
  const proxy = new URL(proxyUrl)
  if (proxy.protocol !== 'http:') {
    throw new Error(`暂不支持的代理协议：${proxy.protocol}`)
  }
  const host = proxy.hostname
  const port = Number(proxy.port || 80)
  if (!host || !Number.isFinite(port)) throw new Error(`无效代理地址：${proxyUrl}`)
  const authHeader =
    proxy.username || proxy.password
      ? `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}`
      : null
  return { host, port, authHeader }
}

function decodeChunkedBody(body: Buffer): Buffer {
  const chunks: Buffer[] = []
  let offset = 0
  while (offset < body.length) {
    const lineEnd = body.indexOf('\r\n', offset)
    if (lineEnd < 0) throw new Error('chunked 响应头不完整')
    const line = body.slice(offset, lineEnd).toString('latin1').split(';')[0].trim()
    const size = Number.parseInt(line, 16)
    if (!Number.isFinite(size)) throw new Error('chunked 响应长度无效')
    offset = lineEnd + 2
    if (size === 0) break
    if (offset + size > body.length) throw new Error('chunked 响应内容不完整')
    chunks.push(body.slice(offset, offset + size))
    offset += size + 2
  }
  return Buffer.concat(chunks)
}

function parseRawHttpResponse(raw: Buffer): { statusCode: number; headers: Record<string, string>; body: Buffer } {
  const headerEnd = raw.indexOf('\r\n\r\n')
  if (headerEnd < 0) throw new Error('usage endpoint 响应缺少 header')
  const headerText = raw.slice(0, headerEnd).toString('latin1')
  const lines = headerText.split('\r\n')
  const statusCode = Number(lines[0]?.match(/^HTTP\/1\.[01]\s+(\d+)/i)?.[1])
  if (!Number.isFinite(statusCode)) throw new Error('usage endpoint 响应状态无效')
  const headers: Record<string, string> = {}
  for (const line of lines.slice(1)) {
    const index = line.indexOf(':')
    if (index <= 0) continue
    headers[line.slice(0, index).trim().toLowerCase()] = line.slice(index + 1).trim()
  }
  // 明確標註型別：zlib 與自製解碼器回傳 Buffer<ArrayBufferLike>，避免推導成更窄的型別
  let body: Buffer<ArrayBufferLike> = raw.slice(headerEnd + 4)
  if (headers['transfer-encoding']?.toLowerCase().includes('chunked')) {
    body = decodeChunkedBody(body)
  }
  const encoding = headers['content-encoding']?.toLowerCase()
  if (encoding === 'gzip') body = zlib.gunzipSync(body)
  else if (encoding === 'deflate') body = zlib.inflateSync(body)
  else if (encoding === 'br') body = zlib.brotliDecompressSync(body)
  return { statusCode, headers, body }
}

function requestJsonViaHttpProxy(
  urlString: string,
  options: JsonHttpRequestOptions,
  proxyUrl: string,
  timeoutMs: number
): Promise<unknown> {
  const target = new URL(urlString)
  if (target.protocol !== 'https:') throw new Error(`暂不支持的目标协议：${target.protocol}`)
  const proxy = parseProxyUrl(proxyUrl)
  const proxyLabel = proxyPortLabel(proxyUrl)
  const method = options.method ?? 'GET'
  const body = options.body == null ? null : Buffer.isBuffer(options.body) ? options.body : Buffer.from(options.body)
  const headers = { ...(options.headers ?? {}) }
  if (body && headers['Content-Length'] == null && headers['content-length'] == null) {
    headers['Content-Length'] = String(body.length)
  }
  if (body && headers['Content-Type'] == null && headers['content-type'] == null) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded'
  }

  return new Promise((resolve, reject) => {
    let finished = false
    let timer: ReturnType<typeof setTimeout> | null = null
    let proxySocket: net.Socket | null = null
    let secureSocket: tls.TLSSocket | null = null

    const finish = (error: Error | null, value?: unknown): void => {
      if (finished) return
      finished = true
      if (timer) clearTimeout(timer)
      proxySocket?.destroy()
      secureSocket?.destroy()
      if (error) reject(error)
      else resolve(value)
    }

    timer = setTimeout(() => finish(new Error(`usage endpoint 代理 ${proxyLabel} 超时`)), timeoutMs)
    proxySocket = net.connect({ host: proxy.host, port: proxy.port })
    let connectBuffer = Buffer.alloc(0)

    const onProxyData = (chunk: Buffer): void => {
      connectBuffer = Buffer.concat([connectBuffer, chunk])
      const headerEnd = connectBuffer.indexOf('\r\n\r\n')
      if (headerEnd < 0) return
      const connectHead = connectBuffer.slice(0, headerEnd).toString('latin1')
      const connectStatus = Number(connectHead.match(/^HTTP\/1\.[01]\s+(\d+)/i)?.[1])
      if (connectStatus !== 200) {
        finish(new Error(`代理 ${proxyLabel} CONNECT status ${connectStatus || 'unknown'}`))
        return
      }

      proxySocket?.off('data', onProxyData)
      secureSocket = tls.connect(
        {
          socket: proxySocket ?? undefined,
          servername: target.hostname,
          ALPNProtocols: ['http/1.1']
        },
        () => {
          const requestPath = `${target.pathname}${target.search}`
          const requestLines = [
            `${method} ${requestPath} HTTP/1.1`,
            `Host: ${target.host}`,
            ...Object.entries(headers).map(([key, value]) => `${key}: ${safeHeaderValue(value)}`),
            '',
            ''
          ]
          secureSocket?.write(requestLines.join('\r\n'))
          if (body) secureSocket?.write(body)
        }
      )

      const responseChunks: Buffer[] = []
      secureSocket.on('data', (data) => responseChunks.push(data))
      secureSocket.on('end', () => {
        try {
          const response = parseRawHttpResponse(Buffer.concat(responseChunks))
          if (response.statusCode < 200 || response.statusCode >= 300) {
            finish(new HttpStatusError(response.statusCode, response.body))
            return
          }
          finish(null, JSON.parse(response.body.toString('utf8')))
        } catch (e) {
          finish(e instanceof Error ? e : new Error(String(e)))
        }
      })
      secureSocket.on('error', (e) => finish(e))
    }

    proxySocket.on('connect', () => {
      const connectLines = [
        `CONNECT ${target.hostname}:443 HTTP/1.1`,
        `Host: ${target.hostname}:443`,
        'Proxy-Connection: Keep-Alive'
      ]
      if (proxy.authHeader) connectLines.push(`Proxy-Authorization: ${proxy.authHeader}`)
      connectLines.push('', '')
      proxySocket?.write(connectLines.join('\r\n'))
    })
    proxySocket.on('data', onProxyData)
    proxySocket.on('error', (e) => finish(e))
  })
}

function requestJsonDirect(
  urlString: string,
  options: JsonHttpRequestOptions,
  timeoutMs: number
): Promise<unknown> {
  const target = new URL(urlString)
  if (target.protocol !== 'https:') throw new Error(`暂不支持的目标协议：${target.protocol}`)
  const method = options.method ?? 'GET'
  const body = options.body == null ? null : Buffer.isBuffer(options.body) ? options.body : Buffer.from(options.body)
  const headers = { ...(options.headers ?? {}) }
  if (body && headers['Content-Length'] == null && headers['content-length'] == null) {
    headers['Content-Length'] = String(body.length)
  }
  if (body && headers['Content-Type'] == null && headers['content-type'] == null) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded'
  }

  return new Promise((resolve, reject) => {
    let finished = false
    const finish = (error: Error | null, value?: unknown): void => {
      if (finished) return
      finished = true
      if (error) reject(error)
      else resolve(value)
    }

    const req = https.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || 443,
        path: `${target.pathname}${target.search}`,
        method,
        headers
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          try {
            const statusCode = res.statusCode ?? 0
            if (statusCode < 200 || statusCode >= 300) {
              finish(new HttpStatusError(statusCode, Buffer.concat(chunks)))
              return
            }
            finish(null, JSON.parse(Buffer.concat(chunks).toString('utf8')))
          } catch (e) {
            finish(e instanceof Error ? e : new Error(String(e)))
          }
        })
        res.on('error', (e) => finish(e))
      }
    )
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`请求超时（${timeoutMs}ms）`))
    })
    req.on('error', (e) => finish(e))
    if (body) req.write(body)
    req.end()
  })
}

async function requestJson(
  urlString: string,
  options: JsonHttpRequestOptions,
  timeoutMs: number
): Promise<unknown> {
  const proxyUrl = getProxyUrl()
  if (!proxyUrl) return requestJsonDirect(urlString, options, timeoutMs)
  return requestJsonViaHttpProxy(urlString, options, proxyUrl, timeoutMs)
}

async function fetchUsageSnapshotByAccessToken(accessToken: string, workspaceId?: string | null): Promise<unknown> {
  const request = { headers: buildUsageRequestHeaders(accessToken, workspaceId) }
  try {
    return await requestJson(USAGE_ENDPOINT_URL, request, USAGE_FETCH_TIMEOUT_MS)
  } catch (e) {
    if (e instanceof HttpStatusError && (e.statusCode === 401 || e.statusCode === 403)) throw e
    throw new Error(`usage endpoint 请求失败：${compactErrorMessage(messageFromUnknown(e))}`)
  }
}

async function fetchAccountsCheckByAccessToken(accessToken: string): Promise<unknown | null> {
  const request = { headers: buildUsageRequestHeaders(accessToken, null) }
  try {
    return await requestJson(ACCOUNTS_CHECK_ENDPOINT_URL, request, AUX_FETCH_TIMEOUT_MS)
  } catch {
    return null
  }
}

/** ISO8601 / RFC3339 转 Unix 秒；解析失败返回 null */
function parseIso8601ToUnixSeconds(value: unknown): number | null {
  if (typeof value !== 'string' || !value.trim()) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null
}

/**
 * 拉取该账号所有「可用」的主动重置券，按到期时间升序（最早在前）。
 * `GET /backend-api/wham/rate-limit-reset-credits`（只读、不消耗）。
 * 失败时返回 null，不阻断额度刷新主流程。
 */
async function fetchResetCreditsByAccessToken(
  accessToken: string,
  workspaceId?: string | null
): Promise<ResetCreditsInfo | null> {
  const request = { headers: buildUsageRequestHeaders(accessToken, workspaceId) }
  let raw: unknown
  try {
    raw = await requestJson(RESET_CREDITS_ENDPOINT_URL, request, AUX_FETCH_TIMEOUT_MS)
  } catch {
    return null
  }
  const root = asRecord(raw)
  if (!root) return null
  // credits 非 array 视为格式异常，返回 null 保留 usage payload 解析出的数量
  if (!Array.isArray(root.credits)) return null
  const available: number[] = []
  for (const c of root.credits) {
    const obj = asRecord(c)
    if (!obj) continue
    if (obj.status !== 'available') continue
    const expiresAt = parseIso8601ToUnixSeconds(obj.expires_at ?? obj.expiresAt)
    if (expiresAt != null) available.push(expiresAt)
  }
  available.sort((a, b) => a - b)
  const availableCount = toNullableNumber(root.available_count ?? root.availableCount)
  return {
    availableCount: availableCount ?? available.length,
    nearestExpiresAt: available.length ? available[0] : null
  }
}

function resolveIssuerFromAuthContent(content: string): string {
  try {
    const root = asRecord(JSON.parse(content))
    const meta = asRecord(root?.meta)
    const issuer = stringFromMetadata(meta?.issuer)
    return issuer ?? DEFAULT_AUTH_ISSUER
  } catch {
    return DEFAULT_AUTH_ISSUER
  }
}

function resolveRefreshTokenUrl(issuer: string): string {
  const trimmed = issuer.trim().replace(/\/+$/g, '')
  if (!trimmed) return `${DEFAULT_AUTH_ISSUER}/oauth/token`
  if (trimmed.endsWith('/oauth/token')) return trimmed
  return `${trimmed}/oauth/token`
}

function updateAuthContentTokens(
  authContent: string,
  refreshed: { access_token?: unknown; refresh_token?: unknown; id_token?: unknown }
): { content: string; accessToken: string } {
  const root = asRecord(JSON.parse(authContent))
  if (!root) throw new Error('auth.json 应为 JSON 对象')
  const tokens = asRecord(root.tokens)
  if (!tokens) throw new Error('auth.json 缺少 tokens 对象')

  if (typeof refreshed.access_token !== 'string' || refreshed.access_token.trim().length === 0) {
    throw new Error('refresh token 响应缺少 access_token')
  }
  tokens.access_token = refreshed.access_token.trim()
  if (typeof refreshed.refresh_token === 'string' && refreshed.refresh_token.trim().length > 0) {
    tokens.refresh_token = refreshed.refresh_token.trim()
  }
  if (typeof refreshed.id_token === 'string' && refreshed.id_token.trim().length > 0) {
    tokens.id_token = refreshed.id_token.trim()
  }
  root.tokens = tokens
  root.last_refresh = new Date().toISOString()
  return {
    content: JSON.stringify(root, null, 2),
    accessToken: refreshed.access_token.trim()
  }
}

async function refreshAuthContentAccessToken(authContent: string): Promise<{ content: string; accessToken: string }> {
  const refreshToken = extractRefreshTokenFromAuthContent(authContent)
  if (!refreshToken) throw new Error('auth.json 缺少 refresh_token')

  const accessToken = extractAccessTokenFromAuthContent(authContent)
  const idToken = extractStringTokenFromAuthContent(authContent, ['id_token', 'idtoken'])
  const clientId = extractClientIdClaim(accessToken) ?? extractClientIdClaim(idToken) ?? DEFAULT_AUTH_CLIENT_ID
  const body = new URLSearchParams({
    client_id: clientId,
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    scope: REFRESH_TOKEN_SCOPES
  }).toString()
  const request: JsonHttpRequestOptions = {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
      Connection: 'close'
    },
    body
  }
  const url = resolveRefreshTokenUrl(resolveIssuerFromAuthContent(authContent))
  try {
    const refreshed = await requestJson(url, request, USAGE_FETCH_TIMEOUT_MS)
    return updateAuthContentTokens(authContent, asRecord(refreshed) ?? {})
  } catch (e) {
    if (e instanceof HttpStatusError && (e.statusCode === 400 || e.statusCode === 401 || e.statusCode === 403)) {
      throw e
    }
    throw new Error(`refresh token 请求失败：${compactErrorMessage(messageFromUnknown(e))}`)
  }
}

export class AccountService {
  private loginSession: { client: CodexRpcClient; cancelled: boolean } | null = null
  private loginWindow: BrowserWindow | null = null
  private readonly refreshes = new Map<string, Promise<SavedAccount>>()
  private readonly warmups = new Map<string, Promise<WarmupOneResult>>()
  private batchWarmupInFlight: Promise<WarmupBatchResult> | null = null
  private readonly discoveringWorkspaces = new Set<string>()
  private readonly workspaceDiscoveryInFlight = new Set<string>()
  private readonly lastWorkspaceDiscoveryAt = new Map<string, number>()
  private activeWarmups = 0

  isLoginInProgress(): boolean {
    return this.loginSession !== null
  }

  isWarmupInProgress(): boolean {
    return this.activeWarmups > 0 || this.batchWarmupInFlight !== null
  }

  cancelAddViaLogin(): void {
    const s = this.loginSession
    if (!s) return
    this.loginSession = null
    s.cancelled = true
    this.closeLoginWindow()
    s.client.dispose()
  }

  private closeLoginWindow(): void {
    const win = this.loginWindow
    this.loginWindow = null
    if (!win) return
    try {
      if (!win.isDestroyed()) win.close()
    } catch {
      /* */
    }
  }

  /** 清掉內嵌登入窗的 cookie / 快取，下次登入 Google 就會重新給選帳號 */
  async clearLoginSession(): Promise<void> {
    const ses = session.fromPartition(LOGIN_PARTITION)
    try {
      await ses.clearStorageData({
        storages: [
          'cookies',
          'filesystem',
          'indexdb',
          'localstorage',
          'shadercache',
          'websql',
          'serviceworkers',
          'cachestorage'
        ]
      })
    } catch {
      /* 舊版 Electron 不認部分 storage 名稱時忽略，繼續清快取 */
    }
    try {
      await ses.clearCache()
    } catch {
      /* */
    }
  }

  /** 在應用程式內開啟登入頁，避免切換到外部瀏覽器 */
  private createEmbeddedLoginWindow(): BrowserWindow {
    if (this.loginWindow) return this.loginWindow
    const win = new BrowserWindow({
      width: 520,
      height: 760,
      title: mainText('Codex 登录'),
      show: true,
      backgroundColor: '#ffffff',
      icon: path.join(process.resourcesPath, process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
      autoHideMenuBar: true,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        spellcheck: false,
        backgroundThrottling: false,
        partition: `codex-login-${randomUUID()}`
      }
    })
    this.loginWindow = win
    win.webContents?.setWindowOpenHandler?.(({ url }) => {
      if (/^https?:\/\//i.test(url)) {
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            width: 520,
            height: 720,
            autoHideMenuBar: true,
            backgroundColor: '#ffffff',
            webPreferences: {
              contextIsolation: true,
              nodeIntegration: false,
              spellcheck: false
            }
          }
        }
      }
      return { action: 'deny' }
    })
    win.on('closed', () => {
      if (this.loginWindow !== win) return
      this.loginWindow = null
      this.cancelAddViaLogin()
    })
    return win
  }

  /** 用系統瀏覽器開啟登入頁，完全不受內嵌窗殘留帳號影響，也不佔內嵌渲染資源 */
  private async openExternalLoginWindow(authUrl: string): Promise<void> {
    this.closeLoginWindow()
    try {
      clipboard.writeText(authUrl)
    } catch {
      /* */
    }
    try {
      await shell.openExternal(authUrl)
    } catch {
      /* 打不開時使用者仍可從剪貼簿手動貼上 */
    }
    void dialog.showMessageBox({
      type: 'info',
      title: mainText('外部浏览器登录'),
      message: mainText('已打开登录页，链接已复制'),
      detail: mainText('完成后自动加入')
    }).catch(() => {})
  }

  private patchStoredAccount(accountId: string, patch: RefreshAccountPatch, expectedRef?: string): SavedAccount {
    const store = loadStore()
    const acc = store.accounts.find((a) => a.id === accountId)
    if (!acc) throw new Error('未找到账号')
    if (expectedRef && acc.encryptedAuthBlobRef !== expectedRef) return acc
    Object.assign(acc, patch)
    saveStore(store)
    return acc
  }

  applyLocalQuotaPatch(
    accountId: string,
    updater: (account: SavedAccount) => RefreshAccountPatch | null
  ): { account: SavedAccount; changed: boolean } | null {
    const store = loadStore()
    const acc = store.accounts.find((a) => a.id === accountId)
    if (!acc) return null
    const patch = updater(acc)
    if (!patch) return { account: acc, changed: false }
    Object.assign(acc, patch)
    saveStore(store)
    return { account: acc, changed: true }
  }

  private readMatchingLiveAuth(account: SavedAccount): string | null {
    try {
      const raw = fs.readFileSync(getLiveAuthPath(), 'utf8')
      if (fingerprintFromAuthContent(raw) === account.fingerprint) return raw
      if (!account.stableFingerprint || stableFingerprintFromAuthContent(raw) !== account.stableFingerprint) return null
      const email = stringFromMetadata(extractAccountClaimsFromAuthContent(raw).email)
      return email && account.email.includes('@') && email.toLowerCase() !== account.email.toLowerCase() ? null : raw
    } catch {
      return null
    }
  }

  private persistRefreshedAuth(account: SavedAccount, previous: string, content: string, useLive: boolean): void {
    const stored = loadStore().accounts.find((item) => item.id === account.id)
    if (!stored || stored.encryptedAuthBlobRef !== account.encryptedAuthBlobRef) return
    if (useLive) {
      const livePath = getLiveAuthPath()
      const currentLive = this.readMatchingLiveAuth(account)
      if (currentLive !== null) {
        if (currentLive !== previous) return
        if (content !== previous) atomicWriteFile(livePath, content)
      } else if (readEncryptedBlob(blobPathForRef(account.encryptedAuthBlobRef)) !== previous) {
        return
      }
    }
    writeEncryptedBlob(blobPathForRef(account.encryptedAuthBlobRef), content)
    this.patchStoredAccount(account.id, {
      fingerprint: fingerprintFromAuthContent(content),
      stableFingerprint: stableFingerprintFromAuthContent(content) ?? undefined
    })
  }

  private async readRateLimitsWithRepair(client: CodexRpcClient): Promise<unknown> {
    let rateRaw = await client.readRateLimits()
    if (!isRateLimitsPayloadIncomplete(rateRaw)) return rateRaw

    // 配额窗口信息缺失时，发送一次最小对话触发服务端刷新，再重读。
    try {
      await client.sendChatMessage('hi')
    } catch {
      return rateRaw
    }

    try {
      rateRaw = await client.readRateLimits()
    } catch {
      // 重读失败时保留第一次结果，避免直接报错中断刷新流程。
    }
    return rateRaw
  }

  private async readUsageSnapshotFromHome(home: string): Promise<unknown> {
    const authContent = readAuthJsonFromHome(home)
    const accessToken = extractAccessTokenFromAuthContent(authContent)
    if (!accessToken) throw new Error('auth.json 缺少 access_token')
    return fetchUsageSnapshotByAccessToken(accessToken, extractWorkspaceHeaderFromAuthContent(authContent, accessToken))
  }

  /** 从 home 读取重置券明细；失败返回 null，不阻断额度刷新 */
  private async readResetCreditsFromHome(home: string): Promise<ResetCreditsInfo | null> {
    try {
      const authContent = readAuthJsonFromHome(home)
      const accessToken = extractAccessTokenFromAuthContent(authContent)
      if (!accessToken) return null
      return await fetchResetCreditsByAccessToken(
        accessToken,
        extractWorkspaceHeaderFromAuthContent(authContent, accessToken)
      )
    } catch {
      return null
    }
  }

  private async readUsageQuotaSnapshotFromHome(
    home: string,
    planTypeFallback: string | null,
    creditsFallback: QuotaCredits | null
  ): Promise<QuotaSnapshot | null> {
    const usageRaw = await this.readUsageSnapshotFromHome(home)
    return mapUsagePayloadToSnapshot(usageRaw, planTypeFallback, creditsFallback)
  }

  private async refreshOneViaUsageEndpoint(
    account: SavedAccount,
    authContent: string,
    saveAuth: (content: string) => void
  ): Promise<SavedAccount | null> {
    let currentAuthContent = authContent
    let accessToken = extractAccessTokenFromAuthContent(currentAuthContent)
    const hasRefreshToken = Boolean(extractRefreshTokenFromAuthContent(currentAuthContent))
    let tokenRefreshed = false

    const targetWorkspaceId = account.workspaceId ?? extractWorkspaceIdOnlyFromAuthContent(currentAuthContent, accessToken)
    const alignCurrent = async (content: string): Promise<{ content: string; aligned: boolean }> => {
      if (!targetWorkspaceId || isAccessTokenWorkspaceAligned(content, targetWorkspaceId)) {
        return { content, aligned: true }
      }
      const aligned = await this.alignAuthContentToWorkspace(content, targetWorkspaceId)
      return { content: aligned.aligned ? aligned.content : content, aligned: aligned.aligned }
    }

    const renew = async () => {
      const refreshed = await refreshAuthContentAccessToken(currentAuthContent)
      const aligned = await alignCurrent(refreshed.content)
      const nextContent = aligned.content
      const nextAccessToken = extractAccessTokenFromAuthContent(nextContent) ?? refreshed.accessToken
      saveAuth(nextContent)
      currentAuthContent = nextContent
      tokenRefreshed = true
      return nextAccessToken
    }
    if (hasRefreshToken && (!accessToken || shouldRefreshAccessToken(accessToken))) accessToken = await renew()
    if (!accessToken) return null
    if (targetWorkspaceId && !isAccessTokenWorkspaceAligned(currentAuthContent, targetWorkspaceId)) {
      const aligned = await alignCurrent(currentAuthContent)
      if (aligned.aligned && aligned.content !== currentAuthContent) {
        saveAuth(aligned.content)
        currentAuthContent = aligned.content
        accessToken = extractAccessTokenFromAuthContent(currentAuthContent) ?? accessToken
      }
    }

    let usageRaw: unknown
    try {
      usageRaw = await fetchUsageSnapshotByAccessToken(
        accessToken,
        extractWorkspaceHeaderFromAuthContent(currentAuthContent, accessToken)
      )
    } catch (e) {
      if (!(e instanceof HttpStatusError) || e.statusCode !== 401 || !hasRefreshToken || tokenRefreshed) throw e
      accessToken = await renew()
      usageRaw = await fetchUsageSnapshotByAccessToken(
        accessToken,
        extractWorkspaceHeaderFromAuthContent(currentAuthContent, accessToken)
      )
    }

    const root = asRecord(usageRaw)
    const email = stringFromMetadata(root?.email) ?? null
    const planType = stringFromMetadata(root?.plan_type ?? root?.planType) ?? account.planType
    const snap = mapUsagePayloadToSnapshot(usageRaw, planType, null)
    if (!snap) return null

    if (account.lastQuotaSnapshot?.resetCredits) {
      snap.resetCredits = account.lastQuotaSnapshot.resetCredits
    }

    const patch: RefreshAccountPatch = {
      lastQuotaSnapshot: snap,
      lastRefreshedAt: new Date().toISOString(),
      status: 'ok'
    }
    const workspaceId = extractWorkspaceIdOnlyFromAuthContent(currentAuthContent, accessToken)
    if (workspaceId && workspaceId !== account.workspaceId) patch.workspaceId = workspaceId
    if (email) patch.email = email
    if (snap.planType) patch.planType = snap.planType
    else if (planType) patch.planType = planType

    const updated = this.patchStoredAccount(account.id, patch, account.encryptedAuthBlobRef)
    const shouldDiscover =
      !this.workspaceDiscoveryInFlight.has(updated.id) &&
      (updated.status !== 'ok' ||
        account.status !== 'ok' ||
        workspaceId !== account.workspaceId ||
        Date.now() - (this.lastWorkspaceDiscoveryAt.get(updated.id) ?? 0) >= WORKSPACE_DISCOVERY_COOLDOWN_MS)
    const wsHeader = extractWorkspaceHeaderFromAuthContent(currentAuthContent, accessToken)
    const [resetCredits] = await Promise.all([
      fetchResetCreditsByAccessToken(accessToken, wsHeader),
      shouldDiscover
        ? this.runWorkspaceDiscoveryGuarded(updated, currentAuthContent, accessToken, email ?? updated.email)
        : Promise.resolve()
    ])
    if (resetCredits) {
      const latest = loadStore().accounts.find((item) => item.id === updated.id)
      if (latest && latest.encryptedAuthBlobRef === account.encryptedAuthBlobRef && latest.lastQuotaSnapshot) {
        this.patchStoredAccount(
          updated.id,
          { lastQuotaSnapshot: { ...latest.lastQuotaSnapshot, resetCredits } },
          account.encryptedAuthBlobRef
        )
      }
    }
    return loadStore().accounts.find((item) => item.id === updated.id) ?? updated
  }

  private async runWorkspaceDiscoveryGuarded(
    account: SavedAccount,
    authContent: string,
    accessToken: string,
    fallbackEmail: string
  ): Promise<void> {
    if (this.workspaceDiscoveryInFlight.has(account.id)) return
    this.workspaceDiscoveryInFlight.add(account.id)
    try {
      await this.discoverRelatedWorkspaces(account, authContent, accessToken, fallbackEmail)
      this.lastWorkspaceDiscoveryAt.set(account.id, Date.now())
    } finally {
      this.workspaceDiscoveryInFlight.delete(account.id)
    }
  }

  private async discoverRelatedWorkspaces(
    account: SavedAccount,
    authContent: string,
    accessToken: string,
    fallbackEmail: string
  ): Promise<void> {
    const checkRaw = await fetchAccountsCheckByAccessToken(accessToken)
    if (!checkRaw) return
    const workspaces = extractWorkspacesFromAccountsCheck(checkRaw)
    if (workspaces.length === 0) return

    const currentWsId = account.workspaceId ?? extractWorkspaceIdOnlyFromAuthContent(authContent, accessToken)
    const currentWs = workspaces.find((ws) => ws.accountId === currentWsId)
    if (currentWs?.name && currentWs.name !== account.workspaceName) {
      this.patchStoredAccount(account.id, { workspaceName: currentWs.name }, account.encryptedAuthBlobRef)
    }

    const ignored = new Set(loadStore().ignoredWorkspaceIds ?? [])
    for (const ws of workspaces) {
      if (ws.accountId === currentWsId) continue
      if (ignored.has(ws.accountId)) continue
      const existingByWs = loadStore().accounts.find((item) => item.workspaceId === ws.accountId)
      if (existingByWs) {
        if (ws.name && ws.name !== existingByWs.workspaceName) {
          this.patchStoredAccount(existingByWs.id, { workspaceName: ws.name }, existingByWs.encryptedAuthBlobRef)
        }
        continue
      }
      if (this.discoveringWorkspaces.has(ws.accountId)) continue
      this.discoveringWorkspaces.add(ws.accountId)
      try {
        let usageRaw: unknown
        try {
          usageRaw = await fetchUsageSnapshotByAccessToken(accessToken, ws.accountId)
        } catch {
          continue
        }
        const usageRoot = asRecord(usageRaw)
        const usageEmail = stringFromMetadata(usageRoot?.email) ?? fallbackEmail
        const usagePlan = stringFromMetadata(usageRoot?.plan_type ?? usageRoot?.planType) ?? ws.planType
        const snap = mapUsagePayloadToSnapshot(usageRaw, usagePlan, null)
        if (!snap) continue
        const resetCredits = await fetchResetCreditsByAccessToken(accessToken, ws.accountId)
        if (resetCredits) snap.resetCredits = resetCredits

        const store = loadStore()
        if (store.accounts.some((item) => item.workspaceId === ws.accountId)) continue
        if ((store.ignoredWorkspaceIds ?? []).includes(ws.accountId)) continue

        const aligned = await this.alignAuthContentToWorkspace(authContent, ws.accountId)
        const clonedAuth = aligned.content
        const id = randomUUID()
        const ref = `blob.${id}.enc`
        writeEncryptedBlob(blobPathForRef(ref), clonedAuth)
        store.accounts.push({
          id,
          email: usageEmail,
          planType: snap.planType ?? usagePlan ?? null,
          nickname: '',
          fingerprint: fingerprintFromAuthContent(clonedAuth),
          stableFingerprint: stableFingerprintFromAuthContent(clonedAuth) ?? undefined,
          workspaceId: ws.accountId,
          workspaceName: ws.name,
          encryptedAuthBlobRef: ref,
          lastQuotaSnapshot: snap,
          status: 'ok',
          addedAt: new Date().toISOString(),
          lastRefreshedAt: new Date().toISOString()
        })
        saveStore(store)
      } finally {
        this.discoveringWorkspaces.delete(ws.accountId)
      }
    }
  }

  private async captureWarmupSnapshotFromClient(
    client: CodexRpcClient,
    home: string,
    planTypeFallback: string | null,
    useAppServerQuotaSnapshots = false
  ): Promise<WarmupCaptureResult> {
    const readRes = await client.readAccount(true)
    const { email, planType } = parseChatgptAccount(readRes)
    const credits = extractCreditsFromAccountRead(readRes)
    const effectivePlanType = planType ?? planTypeFallback
    let baseline: QuotaSnapshot | null = null
    try {
      if (useAppServerQuotaSnapshots) {
        const rateRaw = await client.readRateLimits()
        baseline = mapRateLimitsToSnapshot(
          rateRaw as Parameters<typeof mapRateLimitsToSnapshot>[0],
          effectivePlanType,
          credits
        )
      } else {
        baseline = await this.readUsageQuotaSnapshotFromHome(home, effectivePlanType, credits)
      }
    } catch {
      /* baseline 缺失时仍继续预热 */
    }
    const baselineSig = quotaMutationSignature(baseline)
    try {
      const sendRes = await client.sendChatMessage('hi')
      const sessionSnapshot = mapTokenCountRateLimitsToSnapshot(sendRes.sessionRateLimits, effectivePlanType, credits)
      const sessionSig = quotaMutationSignature(sessionSnapshot)
      let authoritativeSnapshot: QuotaSnapshot | null = null

      if (useAppServerQuotaSnapshots) {
        for (let attempt = 0; attempt < 5; attempt++) {
          if (attempt > 0) await sleep(1500)
          try {
            const rateRaw = await client.readRateLimits()
            const current = mapRateLimitsToSnapshot(
              rateRaw as Parameters<typeof mapRateLimitsToSnapshot>[0],
              effectivePlanType,
              credits
            )
            const currentSig = quotaMutationSignature(current)
            if (current && (currentSig === sessionSig || currentSig !== baselineSig)) {
              authoritativeSnapshot = current
              break
            }
          } catch {
            /* rate limit polling failure should not break warmup */
          }
        }
      } else {
        for (let attempt = 0; attempt < 5; attempt++) {
          if (attempt > 0) await sleep(1500)
          try {
            const current = await this.readUsageQuotaSnapshotFromHome(home, effectivePlanType, credits)
            const currentSig = quotaMutationSignature(current)
            if (currentSig === sessionSig || currentSig !== baselineSig) {
              authoritativeSnapshot = current
              break
            }
          } catch {
            /* usage polling failure should not break warmup */
          }
        }
      }

      if (!authoritativeSnapshot) {
        try {
          const rateRaw = await client.readRateLimits()
          const rateSnapshot = mapRateLimitsToSnapshot(
            rateRaw as Parameters<typeof mapRateLimitsToSnapshot>[0],
            effectivePlanType,
            credits
          )
          const rateSig = quotaMutationSignature(rateSnapshot)
          if (rateSnapshot && (rateSig === sessionSig || rateSig !== baselineSig)) {
            authoritativeSnapshot = rateSnapshot
          }
        } catch {
          /* rate limit fallback should not break warmup */
        }
      }

      return {
        email,
        planType,
        credits,
        sessionRaw: sendRes.sessionRateLimits,
        sessionSnapshot,
        authoritativeSnapshot,
        messageSent: true,
        sendError: null
      }
    } catch (e) {
      return {
        email,
        planType,
        credits,
        sessionRaw: null,
        sessionSnapshot: null,
        authoritativeSnapshot: null,
        messageSent: false,
        sendError: e instanceof Error ? e.message : String(e)
      }
    }
  }

  private async captureWarmupSnapshotUsingTempHome(
    codex: string,
    authContent: string,
    planTypeFallback: string | null,
    proxyUrl?: string | null
  ): Promise<WarmupCaptureResult> {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-switch-warmup-capture-'))
    let client: CodexRpcClient | null = null
    try {
      writeAuthToHome(home, authContent)
      client = new CodexRpcClient(codex, home, { proxyUrl })
      await client.start()
      return await this.captureWarmupSnapshotFromClient(client, home, planTypeFallback, !!proxyUrl)
    } finally {
      client?.dispose()
      try {
        fs.rmSync(home, { recursive: true, force: true })
      } catch {
        /* */
      }
    }
  }

  private async captureWarmupSnapshotUsingLiveHome(
    codex: string,
    authContent: string,
    planTypeFallback: string | null,
    proxyUrl?: string | null
  ): Promise<WarmupCaptureResult> {
    const livePath = getLiveAuthPath()
    const liveDir = getCodexDir()
    const originalLive = fs.existsSync(livePath) ? fs.readFileSync(livePath, 'utf8') : null
    let client: CodexRpcClient | null = null
    try {
      fs.mkdirSync(liveDir, { recursive: true })
      atomicWriteAuthJson(livePath, normalizeAuthContentForRuntime(authContent))
      client = new CodexRpcClient(codex, liveDir, { proxyUrl })
      await client.start()
      return await this.captureWarmupSnapshotFromClient(client, liveDir, planTypeFallback, !!proxyUrl)
    } finally {
      client?.dispose()
      try {
        if (originalLive == null) {
          if (fs.existsSync(livePath)) fs.rmSync(livePath, { force: true })
        } else {
          atomicWriteAuthJson(livePath, originalLive)
        }
      } catch {
        /* */
      }
    }
  }

  private async waitForQuotaMutation(
    home: string,
    baseline: QuotaSnapshot | null,
    planTypeFallback: string | null,
    creditsFallback: QuotaCredits | null,
    timeoutMs: number
  ): Promise<boolean> {
    const startedAt = Date.now()
    const baselineSig = quotaMutationSignature(baseline)
    while (Date.now() - startedAt < timeoutMs) {
      await sleep(1200)
      try {
        const current = await this.readUsageQuotaSnapshotFromHome(home, planTypeFallback, creditsFallback)
        if (quotaMutationSignature(current) !== baselineSig) return true
      } catch {
        /* polling failure should not abort warmup */
      }
    }
    return false
  }

  listAccounts(): {
    accounts: SavedAccount[]
    activeAccountId: string | null
    liveAuthPresent: boolean
  } {
    const store = loadStore()
    const live = getLiveAuthPath()
    const liveAuthPresent = fs.existsSync(live)
    let liveFp: string | null = null
    let liveStable: string | null = null
    let liveEmail: string | undefined
    try {
      if (liveAuthPresent) {
        const raw = fs.readFileSync(live, 'utf8')
        liveFp = fingerprintFromAuthContent(raw)
        liveStable = stableFingerprintFromAuthContent(raw)
        liveEmail = stringFromMetadata(extractAccountClaimsFromAuthContent(raw).email)?.toLowerCase()
      }
    } catch {
      liveFp = null
      liveStable = null
    }
    let storeMutated = false
    for (const a of store.accounts) {
      if (a.stableFingerprint && a.workspaceId !== undefined) continue
      try {
        const plain = readEncryptedBlob(blobPathForRef(a.encryptedAuthBlobRef))
        const s = stableFingerprintFromAuthContent(plain)
        const ws = extractWorkspaceIdOnlyFromAuthContent(plain)
        if (s && a.stableFingerprint !== s && !a.stableFingerprint) {
          a.stableFingerprint = s
          storeMutated = true
        }
        if (a.workspaceId === undefined) {
          a.workspaceId = ws
          storeMutated = true
        }
      } catch {
        /* */
      }
    }
    const exact = liveFp ? store.accounts.find((account) => account.fingerprint === liveFp) : undefined
    const matching = liveStable ? store.accounts.filter((account) => account.stableFingerprint === liveStable) : []
    const byEmail = liveEmail ? matching.find((account) => account.email.toLowerCase() === liveEmail) : undefined
    const byFingerprint = matching.length === 1 && (!liveEmail || !matching[0].email.includes('@')) ? matching[0] : undefined
    const activeAccountId = (exact ?? byEmail ?? byFingerprint)?.id ?? null
    if (storeMutated) saveStore(store)
    return { accounts: store.accounts, activeAccountId, liveAuthPresent }
  }

  async addViaLogin(mode: LoginMode = 'embedded', accountId?: string): Promise<SavedAccount> {
    if (this.loginSession) throw new Error('已有登录正在进行')
    if (accountId && !loadStore().accounts.some((account) => account.id === accountId)) {
      throw new Error('未找到账号')
    }
    const codex = resolveCodexExecutable()
    if (!codex) {
      throw new Error(
        '未找到 codex CLI。请安装 @openai/codex 并确保终端能执行 codex（npm 全局多为 codex.cmd），或将 codex.exe 放到项目 resources 目录。'
      )
    }

    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-switch-login-'))
    const client = new CodexRpcClient(codex, home, { proxyUrl: getProxyUrl() || null })
    const login = { client, cancelled: false }
    this.loginSession = login
    try {
      if (mode === 'embedded') this.createEmbeddedLoginWindow()
      await client.start()
      if (login.cancelled) throw new Error('已取消登录')
      const webLogin = mode === 'device' ? null : await client.loginWithChatgpt().catch((error) => {
        if (!shouldUseDeviceCodeLogin(error)) throw error
        return null
      })
      if (login.cancelled) throw new Error('已取消登录')
      const page = webLogin ?? await client.loginWithChatgptDeviceCode()
      if (login.cancelled) throw new Error('已取消登录')
      const completion = client.waitLoginCompleted(page.loginId, LOGIN_TIMEOUT_MS)
      const done = await Promise.race([
        completion,
        this.showLoginPage(mode, page).then(() => completion)
      ])
      if (!done.success) throw new Error(done.error || '登录失败')
      this.closeLoginWindow()
      const authContent = readAuthJsonFromHome(home)
      if (!extractAccessTokenFromAuthContent(authContent)) throw new Error('登录未生成有效的账号快照')
      const claims = extractAccountClaimsFromAuthContent(authContent)
      let email = stringFromMetadata(claims.email) ?? null
      let planType = stringFromMetadata(claims.planType) ?? null
      if (!email) {
        const account = parseChatgptAccount(await client.readAccount(false))
        email = account.email
        planType ??= account.planType
      }
      const stableFingerprint = stableFingerprintFromAuthContent(authContent) ?? undefined
      const store = loadStore()
      const targetId = accountId ?? store.accounts.find((account) =>
        stableFingerprint && account.stableFingerprint === stableFingerprint &&
        email && account.email.toLowerCase() === email.toLowerCase()
      )?.id
      if (login.cancelled) throw new Error('已取消登录')
      return this.saveLogin(authContent, email, planType, targetId, claims.workspaceId)
    } catch (error) {
      if (login.cancelled) throw new Error('已取消登录')
      throw error
    } finally {
      if (this.loginSession === login) this.loginSession = null
      this.closeLoginWindow()
      client.dispose()
      try {
        fs.rmSync(home, { recursive: true, force: true })
      } catch {
        /* */
      }
    }
  }

  private async showLoginPage(
    mode: LoginMode,
    page: Awaited<ReturnType<CodexRpcClient['loginWithChatgpt'] | CodexRpcClient['loginWithChatgptDeviceCode']>>
  ): Promise<void> {
    const openEmbedded = async (url: string) => {
      if (this.loginSession?.cancelled) return
      try {
        await this.createEmbeddedLoginWindow().loadURL(url)
      } catch (error) {
        if (!messageFromUnknown(error).includes('ERR_ABORTED')) throw error
      }
    }
    if ('authUrl' in page) {
      if (mode === 'external') await this.openExternalLoginWindow(page.authUrl)
      else await openEmbedded(page.authUrl)
      return
    }
    const { verificationUrl, userCode } = page
    clipboard.writeText(userCode)
    const load = mode === 'device'
      ? shell.openExternal(verificationUrl).catch(() => openEmbedded(verificationUrl))
      : openEmbedded(verificationUrl)
    void dialog.showMessageBox({
      type: 'info',
      title: mainText('设备码登录'),
      message: mainText('验证码已复制'),
      detail: `${mainText('验证码')}: ${userCode}\n${mainText('登录地址')}: ${verificationUrl}`
    }).catch(() => {})
    await load
  }

  private saveLogin(
    content: string,
    email: string | null,
    planType: string | null,
    accountId?: string,
    workspaceId?: string | null
  ): SavedAccount {
    const store = loadStore()
    let target = store.accounts.find((account) => account.id === accountId)
    const fingerprint = fingerprintFromAuthContent(content)
    const stableFingerprint = stableFingerprintFromAuthContent(content) ?? undefined
    const resolvedWorkspaceId = workspaceId ?? extractWorkspaceIdOnlyFromAuthContent(content)
    if (accountId && !target) throw new Error('未找到账号')
    if (target) {
      let previousAuth = this.readMatchingLiveAuth(target)
      if (!previousAuth && target.encryptedAuthBlobRef) {
        try {
          previousAuth = readEncryptedBlob(blobPathForRef(target.encryptedAuthBlobRef))
        } catch {
          previousAuth = null
        }
      }
      const wrongAccount = target.email.includes('@') && email?.toLowerCase() !== target.email.toLowerCase()
      const wrongFingerprint = !target.email.includes('@') &&
        target.stableFingerprint && stableFingerprint !== target.stableFingerprint
      if (wrongAccount || wrongFingerprint) {
        throw new Error(`请使用原账号重新登录：${target.email}`)
      }
      const expectedWorkspace = previousAuth ? extractWorkspaceIdOnlyFromAuthContent(previousAuth) : target.workspaceId ?? null
      const differentWorkspace =
        typeof expectedWorkspace === 'string' &&
        typeof resolvedWorkspaceId === 'string' &&
        expectedWorkspace !== resolvedWorkspaceId
      if (differentWorkspace) {
        target = store.accounts.find(
          (account) =>
            account.workspaceId === resolvedWorkspaceId &&
            (!email || !account.email.includes('@') || account.email.toLowerCase() === email.toLowerCase())
        )
      }
    }

    const oldRef = target?.encryptedAuthBlobRef
    const livePath = getLiveAuthPath()
    const previousLive = target ? this.readMatchingLiveAuth(target) : null
    const ref = `blob.${randomUUID()}.enc`
    const nextLive = previousLive ? normalizeAuthContentForRuntime(content) : null
    const account: SavedAccount = {
      id: target?.id ?? randomUUID(),
      email: email ?? target?.email ?? '(未知邮箱)',
      planType: planType ?? target?.planType ?? null,
      nickname: target?.nickname ?? '',
      fingerprint,
      stableFingerprint,
      workspaceId: resolvedWorkspaceId ?? target?.workspaceId ?? null,
      workspaceName: target?.workspaceName ?? null,
      encryptedAuthBlobRef: ref,
      lastQuotaSnapshot: target?.lastQuotaSnapshot ?? null,
      status: 'ok',
      addedAt: target?.addedAt ?? new Date().toISOString(),
      lastRefreshedAt: target?.lastRefreshedAt ?? null
    }
    if (resolvedWorkspaceId && store.ignoredWorkspaceIds?.includes(resolvedWorkspaceId)) {
      store.ignoredWorkspaceIds = store.ignoredWorkspaceIds.filter((item) => item !== resolvedWorkspaceId)
    }
    writeEncryptedBlob(blobPathForRef(ref), content)
    let liveUpdated = false
    try {
      if (previousLive && nextLive && target && this.readMatchingLiveAuth(target) === previousLive) {
        backupLiveAuthIfExists(livePath)
        atomicWriteFile(livePath, nextLive)
        liveUpdated = true
      }
      if (target) Object.assign(target, account)
      else store.accounts.push(account)
      saveStore(store)
    } catch (error) {
      if (liveUpdated && previousLive) {
        try {
          if (fs.readFileSync(livePath, 'utf8') === nextLive) atomicWriteFile(livePath, previousLive)
        } catch {
          /* 磁碟無法寫入時，原始 Live auth 仍有備份。 */
        }
      }
      try {
        fs.rmSync(blobPathForRef(ref), { force: true })
      } catch {
        /* 由原本的錯誤回報失敗。 */
      }
      throw error
    }
    this.refreshes.delete(account.id)
    if (oldRef) {
      try {
        fs.rmSync(blobPathForRef(oldRef), { force: true })
      } catch {
        /* 新快照已保存，下次讀取會使用新檔案 */
      }
    }
    return account
  }

  private async alignAuthContentToWorkspace(
    authContent: string,
    targetWorkspaceId: string | null | undefined,
    signal?: AbortSignal
  ): Promise<{ content: string; aligned: boolean; cancelled?: boolean; reason?: string }> {
    const target =
      typeof targetWorkspaceId === 'string' && targetWorkspaceId.trim().length > 0
        ? targetWorkspaceId.trim()
        : extractWorkspaceIdOnlyFromAuthContent(authContent)
    if (!target) return { content: authContent, aligned: true }
    const withTarget = replaceAccountIdInAuthContent(authContent, target)
    if (isAccessTokenWorkspaceAligned(withTarget, target)) {
      return { content: withTarget, aligned: true }
    }
    if (signal?.aborted) {
      return { content: withTarget, aligned: false, cancelled: true, reason: '已取消' }
    }
    const codex = resolveCodexExecutable()
    if (!codex) {
      return { content: withTarget, aligned: false, reason: '未找到 codex CLI' }
    }
    const sourceWorkspace = extractAccessTokenWorkspaceId(authContent)
    const seedAuth = sourceWorkspace ? replaceAccountIdInAuthContent(authContent, sourceWorkspace) : authContent
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-switch-ws-align-'))
    let client: CodexRpcClient | null = null
    const onAbort = () => {
      client?.dispose()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      writeAuthToHome(home, seedAuth)
      client = new CodexRpcClient(codex, home, { proxyUrl: getProxyUrl() || null })
      if (signal?.aborted) {
        return { content: withTarget, aligned: false, cancelled: true, reason: '已取消' }
      }
      await client.start()
      if (signal?.aborted) {
        return { content: withTarget, aligned: false, cancelled: true, reason: '已取消' }
      }
      const listed = asRecord(await client.listAccountSessions(true))
      if (signal?.aborted) {
        return { content: withTarget, aligned: false, cancelled: true, reason: '已取消' }
      }
      const sessions = Array.isArray(listed?.sessions) ? listed.sessions : []
      const activeSession = sessions.find((item) => asRecord(item)?.isActive === true) ?? sessions[0]
      const sessionId =
        stringFromMetadata(listed?.activeSessionId) ??
        stringFromMetadata(asRecord(activeSession)?.sessionId)
      if (!sessionId) {
        return { content: withTarget, aligned: false, reason: '工作区凭证同步失败，请重登' }
      }
      const switched = asRecord(await client.switchAccountSession(sessionId, target, false))
      if (signal?.aborted) {
        return { content: withTarget, aligned: false, cancelled: true, reason: '已取消' }
      }
      if (typeof switched?.auth_url === 'string' && switched.auth_url.trim().length > 0) {
        return { content: withTarget, aligned: false, reason: '该工作区需要重新登录' }
      }
      const nextContent = readAuthJsonFromHome(home)
      if (!isAccessTokenWorkspaceAligned(nextContent, target)) {
        return { content: withTarget, aligned: false, reason: '工作区凭证同步失败，请重登' }
      }
      return { content: nextContent, aligned: true }
    } catch (e) {
      if (signal?.aborted) {
        return { content: withTarget, aligned: false, cancelled: true, reason: '已取消' }
      }
      const detail = compactErrorMessage(messageFromUnknown(e))
      return { content: withTarget, aligned: false, reason: detail || '工作区凭证同步失败，请重登' }
    } finally {
      signal?.removeEventListener('abort', onAbort)
      client?.dispose()
      try {
        fs.rmSync(home, { recursive: true, force: true })
      } catch {
        void 0
      }
    }
  }

  async switchAccount(accountId: string, options?: { signal?: AbortSignal }): Promise<SwitchResult> {
    const signal = options?.signal
    if (signal?.aborted) {
      return {
        success: false,
        cancelled: true,
        activeAccountId: null,
        backupPath: null,
        warning: '已取消'
      }
    }
    const store = loadStore()
    const acc = store.accounts.find((a) => a.id === accountId)
    if (!acc) {
      return {
        success: false,
        activeAccountId: null,
        backupPath: null,
        warning: '未找到账号'
      }
    }
    let plain: string
    try {
      plain = readEncryptedBlob(blobPathForRef(acc.encryptedAuthBlobRef))
    } catch {
      return {
        success: false,
        activeAccountId: null,
        backupPath: null,
        warning: '本地快照损坏，无法解密'
      }
    }
    const live = getLiveAuthPath()
    let backupPath: string | null = null
    try {
      const { accounts, activeAccountId } = this.listAccounts()
      const current = accounts.find((account) => account.id === activeAccountId)
      if (current) {
        const currentAuth = this.readMatchingLiveAuth(current)
        if (currentAuth) {
          if (current.id === accountId) plain = currentAuth
          if (fingerprintFromAuthContent(currentAuth) !== current.fingerprint) {
            this.persistRefreshedAuth(current, currentAuth, currentAuth, true)
          }
        }
      }
      const originalPlain = plain
      const targetWorkspaceId = acc.workspaceId ?? extractWorkspaceIdOnlyFromAuthContent(plain)
      if (targetWorkspaceId && !isAccessTokenWorkspaceAligned(plain, targetWorkspaceId)) {
        const aligned = await this.alignAuthContentToWorkspace(plain, targetWorkspaceId, signal)
        if (aligned.cancelled || signal?.aborted) {
          return {
            success: false,
            cancelled: true,
            activeAccountId: null,
            backupPath,
            warning: '已取消'
          }
        }
        if (!aligned.aligned) {
          return {
            success: false,
            activeAccountId: null,
            backupPath,
            warning: aligned.reason ?? '工作区凭证同步失败，请重登'
          }
        }
        plain = aligned.content
        this.persistRefreshedAuth(acc, originalPlain, plain, false)
      }
      if (signal?.aborted) {
        return {
          success: false,
          cancelled: true,
          activeAccountId: null,
          backupPath,
          warning: '已取消'
        }
      }
      backupPath = backupLiveAuthIfExists(live)
      atomicWriteAuthJson(live, normalizeAuthContentForRuntime(plain))
    } catch (e) {
      return {
        success: false,
        activeAccountId: null,
        backupPath,
        warning: e instanceof Error ? e.message : String(e)
      }
    }
    const { activeAccountId } = this.listAccounts()
    return {
      success: true,
      activeAccountId,
      backupPath,
      warning: '已切换'
    }
  }

  refreshOne(accountId: string): Promise<SavedAccount> {
    const pending = this.refreshes.get(accountId)
    if (pending) return pending
    const refresh = this.refreshSavedAccount(accountId).finally(() => {
      if (this.refreshes.get(accountId) === refresh) this.refreshes.delete(accountId)
    })
    this.refreshes.set(accountId, refresh)
    return refresh
  }

  private async refreshSavedAccount(accountId: string): Promise<SavedAccount> {
    const store = loadStore()
    const acc = store.accounts.find((a) => a.id === accountId)
    if (!acc) throw new Error('未找到账号')
    const update = (patch: RefreshAccountPatch) => this.patchStoredAccount(accountId, patch, acc.encryptedAuthBlobRef)

    const live = this.readMatchingLiveAuth(acc)
    let snapshot: string | null = null
    try {
      snapshot = readEncryptedBlob(blobPathForRef(acc.encryptedAuthBlobRef))
    } catch {
      /* 目前使用中的帳號仍可從 Live auth 還原。 */
    }
    const initialContent = live ?? snapshot
    const checkedAt = new Date().toISOString()
    if (!initialContent || !tryParseJsonObject(initialContent)) {
      return update({ status: 'snapshot_corrupt', lastRefreshedAt: checkedAt })
    }
    let plain = initialContent
    const saveAuth = (content: string) => {
      this.persistRefreshedAuth(acc, plain, content, live !== null)
      plain = content
    }
    if (live && live !== snapshot) {
      saveAuth(live)
    }

    try {
      const fast = await this.refreshOneViaUsageEndpoint(acc, plain, saveAuth)
      if (fast) return fast
    } catch (e) {
      if (isUnauthorizedRefreshError(e)) {
        const newerLive = live && this.readMatchingLiveAuth(acc)
        if (!newerLive || newerLive === plain) {
          return update({ status: 'unauthorized', lastRefreshedAt: checkedAt })
        }
        plain = newerLive
        saveAuth(newerLive)
      }
    }

    const codex = resolveCodexExecutable()
    if (!codex) {
      return update({ status: 'app_server_failed', lastRefreshedAt: checkedAt })
    }

    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-switch-quota-'))
    let client: CodexRpcClient | null = null
    const patch: RefreshAccountPatch = { lastRefreshedAt: checkedAt }
    try {
      const initialAuth = normalizeAuthContentForRuntime(plain)
      atomicWriteAuthJson(path.join(home, 'auth.json'), initialAuth)
      client = new CodexRpcClient(codex, home, { proxyUrl: getProxyUrl() || null })
      await client.start()
      const readRes = await client.readAccount(false)
      if (asRecord(readRes)?.account === null && !extractAccessTokenFromAuthContent(plain)) {
        return update({ ...patch, status: 'unauthorized' })
      }
      const { email, planType } = parseChatgptAccount(readRes)
      if (email) patch.email = email
      if (planType) patch.planType = planType
      let rateRaw: unknown
      try {
        rateRaw = await client.readRateLimits()
      } finally {
        const tempAuth = path.join(home, 'auth.json')
        if (fs.existsSync(tempAuth)) {
          const current = fs.readFileSync(tempAuth, 'utf8')
          if (current !== initialAuth && extractAccessTokenFromAuthContent(current)) saveAuth(current)
        }
      }
      const snap = mapRateLimitsToSnapshot(
        rateRaw as Parameters<typeof mapRateLimitsToSnapshot>[0],
        planType ?? acc.planType,
        extractCreditsFromAccountRead(readRes)
      )

      if (!snap) {
        patch.status = 'no_quota'
      } else {
        patch.lastQuotaSnapshot = snap
        if (snap.planType) patch.planType = snap.planType
        patch.status = 'ok'
      }
    } catch (error) {
      patch.status = statusFromRefreshError(error)
    } finally {
      client?.dispose()
      try {
        fs.rmSync(home, { recursive: true, force: true })
      } catch {
        /* */
      }
    }
    return update(patch)
  }

  async refreshAll(): Promise<SavedAccount[]> {
    return this.refreshMany(loadStore().accounts.map((account) => account.id))
  }

  async refreshAutomatically(): Promise<boolean> {
    if (this.loginSession || this.isWarmupInProgress()) return false
    const { accounts, activeAccountId } = this.listAccounts()
    const ids = accounts
      .filter(
        (account) =>
          !this.refreshes.has(account.id) &&
          (account.id === activeAccountId || (account.status !== 'snapshot_corrupt' && account.status !== 'unauthorized'))
      )
      .map((account) => account.id)
    if (ids.length === 0) return false
    await this.refreshMany(ids)
    return true
  }

  async refreshMany(accountIds: string[]): Promise<SavedAccount[]> {
    const ids = uniqueAccountIds(accountIds)
    const results = await mapWithConcurrency(ids, REFRESH_CONCURRENCY, async (accountId) => {
      try {
        return await this.refreshOne(accountId)
      } catch {
        return null
      }
    })
    return results.filter((account): account is SavedAccount => account !== null)
  }

  warmupOne(accountId: string): Promise<WarmupOneResult> {
    const pending = this.warmups.get(accountId)
    if (pending) return pending
    this.activeWarmups++
    const run = this.warmupSavedAccount(accountId).finally(() => {
      this.activeWarmups--
      if (this.warmups.get(accountId) === run) this.warmups.delete(accountId)
    })
    this.warmups.set(accountId, run)
    return run
  }

  private async warmupSavedAccount(accountId: string): Promise<WarmupOneResult> {
    const store = loadStore()
    const acc = store.accounts.find((a) => a.id === accountId)
    if (!acc) throw new Error('未找到账号')

    const codex = resolveCodexExecutable()
    if (!codex) {
      const account = this.patchStoredAccount(accountId, {
        status: 'app_server_failed',
        lastRefreshedAt: new Date().toISOString()
      })
      return {
        account,
        mode: 'failed',
        message: '未找到 app-server，无法预热'
      }
    }

    let plain: string
    try {
      plain = readEncryptedBlob(blobPathForRef(acc.encryptedAuthBlobRef))
    } catch {
      const account = this.patchStoredAccount(accountId, { status: 'snapshot_corrupt' })
      return {
        account,
        mode: 'failed',
        message: '账号快照损坏，无法预热'
      }
    }

    let capturedSnapshot: QuotaSnapshot | null = null
    let authoritativeSnapshot: QuotaSnapshot | null = null
    let warmupEmail: string | null = null
    let warmupPlanType: string | null = acc.planType
    let messageSent = false
    let lastSendError: string | null = null
    let proxyFailure: string | null = null
    const baselineSig = quotaMutationSignature(acc.lastQuotaSnapshot)
    const proxyUrl = getProxyUrl()
    const proxyLabel = proxyUrl ? proxyPortLabel(proxyUrl) : '直连'
    try {
      let capture = await this.captureWarmupSnapshotUsingTempHome(codex, plain, acc.planType, proxyUrl || null)
      warmupEmail = capture.email ?? warmupEmail
      warmupPlanType = capture.planType ?? warmupPlanType
      capturedSnapshot = capture.sessionSnapshot ?? capturedSnapshot
      authoritativeSnapshot = capture.authoritativeSnapshot ?? authoritativeSnapshot
      messageSent = capture.messageSent || messageSent
      lastSendError = capture.sendError ?? lastSendError

      if (!capture.sessionSnapshot && /token data is not available/i.test(capture.sendError ?? '')) {
        capture = await this.captureWarmupSnapshotUsingLiveHome(codex, plain, warmupPlanType, proxyUrl || null)
        warmupEmail = capture.email ?? warmupEmail
        warmupPlanType = capture.planType ?? warmupPlanType
        capturedSnapshot = capture.sessionSnapshot ?? capturedSnapshot
        authoritativeSnapshot = capture.authoritativeSnapshot ?? authoritativeSnapshot
        messageSent = capture.messageSent || messageSent
        lastSendError = capture.sendError ?? lastSendError
      }

      if (!authoritativeSnapshot && !capturedSnapshot) {
        if (capture.sendError) proxyFailure = `${proxyLabel}: ${compactErrorMessage(capture.sendError)}`
        else if (capture.messageSent) proxyFailure = `${proxyLabel}: 已发送 hi，但未抓到预热快照`
        else proxyFailure = `${proxyLabel}: 未抓到预热快照`
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      lastSendError = message
      proxyFailure = `${proxyLabel}: ${compactErrorMessage(message)}`
    }

    if (authoritativeSnapshot) {
      const account = this.patchStoredAccount(accountId, {
        email: warmupEmail ?? acc.email,
        planType: authoritativeSnapshot.planType ?? warmupPlanType,
        lastQuotaSnapshot: authoritativeSnapshot,
        status: 'ok',
        lastRefreshedAt: new Date().toISOString()
      })
      return {
        account,
        mode: 'warmed',
        message: '已发送 hi，并同步到最新额度'
      }
    }

    if (capturedSnapshot) {
      const targetSig = quotaMutationSignature(capturedSnapshot)
      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt > 0) await sleep(1500)
        const refreshed = await this.refreshOne(accountId)
        if (refreshed.status === 'ok' && refreshed.lastQuotaSnapshot) {
          const refreshedSig = quotaMutationSignature(refreshed.lastQuotaSnapshot)
          if (refreshedSig === targetSig || refreshedSig !== baselineSig) {
            return {
              account: refreshed,
              mode: 'warmed',
              message: '已发送 hi，并刷新最新额度'
            }
          }
        }
      }

      const account = this.patchStoredAccount(accountId, {
        email: warmupEmail ?? acc.email,
        planType: capturedSnapshot.planType ?? warmupPlanType,
        lastQuotaSnapshot: capturedSnapshot,
        status: 'ok',
        lastRefreshedAt: new Date().toISOString()
      })
      return {
        account,
        mode: 'warmed',
        message: '已发送 hi，但实时刷新失败，已回退到即时快照'
      }
    }

    if (messageSent) {
      const detail = proxyFailure
      return {
        account: acc,
        mode: 'failed',
        message: detail ? `预热失败（${proxyLabel}）：${detail}` : '预热失败：已发送 hi，但未抓到预热快照'
      }
    }

    const detail = proxyFailure ?? (lastSendError ? compactErrorMessage(lastSendError) : null)
    return {
      account: acc,
      mode: 'failed',
      message: detail ? `预热失败（${proxyLabel}）：${detail}` : '预热失败，未抓到即时预热快照'
    }
  }

  warmupNeverRefreshed(): Promise<WarmupBatchResult> {
    if (this.batchWarmupInFlight) return this.batchWarmupInFlight
    const run = this.runBatchWarmup().finally(() => {
      if (this.batchWarmupInFlight === run) this.batchWarmupInFlight = null
    })
    this.batchWarmupInFlight = run
    return run
  }

  private async runBatchWarmup(): Promise<WarmupBatchResult> {
    const { accounts } = this.listAccounts()
    const targets = accounts.filter((a) => shouldWarmupInBatch(a.lastQuotaSnapshot))

    const codex = resolveCodexExecutable()
    if (!codex) {
      return { attempted: targets.length, warmed: 0, failed: targets.length, lastMessage: '未找到 app-server，无法预热' }
    }

    let warmed = 0
    let failed = 0
    let lastMessage: string | null = null
    for (const a of targets) {
      try {
        const result = await this.warmupOne(a.id)
        if (result.mode === 'warmed') warmed++
        else {
          failed++
          lastMessage = result.message
        }
      } catch {
        failed++
        lastMessage = '预热失败'
      }
    }
    return { attempted: targets.length, warmed, failed, lastMessage }
  }

  async debugWarmup(accountId: string): Promise<Record<string, unknown>> {
    const store = loadStore()
    const acc = store.accounts.find((a) => a.id === accountId)
    if (!acc) throw new Error('未找到账号')

    const codex = resolveCodexExecutable()
    if (!codex) throw new Error('未找到 codex CLI')

    let plain: string
    try {
      plain = readEncryptedBlob(blobPathForRef(acc.encryptedAuthBlobRef))
    } catch {
      throw new Error('本地快照损坏，无法解密')
    }

    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-switch-debug-warmup-'))
    let client: CodexRpcClient | null = null
    try {
      writeAuthToHome(home, plain)
      client = new CodexRpcClient(codex, home, { proxyUrl: getProxyUrl() || null })
      await client.start()

      const readRes = await client.readAccount(true)
      const { email, planType } = parseChatgptAccount(readRes)
      const effectivePlanType = planType ?? acc.planType
      const creditsFromAccount = extractCreditsFromAccountRead(readRes)
      const authSummaryAfterRead = summarizeAuthContent(readAuthJsonFromHome(home))

      const beforeRateRaw = await client.readRateLimits().catch(() => null)
      const beforeRate = beforeRateRaw
        ? mapRateLimitsToSnapshot(
            beforeRateRaw as Parameters<typeof mapRateLimitsToSnapshot>[0],
            effectivePlanType,
            creditsFromAccount
          )
        : null

      const beforeUsageRaw = await this.readUsageSnapshotFromHome(home).catch(() => null)
      const beforeUsage = beforeUsageRaw
        ? mapUsagePayloadToSnapshot(beforeUsageRaw, effectivePlanType, creditsFromAccount)
        : null

      let sendError: string | null = null
      let sendServerRequest: ReturnType<CodexRpcClient['getLastServerRequest']> = null
      let sessionRaw: unknown = null
      let sessionSnapshot: QuotaSnapshot | null = null
      let liveHomeFallback: Record<string, unknown> | null = null
      try {
        const sendRes = await client.sendChatMessage('hi')
        sessionRaw = sendRes.sessionRateLimits
        sessionSnapshot = mapTokenCountRateLimitsToSnapshot(
          sendRes.sessionRateLimits,
          effectivePlanType,
          creditsFromAccount
        )
      } catch (e) {
        sendError = e instanceof Error ? e.message : String(e)
        sendServerRequest = client.getLastServerRequest()
        if (/token data is not available/i.test(sendError)) {
          const liveCapture = await this.captureWarmupSnapshotUsingLiveHome(codex, plain, effectivePlanType)
          liveHomeFallback = {
            email: liveCapture.email,
            planType: liveCapture.planType,
            sendError: liveCapture.sendError,
            sessionRaw: liveCapture.sessionRaw,
            session: summarizeSnapshot(liveCapture.sessionSnapshot)
          }
        }
      }

      await sleep(1500)

      const afterRateRaw = await client.readRateLimits().catch(() => null)
      const afterRate = afterRateRaw
        ? mapRateLimitsToSnapshot(
            afterRateRaw as Parameters<typeof mapRateLimitsToSnapshot>[0],
            effectivePlanType,
            creditsFromAccount
          )
        : null

      const afterUsageRaw = await this.readUsageSnapshotFromHome(home).catch(() => null)
      const afterUsage = afterUsageRaw
        ? mapUsagePayloadToSnapshot(afterUsageRaw, effectivePlanType, creditsFromAccount)
        : null

      return {
        accountId: acc.id,
        email: email ?? acc.email,
        planType: effectivePlanType,
        authSummaryAfterRead,
        saved: summarizeSnapshot(acc.lastQuotaSnapshot),
        beforeRate: summarizeSnapshot(beforeRate),
        beforeUsage: summarizeSnapshot(beforeUsage),
        sendError,
        sendServerRequest,
        liveHomeFallback,
        sessionRaw,
        session: summarizeSnapshot(sessionSnapshot),
        afterRate: summarizeSnapshot(afterRate),
        afterUsage: summarizeSnapshot(afterUsage)
      }
    } finally {
      client?.dispose()
      try {
        fs.rmSync(home, { recursive: true, force: true })
      } catch {
        /* */
      }
    }
  }

  async refreshLive(): Promise<LiveSessionInfo> {
    const base = (status: LiveSessionStatus, extra?: Partial<LiveSessionInfo>): LiveSessionInfo => ({
      email: null,
      planType: null,
      lastQuotaSnapshot: null,
      lastRefreshedAt: new Date().toISOString(),
      status,
      ...extra
    })

    if (!fs.existsSync(getLiveAuthPath())) {
      return base('no_live_file')
    }

    const codex = resolveCodexExecutable()
    if (!codex) {
      return base('app_server_failed', { stderrHint: '未找到 codex CLI' })
    }

    const home = getCodexDir()
    let client: CodexRpcClient | null = null
    try {
      fs.mkdirSync(home, { recursive: true })
      client = new CodexRpcClient(codex, home, { proxyUrl: getProxyUrl() || null })
      await client.start()
      let readRes: unknown
      try {
        readRes = await client.readAccount(true)
      } catch (e) {
        const msg = messageFromUnknown(e)
        const st: LiveSessionStatus = statusFromRefreshError(e)
        return base(st, { stderrHint: client.getLastStderrHint() || msg })
      }
      const { email, planType } = parseChatgptAccount(readRes)
      const creditsFromAccount = extractCreditsFromAccountRead(readRes)
      let snap: QuotaSnapshot | null = null
      try {
        const usageRaw = await this.readUsageSnapshotFromHome(home)
        snap = mapUsagePayloadToSnapshot(usageRaw, planType, creditsFromAccount)
        if (snap) {
          const resetCredits = await this.readResetCreditsFromHome(home)
          if (resetCredits) snap.resetCredits = resetCredits
        }
      } catch {
        // usage 接口失败时回退
      }

      if (!snap) {
        let rateRaw: unknown
        try {
          rateRaw = await this.readRateLimitsWithRepair(client)
        } catch {
          return {
            email: email ?? null,
            planType,
            lastQuotaSnapshot: null,
            lastRefreshedAt: new Date().toISOString(),
            status: 'no_quota',
            stderrHint: client.getLastStderrHint() || undefined
          }
        }
        snap = mapRateLimitsToSnapshot(
          rateRaw as Parameters<typeof mapRateLimitsToSnapshot>[0],
          planType,
          creditsFromAccount
        )
      }

      return {
        email: email ?? null,
        planType,
        lastQuotaSnapshot: snap,
        lastRefreshedAt: new Date().toISOString(),
        status: snap ? 'ok' : 'no_quota',
        stderrHint: client.getLastStderrHint() || undefined
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      const tail = [client?.getLastStderrHint(), msg].filter(Boolean).join('\n')
      return base('app_server_failed', { stderrHint: tail || undefined })
    } finally {
      client?.dispose()
    }
  }

  async importLive(): Promise<string> {
    const live = getLiveAuthPath()
    if (!fs.existsSync(live)) {
      throw new Error('未发现 Live auth.json，请先在 Codex / 扩展中完成登录')
    }
    const content = fs.readFileSync(live, 'utf8')
    const result = await this.importAuthPlainContent(content, '（已导入 Live，刷新后显示邮箱）')
    // 匯入後立即刷新，否則畫面會停在「待刷新 / UNKNOWN」且沒有額度
    try {
      await this.refreshOne(result.accountId)
    } catch {
      /* 刷新失敗時仍保留已匯入的帳號，讓使用者可手動重試 */
    }
    return result.accountId
  }

  async importAuthJsonFromPath(filePath: string): Promise<ImportAuthJsonSummary> {
    let content: string
    try {
      content = fs.readFileSync(filePath, 'utf8')
    } catch (e) {
      throw new Error(`无法读取文件：${describeFsError(e)}`)
    }
    const entries = parseAuthJsonImportEntries(filePath, content)
    const summary = emptyImportAuthJsonSummary(1)
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index]
      try {
        const result = await this.importAuthPlainContent(entry.content, entry.placeholderEmail, entry.metadata)
        countImportPlainOutcome(summary, result.outcome)
        addImportedAccountId(summary, result.accountId)
      } catch (e) {
        summary.accounts += 1
        summary.failed += 1
        summary.errors.push({
          filePath: entries.length > 1 ? `${filePath}#${index + 1}` : filePath,
          message: messageFromUnknown(e)
        })
      }
    }
    return summary
  }

  async importAuthJsonFromPaths(filePaths: string[]): Promise<ImportAuthJsonSummary> {
    if (filePaths.length === 0) throw new Error('没有选择任何文件')
    const summary = emptyImportAuthJsonSummary()
    for (const filePath of filePaths) {
      try {
        mergeImportAuthJsonSummary(summary, await this.importAuthJsonFromPath(filePath))
      } catch (e) {
        summary.files += 1
        summary.failed += 1
        summary.errors.push({ filePath, message: messageFromUnknown(e) })
      }
    }
    if (summary.accounts === 0 && summary.failed > 0) {
      const detail = summary.errors
        .slice(0, 3)
        .map((item) => `${path.basename(item.filePath)}：${item.message}`)
        .join('；')
      throw new Error(`导入失败，没有账号写入${detail ? `（${detail}）` : ''}`)
    }
    return summary
  }

  exportAuthJsonToDirectory(directoryPath: string): ExportAuthJsonSummary {
    const store = loadStore()
    if (store.accounts.length === 0) throw new Error('没有可导出的账号，请先添加账号')

    const exports = store.accounts.map((account, index) => {
      let plain: string
      try {
        plain = readEncryptedBlob(blobPathForRef(account.encryptedAuthBlobRef))
      } catch {
        throw new Error(
          `账号 ${exportAccountLabel(account)} 的本地快照损坏或已被删除，无法导出，请先删除该账号再试`
        )
      }
      const authJson = parseJsonObjectOrThrow(plain, `账号 ${exportAccountLabel(account)} 的 auth.json`)
      return {
        baseName: exportFileBaseName(account, index),
        authJson
      }
    })

    try {
      fs.mkdirSync(directoryPath, { recursive: true })
    } catch (e) {
      throw new Error(`无法创建导出目录：${describeFsError(e)}`)
    }
    const usedPaths = new Set<string>()
    const filePaths: string[] = []
    const failures: string[] = []
    for (const item of exports) {
      const target = uniqueExportFilePath(directoryPath, item.baseName, usedPaths)
      try {
        fs.writeFileSync(target, JSON.stringify(item.authJson, null, 2), 'utf8')
        filePaths.push(target)
      } catch (e) {
        failures.push(`${path.basename(target)}：${describeFsError(e)}`)
      }
    }
    if (failures.length > 0) {
      const detail = failures.slice(0, 3).join('；')
      throw new Error(
        filePaths.length > 0
          ? `导出部分成功：已写入 ${filePaths.length} 个，${failures.length} 个失败（${detail}）`
          : `导出失败，没有写入任何文件（${detail}）`
      )
    }
    return { directoryPath, accountCount: filePaths.length, filePaths }
  }

  private async importAuthPlainContent(
    content: string,
    placeholderEmail: string,
    metadata?: ImportAuthMetadata
  ): Promise<{ accountId: string; outcome: ImportPlainOutcome }> {
    const fingerprint = fingerprintFromAuthContent(content)
    const stable = stableFingerprintFromAuthContent(content)
    const claims = extractAccountClaimsFromAuthContent(content)
    const store = loadStore()
    const existing = store.accounts.find(
      (a) => a.fingerprint === fingerprint || (!!stable && a.stableFingerprint === stable)
    )
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        existing.fingerprint = fingerprint
        if (stable) existing.stableFingerprint = stable
        if (claims.workspaceId) existing.workspaceId = claims.workspaceId
        writeEncryptedBlob(blobPathForRef(existing.encryptedAuthBlobRef), content)
        saveStore(store)
        return { accountId: existing.id, outcome: 'updated' }
      }
      return { accountId: existing.id, outcome: 'skipped' }
    }
    const id = randomUUID()
    const ref = `blob.${id}.enc`
    writeEncryptedBlob(blobPathForRef(ref), content)
    const acc: SavedAccount = {
      id,
      email: metadata?.email ?? claims.email ?? placeholderEmail,
      planType: metadata?.planType ?? claims.planType ?? null,
      nickname: metadata?.nickname ?? '',
      fingerprint,
      stableFingerprint: stable ?? undefined,
      workspaceId: claims.workspaceId,
      encryptedAuthBlobRef: ref,
      lastQuotaSnapshot: metadata?.lastQuotaSnapshot ?? null,
      status: metadata?.status ?? 'idle',
      addedAt: metadata?.addedAt ?? new Date().toISOString(),
      lastRefreshedAt: metadata?.lastRefreshedAt ?? null
    }
    store.accounts.push(acc)
    saveStore(store)
    return { accountId: id, outcome: 'imported' }
  }

  updateNickname(accountId: string, nickname: string): SavedAccount | null {
    const store = loadStore()
    const acc = store.accounts.find((a) => a.id === accountId)
    if (!acc) return null
    acc.nickname = nickname
    saveStore(store)
    return acc
  }

  searchFilter(accounts: SavedAccount[], q: string): SavedAccount[] {
    const t = q.trim().toLowerCase()
    if (!t) return accounts
    return accounts.filter(
      (a) =>
        a.email.toLowerCase().includes(t) ||
        (a.nickname && a.nickname.toLowerCase().includes(t)) ||
        (a.planType && a.planType.toLowerCase().includes(t))
    )
  }

  reorderAccounts(accountIds: string[]): void {
    const store = loadStore()
    const byId = new Map(store.accounts.map((a) => [a.id, a]))
    const newAccounts: SavedAccount[] = []
    for (const id of accountIds) {
      const a = byId.get(id)
      if (a) newAccounts.push(a)
    }
    for (const a of store.accounts) {
      if (!byId.has(a.id) || !accountIds.includes(a.id)) newAccounts.push(a)
    }
    store.accounts = newAccounts
    saveStore(store)
  }

  deleteAccount(accountId: string): boolean {
    const store = loadStore()
    const idx = store.accounts.findIndex((a) => a.id === accountId)
    if (idx < 0) return false

    const acc = store.accounts[idx]
    const hasSiblingSameEmail = store.accounts.some(
      (item, index) => index !== idx && item.email.toLowerCase() === acc.email.toLowerCase()
    )
    if (acc.workspaceId && hasSiblingSameEmail) {
      const ignored = new Set(store.ignoredWorkspaceIds ?? [])
      ignored.add(acc.workspaceId)
      store.ignoredWorkspaceIds = Array.from(ignored)
    }
    try {
      const blobPath = blobPathForRef(acc.encryptedAuthBlobRef)
      if (fs.existsSync(blobPath)) {
        fs.unlinkSync(blobPath)
      }
    } catch {
      // blob 文件不存在也继续删除账号
    }

    store.accounts.splice(idx, 1)
    saveStore(store)
    this.lastWorkspaceDiscoveryAt.clear()
    return true
  }
}

function extractCreditsFromAccountRead(readRes: unknown): QuotaCredits | null {
  const r = readRes as { account?: { credits?: QuotaCredits } | null }
  const c = r.account?.credits
  return c ?? null
}
