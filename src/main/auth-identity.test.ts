import { describe, expect, it } from 'vitest'
import {
  extractAccessTokenWorkspaceId,
  extractAccountClaimsFromAuthContent,
  extractWorkspaceHeaderFromAuthContent,
  extractWorkspaceIdOnlyFromAuthContent,
  extractWorkspacesFromAccountsCheck,
  isAccessTokenWorkspaceAligned,
  replaceAccountIdInAuthContent
} from './auth-identity'

function makeJwt(payload: Record<string, unknown>): string {
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `header.${encoded}.signature`
}

describe('auth-identity', () => {
  it('prefers tokens.account_id over organizations org id', () => {
    const idToken = makeJwt({
      email: 'work@company.test',
      'https://api.openai.com/auth': {
        chatgpt_plan_type: 'team',
        chatgpt_account_id: 'ws-from-jwt',
        organizations: [{ id: 'org-default', is_default: true }]
      }
    })
    const authContent = JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: {
        id_token: idToken,
        access_token: 'access',
        account_id: 'ws-from-tokens'
      }
    })

    expect(extractWorkspaceHeaderFromAuthContent(authContent, 'access')).toBe('ws-from-tokens')
    expect(extractWorkspaceIdOnlyFromAuthContent(authContent, 'access')).toBe('ws-from-tokens')
  })

  it('prefers chatgpt_account_id over organizations org id when tokens.account_id is missing', () => {
    const idToken = makeJwt({
      email: 'biz@company.test',
      'https://api.openai.com/auth': {
        chatgpt_plan_type: 'self_serve_business',
        chatgpt_account_id: 'cgpt-biz-uuid',
        organizations: [{ id: 'org-personal', is_default: true }]
      }
    })
    const authContent = JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: {
        id_token: idToken,
        access_token: 'access'
      }
    })

    expect(extractWorkspaceHeaderFromAuthContent(authContent, 'access')).toBe('cgpt-biz-uuid')
    expect(extractWorkspaceIdOnlyFromAuthContent(authContent, 'access')).toBe('cgpt-biz-uuid')
  })

  it('falls back to organization id only when no workspace or chatgpt account id exists', () => {
    const idToken = makeJwt({
      email: 'legacy@company.test',
      'https://api.openai.com/auth': {
        organizations: [{ id: 'org-fallback', is_default: true }]
      }
    })
    const authContent = JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: {
        id_token: idToken,
        access_token: 'access'
      }
    })

    expect(extractWorkspaceIdOnlyFromAuthContent(authContent, 'access')).toBeNull()
    expect(extractWorkspaceHeaderFromAuthContent(authContent, 'access')).toBe('org-fallback')
  })

  it('extracts email, plan type, and workspace id across id_token and access_token claims', () => {
    const accessToken = makeJwt({
      'https://api.openai.com/profile': { email: 'member@company.test' },
      'https://api.openai.com/auth': {
        chatgpt_plan_type: 'enterprise',
        chatgpt_account_id: 'ws-ent-1'
      }
    })
    const authContent = JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: {
        access_token: accessToken
      }
    })

    expect(extractAccountClaimsFromAuthContent(authContent)).toEqual({
      email: 'member@company.test',
      planType: 'enterprise',
      workspaceId: 'ws-ent-1'
    })
  })

  it('extracts active workspaces from accounts/check payload in ordering sequence', () => {
    const workspaces = extractWorkspacesFromAccountsCheck({
      account_ordering: ['ws-biz', 'ws-personal'],
      accounts: {
        default: {
          account: { account_id: 'ws-personal', plan_type: 'free', structure: 'personal', name: 'Personal' }
        },
        'ws-personal': {
          account: { account_id: 'ws-personal', plan_type: 'free', structure: 'personal', name: 'Personal' }
        },
        'ws-biz': {
          account: { account_id: 'ws-biz', plan_type: 'business', structure: 'workspace', name: 'Acme Biz' }
        },
        'ws-dead': {
          account: { account_id: 'ws-dead', plan_type: 'team', is_deactivated: true, name: 'Closed' }
        }
      }
    })

    expect(workspaces).toEqual([
      { accountId: 'ws-biz', planType: 'business', structure: 'workspace', name: 'Acme Biz' },
      { accountId: 'ws-personal', planType: 'free', structure: 'personal', name: 'Personal' }
    ])
  })

  it('replaces tokens.account_id without losing other tokens', () => {
    const source = JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: { access_token: 'a', refresh_token: 'r', account_id: 'ws-old' }
    })
    const updated = JSON.parse(replaceAccountIdInAuthContent(source, 'ws-new'))
    expect(updated.tokens).toEqual({ access_token: 'a', refresh_token: 'r', account_id: 'ws-new' })
  })

  it('detects whether access_token JWT workspace aligns with tokens.account_id', () => {
    const personalJwt = makeJwt({
      'https://api.openai.com/auth': { chatgpt_plan_type: 'free', chatgpt_account_id: 'ws-personal' }
    })
    const teamJwt = makeJwt({
      'https://api.openai.com/auth': { chatgpt_plan_type: 'team', chatgpt_account_id: 'ws-team' }
    })
    const mismatched = JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: { access_token: personalJwt, account_id: 'ws-team' }
    })
    const aligned = JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: { access_token: teamJwt, account_id: 'ws-team' }
    })
    const nonJwt = JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: { access_token: 'opaque-token', account_id: 'ws-team' }
    })

    expect(extractAccessTokenWorkspaceId(mismatched)).toBe('ws-personal')
    expect(isAccessTokenWorkspaceAligned(mismatched, 'ws-team')).toBe(false)
    expect(isAccessTokenWorkspaceAligned(aligned, 'ws-team')).toBe(true)
    expect(isAccessTokenWorkspaceAligned(nonJwt, 'ws-team')).toBe(true)
  })
})
