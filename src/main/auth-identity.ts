function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function trimNonEmpty(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function findStringByKeysDeep(value: unknown, keys: Set<string>): string | null {
  const stack: unknown[] = [value]
  while (stack.length > 0) {
    const cur = stack.pop()
    if (!cur || typeof cur !== 'object') continue
    if (Array.isArray(cur)) {
      for (const item of cur) stack.push(item)
      continue
    }
    const rec = cur as Record<string, unknown>
    for (const key of Object.keys(rec)) {
      const v = rec[key]
      if (keys.has(key.toLowerCase()) && typeof v === 'string' && v.trim().length > 0) {
        return v.trim()
      }
      if (v && typeof v === 'object') stack.push(v)
    }
  }
  return null
}

export function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const payload = token.split('.')[1]
  if (!payload) return null
  try {
    const normalized = payload.replace(/-/g, '+').replace(/_/g, '/')
    const padded = `${normalized}${'='.repeat((4 - (normalized.length % 4)) % 4)}`
    return asRecord(JSON.parse(Buffer.from(padded, 'base64').toString('utf8')))
  } catch {
    return null
  }
}

export function extractStringTokenFromAuthContent(content: string, keys: string[]): string | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch {
    return null
  }
  const keySet = new Set(keys.map((key) => key.toLowerCase()))
  const root = asRecord(parsed)
  const tokens = asRecord(root?.tokens)
  if (tokens) {
    for (const key of Object.keys(tokens)) {
      const value = tokens[key]
      if (keySet.has(key.toLowerCase()) && typeof value === 'string' && value.trim().length > 0) {
        return value.trim()
      }
    }
  }
  return findStringByKeysDeep(parsed, keySet)
}

export function extractAccessTokenFromAuthContent(content: string): string | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(content)
  } catch {
    return null
  }
  const root = asRecord(parsed)
  const tokens = asRecord(root?.tokens)
  const direct = trimNonEmpty(tokens?.access_token)
  if (direct) return direct
  return findStringByKeysDeep(parsed, new Set(['access_token', 'accesstoken']))
}

export function normalizeScopedIdentityValue(value: unknown, marker: string): string | null {
  const raw = trimNonEmpty(value)
  if (!raw) return null
  const scoped = raw.includes('::') ? raw.slice(raw.lastIndexOf('::') + 2) : raw
  for (const segment of scoped.split('|')) {
    const trimmed = segment.trim()
    if (trimmed.startsWith(marker)) {
      const found = trimNonEmpty(trimmed.slice(marker.length))
      if (found) return found
    }
  }
  if (raw.includes('::') || raw.includes('|') || raw.includes('=') || raw.startsWith('import-sub-')) {
    return null
  }
  return raw
}

export function normalizeAccountOrWorkspaceId(value: unknown): string | null {
  return normalizeScopedIdentityValue(value, 'cgpt=') ?? normalizeScopedIdentityValue(value, 'ws=')
}

function readTokenAccountIdFromAuthContent(content: string): string | null {
  try {
    const root = asRecord(JSON.parse(content))
    const tokens = asRecord(root?.tokens)
    return (
      normalizeAccountOrWorkspaceId(tokens?.account_id) ??
      normalizeAccountOrWorkspaceId(root?.account_id) ??
      normalizeAccountOrWorkspaceId(root?.workspace_id)
    )
  } catch {
    return null
  }
}

function extractChatgptAccountIdFromClaims(claims: Record<string, unknown> | null): string | null {
  if (!claims) return null
  const auth = asRecord(claims['https://api.openai.com/auth'])
  return (
    normalizeAccountOrWorkspaceId(auth?.chatgpt_account_id) ??
    normalizeAccountOrWorkspaceId(claims.chatgpt_account_id)
  )
}

