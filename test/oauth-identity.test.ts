import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineOAuthMastodonEventHandler } from '../src/runtime/server/lib/oauth/mastodon'
import { defineOAuthSteamEventHandler } from '../src/runtime/server/lib/oauth/steam'

// The callback request under test: its query and cookies.
const request = vi.hoisted(() => ({
  query: {} as Record<string, string>,
  cookies: {} as Record<string, string>,
}))

// Answers outgoing requests by URL, standing in for Steam and the Mastodon instances.
const remote = vi.hoisted(() => ({ fetch: vi.fn() }))

vi.mock('ofetch', async importOriginal => ({
  ...(await importOriginal<typeof import('ofetch')>()),
  $fetch: remote.fetch,
}))

vi.mock('nuxt/server', async importOriginal => ({
  ...(await importOriginal<typeof import('nuxt/server')>()),
  defineEventHandler(handler: unknown) {
    return handler
  },
  getQuery: () => request.query,
  getCookie: (_event: unknown, name: string) => request.cookies[name],
  setCookie: () => {},
  deleteCookie: () => {},
  sendRedirect(_event: unknown, url: string) {
    return { redirect: url }
  },
  useRuntimeConfig: () => ({}),
  createError(input: { status: number, message: string }) {
    return Object.assign(new Error(input.message), input)
  },
}))

vi.mock('../src/runtime/server/lib/utils', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/runtime/server/lib/utils')>()),
  getOAuthRedirectURL: () => 'https://app.example.com/auth/mastodon',
  handleState: () => 'test-state',
}))

type Handler = (event: unknown) => Promise<unknown>
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type DefineHandler = (options: any) => unknown

function runLogin(defineHandler: DefineHandler, config: Record<string, string>) {
  const onSuccess = vi.fn(() => 'on-success')
  const onError = vi.fn(() => 'on-error')
  const login = defineHandler({ config, onSuccess, onError }) as Handler

  return { onSuccess, onError, login: () => login({}) }
}

afterEach(() => {
  request.query = {}
  request.cookies = {}
  remote.fetch.mockReset()
})

describe('Steam', () => {
  const config = { apiKey: 'api-key', redirectURL: 'https://app.example.com/auth/steam' }
  const victim = 'https://steamcommunity.com/openid/id/76561197960287930'

  // A positive assertion as Steam sends it, signed for this app's login with this browser's state.
  function assertion(overrides: Record<string, string> = {}) {
    return {
      'state': 'test-state',
      'openid.ns': 'http://specs.openid.net/auth/2.0',
      'openid.mode': 'id_res',
      'openid.op_endpoint': 'https://steamcommunity.com/openid/login',
      'openid.claimed_id': victim,
      'openid.identity': victim,
      'openid.return_to': 'https://app.example.com/auth/steam?state=test-state',
      'openid.response_nonce': '2026-12-09T10:00:00ZabcDEF',
      'openid.assoc_handle': '1234567890',
      'openid.signed': 'signed,op_endpoint,claimed_id,identity,return_to,response_nonce,assoc_handle',
      'openid.sig': 'signature',
      ...overrides,
    }
  }

  // Steam confirms every signature it issued, whichever site it was issued for.
  function steamVouchesForAnySignature() {
    remote.fetch.mockImplementation(async (url: string) => {
      if (url.startsWith('https://steamcommunity.com/openid/login')) return 'ns:http://specs.openid.net/auth/2.0\nis_valid:true\n'
      return { response: { players: [{ steamid: new URL(url).searchParams.get('steamids') }] } }
    })
  }

  it('logs in with an assertion issued for this login', async () => {
    steamVouchesForAnySignature()
    request.query = assertion()
    const { onSuccess, onError, login } = runLogin(defineOAuthSteamEventHandler, config)

    expect(await login()).toBe('on-success')
    expect(onError).not.toHaveBeenCalled()
    expect(onSuccess.mock.calls[0]![1]).toMatchObject({ user: { steamid: '76561197960287930' } })
  })

  it.each([
    ['issued to another site', { 'openid.return_to': 'https://steam-trading.example.net/login?state=test-state' }],
    ['issued for another login on this app', { 'openid.return_to': 'https://app.example.com/auth/steam?state=attacker-state' }],
    ['returned to another path', { 'openid.return_to': 'https://app.example.com/other?state=test-state' }],
    ['from another OpenID provider', { 'openid.op_endpoint': 'https://openid.example.net/login' }],
    ['whose signature leaves out the claimed identity', { 'openid.signed': 'signed,op_endpoint,identity,return_to,response_nonce,assoc_handle' }],
    ['whose identity differs from the claimed one', { 'openid.identity': 'https://steamcommunity.com/openid/id/76561197960287931' }],
    ['that is not a positive assertion', { 'openid.mode': 'setup_needed' }],
  ])('rejects an assertion %s', async (_name, overrides) => {
    steamVouchesForAnySignature()
    request.query = assertion(overrides)
    const { onSuccess, onError, login } = runLogin(defineOAuthSteamEventHandler, config)

    expect(await login()).toBe('on-error')
    expect(onSuccess).not.toHaveBeenCalled()
    expect(onError.mock.calls[0]![1]).toMatchObject({ status: 401 })
  })

  it('rejects a claimed identity that is not a Steam ID', async () => {
    steamVouchesForAnySignature()
    const notSteam = 'https://openid.example.net/id/1'
    request.query = assertion({ 'openid.claimed_id': notSteam, 'openid.identity': notSteam })
    const { onSuccess, onError, login } = runLogin(defineOAuthSteamEventHandler, config)

    expect(await login()).toBe('on-error')
    expect(onSuccess).not.toHaveBeenCalled()
    expect(onError.mock.calls[0]![1]).toMatchObject({ status: 401, message: 'Steam login failed: Claimed identity is invalid.' })
  })
})