function extractWorkspaceIdFromClaims(claims: Record<string, unknown> | null): string | null {
  if (!claims) return null
  const auth = asRecord(claims['https://api.openai.com/auth'])
  return (
    normalizeAccountOrWorkspaceId(auth?.workspace_id) ??
    normalizeAccountOrWorkspaceId(claims.workspace_id)
  )
}

function extractOrganizationIdFromClaims(claims: Record<string, unknown> | null): string | null {
  if (!claims) return null
  const auth = asRecord(claims['https://api.openai.com/auth'])
  const orgs = auth?.organizations
  if (Array.isArray(orgs)) {
    const defaultOrg = orgs.find((item) => asRecord(item)?.is_default === true)
    const defaultOrgId = normalizeScopedIdentityValue(asRecord(defaultOrg)?.id, 'ws=')
    if (defaultOrgId) return defaultOrgId
    const firstOrgId = normalizeScopedIdentityValue(asRecord(orgs[0])?.id, 'ws=')
    if (firstOrgId) return firstOrgId
  }
  return (
    normalizeScopedIdentityValue(auth?.organization_id, 'ws=') ??
    normalizeScopedIdentityValue(auth?.org_id, 'ws=') ??
    normalizeScopedIdentityValue(claims.organization_id, 'ws=') ??
    normalizeScopedIdentityValue(claims.org_id, 'ws=')
  )
}

export function extractAccessTokenWorkspaceId(content: string, accessToken?: string | null): string | null {
  const resolvedAccessToken = accessToken ?? extractAccessTokenFromAuthContent(content)
  const accessClaims = resolvedAccessToken ? decodeJwtPayload(resolvedAccessToken) : null
  return (
    extractChatgptAccountIdFromClaims(accessClaims) ??
    extractWorkspaceIdFromClaims(accessClaims)
  )
}

export function isAccessTokenWorkspaceAligned(
  content: string,
  targetWorkspaceId?: string | null
): boolean {
  const expected = normalizeAccountOrWorkspaceId(targetWorkspaceId) ?? readTokenAccountIdFromAuthContent(content)
  if (!expected) return true
  const tokenWorkspace = extractAccessTokenWorkspaceId(content)
  if (!tokenWorkspace) return true
  return tokenWorkspace === expected
}

export function extractWorkspaceIdOnlyFromAuthContent(content: string, accessToken?: string | null): string | null {
  const tokenAccountId = readTokenAccountIdFromAuthContent(content)
  if (tokenAccountId) return tokenAccountId
  const idToken = extractStringTokenFromAuthContent(content, ['id_token', 'idtoken'])
  const resolvedAccessToken = accessToken ?? extractAccessTokenFromAuthContent(content)
  const idClaims = idToken ? decodeJwtPayload(idToken) : null
  const accessClaims = resolvedAccessToken ? decodeJwtPayload(resolvedAccessToken) : null
  return (
    extractChatgptAccountIdFromClaims(idClaims) ??
    extractChatgptAccountIdFromClaims(accessClaims) ??
    extractWorkspaceIdFromClaims(idClaims) ??
    extractWorkspaceIdFromClaims(accessClaims)
  )
}

export function extractWorkspaceHeaderFromAuthContent(content: string, accessToken?: string | null): string | null {
  const workspaceId = extractWorkspaceIdOnlyFromAuthContent(content, accessToken)
  if (workspaceId) return workspaceId
  const idToken = extractStringTokenFromAuthContent(content, ['id_token', 'idtoken'])
  const resolvedAccessToken = accessToken ?? extractAccessTokenFromAuthContent(content)
  const idClaims = idToken ? decodeJwtPayload(idToken) : null
  const accessClaims = resolvedAccessToken ? decodeJwtPayload(resolvedAccessToken) : null
  return (
    extractOrganizationIdFromClaims(idClaims) ??
    extractOrganizationIdFromClaims(accessClaims)
  )
}

export function extractAccountClaimsFromAuthContent(content: string): {
  email: string | null
  planType: string | null
  workspaceId: string | null
} {
  const idToken = extractStringTokenFromAuthContent(content, ['id_token', 'idtoken'])
  const accessToken = extractAccessTokenFromAuthContent(content)
  const idClaims = idToken ? decodeJwtPayload(idToken) : null
  const accessClaims = accessToken ? decodeJwtPayload(accessToken) : null
  const idAuth = asRecord(idClaims?.['https://api.openai.com/auth'])
  const accessAuth = asRecord(accessClaims?.['https://api.openai.com/auth'])
  const idProfile = asRecord(idClaims?.['https://api.openai.com/profile'])
  const accessProfile = asRecord(accessClaims?.['https://api.openai.com/profile'])
  return {
    email:
      trimNonEmpty(idClaims?.email) ??
      trimNonEmpty(idProfile?.email) ??
      trimNonEmpty(accessProfile?.email) ??
      trimNonEmpty(accessClaims?.email),
    planType:
      trimNonEmpty(idAuth?.chatgpt_plan_type) ??
      trimNonEmpty(accessAuth?.chatgpt_plan_type) ??
      trimNonEmpty(idClaims?.chatgpt_plan_type) ??
      trimNonEmpty(accessClaims?.chatgpt_plan_type),
    workspaceId: extractWorkspaceIdOnlyFromAuthContent(content, accessToken)
  }
}

export interface DiscoveredWorkspace {
  accountId: string
  planType: string | null
  structure: string | null
  name: string | null
}

export function extractWorkspacesFromAccountsCheck(raw: unknown): DiscoveredWorkspace[] {
  const root = asRecord(raw)
  const accounts = asRecord(root?.accounts)
  if (!accounts) return []

  const byId = new Map<string, DiscoveredWorkspace>()
  for (const [key, value] of Object.entries(accounts)) {
    const entry = asRecord(value)
    if (!entry) continue
    const account = asRecord(entry.account)
    if (account?.is_deactivated === true || entry.is_deactivated === true) continue
    const accountId =
      normalizeAccountOrWorkspaceId(account?.account_id) ??
      normalizeAccountOrWorkspaceId(entry.account_id) ??
      (key !== 'default' ? normalizeAccountOrWorkspaceId(key) : null)
    if (!accountId || accountId === 'default' || byId.has(accountId)) continue
    const entitlement = asRecord(entry.entitlement)
    const workspace = asRecord(entry.workspace)
    byId.set(accountId, {
      accountId,
      planType:
        trimNonEmpty(account?.plan_type) ??
        trimNonEmpty(entry.plan_type) ??
        trimNonEmpty(entitlement?.subscription_plan),
      structure: trimNonEmpty(account?.structure) ?? trimNonEmpty(entry.structure),
      name:
        trimNonEmpty(account?.name) ??
        trimNonEmpty(workspace?.workspace_name) ??
        trimNonEmpty(workspace?.name)
    })
  }

  const ordering = Array.isArray(root?.account_ordering) ? root.account_ordering : []
  const ordered: DiscoveredWorkspace[] = []
  const seen = new Set<string>()
  for (const rawId of ordering) {
    const id = normalizeAccountOrWorkspaceId(rawId)
    if (!id || seen.has(id)) continue
    const hit = byId.get(id)
    if (!hit) continue
    seen.add(id)
    ordered.push(hit)
  }
  for (const [id, item] of byId.entries()) {
    if (seen.has(id)) continue
    ordered.push(item)
  }
  return ordered
}

export function replaceAccountIdInAuthContent(content: string, workspaceId: string): string {
  try {
    const parsed = JSON.parse(content)
    const root = asRecord(parsed)
    if (!root) return content
    const tokens = asRecord(root.tokens)
    if (!tokens) return content
    return JSON.stringify(
      {
        ...root,
        tokens: {
          ...tokens,
          account_id: workspaceId
        }
      },
      null,
      2
    )
  } catch {
    return content
  }
}