describe('Mastodon', () => {
  function flowCookie(instance: string) {
    return btoa(JSON.stringify({ instance, clientId: 'client-id', clientSecret: 'client-secret' }))
  }

  // An instance that reports whichever account it likes for the token it issued.
  function instanceReports(account: Record<string, string>) {
    remote.fetch.mockImplementation(async (url: string) => {
      if (url.endsWith('/oauth/token')) return { access_token: 'token', token_type: 'Bearer', scope: 'read', created_at: 0 }
      if (url.endsWith('/api/v1/accounts/verify_credentials')) return account
      if (url.endsWith('/api/v1/apps')) return { client_id: 'client-id', client_secret: 'client-secret' }
    })
  }

  it('qualifies `acct` with the instance the login ran against, whatever the instance claims', async () => {
    instanceReports({ id: '1', username: 'mallory', acct: 'victim@mastodon.social' })
    request.query = { code: 'code', state: 'test-state' }
    request.cookies = { 'nuxt-auth-mastodon-flow': flowCookie('evil.example') }
    const { onSuccess, login } = runLogin(defineOAuthMastodonEventHandler, {})

    expect(await login()).toBe('on-success')
    expect(onSuccess.mock.calls[0]![1]).toMatchObject({ user: { acct: 'mallory@evil.example' } })
  })

  it('starts the login on the configured instance, not the one in the query', async () => {
    instanceReports({})
    request.query = { instance: 'evil.example' }
    const { login } = runLogin(defineOAuthMastodonEventHandler, { instance: 'mastodon.social' })
    const result = await login() as { redirect: string }

    expect(new URL(result.redirect).host).toBe('mastodon.social')
    expect(remote.fetch).toHaveBeenCalledWith('https://mastodon.social/api/v1/apps', expect.anything())
  })

  it('accepts the configured instance on the callback', async () => {
    instanceReports({ id: '1', username: 'ada', acct: 'ada' })
    request.query = { code: 'code', state: 'test-state' }
    request.cookies = { 'nuxt-auth-mastodon-flow': flowCookie('mastodon.social') }
    const { onSuccess, login } = runLogin(defineOAuthMastodonEventHandler, { instance: '@ada@Mastodon.Social' })

    expect(await login()).toBe('on-success')
    expect(onSuccess.mock.calls[0]![1]).toMatchObject({ user: { acct: 'ada@mastodon.social' } })
  })

  it('rejects a callback whose flow cookie names another instance than the configured one', async () => {
    instanceReports({ id: '1', username: 'victim', acct: 'victim' })
    request.query = { code: 'code', state: 'test-state' }
    request.cookies = { 'nuxt-auth-mastodon-flow': flowCookie('evil.example') }
    const { onSuccess, onError, login } = runLogin(defineOAuthMastodonEventHandler, { instance: 'mastodon.social' })

    expect(await login()).toBe('on-error')
    expect(onSuccess).not.toHaveBeenCalled()
    expect(remote.fetch).not.toHaveBeenCalled()
    expect(onError.mock.calls[0]![1]).toMatchObject({ status: 400 })
  })
})
