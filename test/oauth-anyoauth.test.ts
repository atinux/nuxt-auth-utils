import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineOAuthAnyOAuthEventHandler } from '../src/runtime/server/lib/oauth/anyoauth'

// The request under test: its query.
const request = vi.hoisted(() => ({
  query: {} as Record<string, string>,
}))

// Answers outgoing requests by URL, standing in for AnyOAuth.
const remote = vi.hoisted(() => ({ fetch: vi.fn() }))

const utils = vi.hoisted(() => ({
  handleState: vi.fn(() => 'test-state-0123456789'),
  handlePkceVerifier: vi.fn(async () => ({
    code_verifier: 'test-verifier',
    code_challenge: 'test-challenge',
    code_challenge_method: 'S256',
  })),
}))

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
  getOAuthRedirectURL: () => 'https://app.example.com/auth/anyoauth',
  handleState: utils.handleState,
  handlePkceVerifier: utils.handlePkceVerifier,
}))

type Handler = (event: unknown) => Promise<unknown>

const config = {
  clientId: 'client-id',
  clientSecret: 'client-secret',
}

const tokenResponse = {
  access_token: 'aop_profile-token',
  token_type: 'Bearer',
  expires_in: 900,
  scope: 'profile',
}

const profile = {
  subject: 'sub_123',
  provider: 'google',
  name: 'Ada Lovelace',
  username: null,
  email: 'ada@example.com',
  emailVerified: true,
  avatarUrl: 'https://example.com/avatar.png',
}

function runHandler(userConfig: Record<string, unknown>) {
  const onSuccess = vi.fn(() => 'on-success')
  const onError = vi.fn(() => 'on-error')
  const handler = defineOAuthAnyOAuthEventHandler({
    config: userConfig,
    onSuccess,
    onError,
  }) as Handler

  return { onSuccess, onError, login: () => handler({}) }
}

function stubAnyOAuth({ tokens = tokenResponse, user = profile }: { tokens?: unknown, user?: unknown } = {}) {
  remote.fetch.mockImplementation(async (url: string) => {
    if (url === 'https://api.anyoauth.com/v1/token') return tokens
    if (url === 'https://api.anyoauth.com/v1/profile') return user
  })
}

function tokenRequest() {
  const call = remote.fetch.mock.calls.find(([url]) => url === 'https://api.anyoauth.com/v1/token')
  expect(call).toBeDefined()
  const [url, options] = call as [string, { method?: string, headers?: Record<string, string>, body?: unknown }]
  const body = typeof options.body === 'string' ? JSON.parse(options.body) : options.body
  return { url, method: options.method, headers: options.headers, body }
}

afterEach(() => {
  request.query = {}
  remote.fetch.mockReset()
  utils.handleState.mockClear()
  utils.handlePkceVerifier.mockClear()
})

describe('AnyOAuth login', () => {
  it('redirects to AnyOAuth with PKCE S256 and state, defaulting to Google', async () => {
    const { login, onError } = runHandler(config)
    const result = await login() as { redirect: string }

    expect(onError).not.toHaveBeenCalled()
    const url = new URL(result.redirect)
    expect(`${url.origin}${url.pathname}`).toBe('https://api.anyoauth.com/authorize')
    expect(url.searchParams.get('response_type')).toBe('code')
    expect(url.searchParams.get('client_id')).toBe('client-id')
    expect(url.searchParams.get('redirect_uri')).toBe('https://app.example.com/auth/anyoauth')
    expect(url.searchParams.get('provider')).toBe('google')
    expect(url.searchParams.get('state')).toBe('test-state-0123456789')
    expect(url.searchParams.get('code_challenge')).toBe('test-challenge')
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(url.searchParams.has('scope')).toBe(false)
    expect(utils.handlePkceVerifier).toHaveBeenCalledOnce()
    expect(utils.handleState).toHaveBeenCalledOnce()
  })

  it('uses the configured provider, scope and authorization params', async () => {
    const { login } = runHandler({
      ...config,
      provider: 'github',
      scope: ['profile', 'email'],
      authorizationParams: { prompt: 'select_account' },
    })
    const result = await login() as { redirect: string }
    const url = new URL(result.redirect)

    expect(url.searchParams.get('provider')).toBe('github')
    expect(url.searchParams.get('scope')).toBe('profile email')
    expect(url.searchParams.get('prompt')).toBe('select_account')
  })

  it('does not let authorizationParams override OAuth essentials', async () => {
    const { login } = runHandler({
      ...config,
      provider: 'github',
      authorizationParams: {
        client_id: 'attacker',
        redirect_uri: 'https://evil.example/callback',
        provider: 'email',
        state: 'attacker-state',
        code_challenge: 'attacker-challenge',
        code_challenge_method: 'plain',
        prompt: 'consent',
      },
    })
    const result = await login() as { redirect: string }
    const url = new URL(result.redirect)

    expect(url.searchParams.get('client_id')).toBe('client-id')
    expect(url.searchParams.get('redirect_uri')).toBe('https://app.example.com/auth/anyoauth')
    expect(url.searchParams.get('provider')).toBe('github')
    expect(url.searchParams.get('state')).toBe('test-state-0123456789')
    expect(url.searchParams.get('code_challenge')).toBe('test-challenge')
    expect(url.searchParams.get('code_challenge_method')).toBe('S256')
    expect(url.searchParams.get('prompt')).toBe('consent')
  })

  it('rejects a provider that AnyOAuth does not support', async () => {
    const { login, onSuccess, onError } = runHandler({ ...config, provider: 'twitter' })

    expect(await login()).toBe('on-error')
    expect(onSuccess).not.toHaveBeenCalled()
    expect(onError.mock.calls[0]![1]).toMatchObject({
      status: 500,
      message: 'AnyOAuth login failed: unsupported provider "twitter"',
    })
    expect(remote.fetch).not.toHaveBeenCalled()
  })

  it('reports missing client configuration', async () => {
    const { login, onSuccess, onError } = runHandler({})

    expect(await login()).toBe('on-error')
    expect(onSuccess).not.toHaveBeenCalled()
    expect(onError.mock.calls[0]![1]).toMatchObject({
      status: 500,
      message: 'Missing NUXT_OAUTH_ANYOAUTH_CLIENT_ID or NUXT_OAUTH_ANYOAUTH_CLIENT_SECRET env variables.',
    })
    expect(remote.fetch).not.toHaveBeenCalled()
  })

  it('reports an authorization error through onError instead of restarting the login', async () => {
    request.query = { error: 'access_denied', error_description: 'The user denied consent', state: 'test-state-0123456789' }
    const { login, onSuccess, onError } = runHandler(config)

    expect(await login()).toBe('on-error')
    expect(onSuccess).not.toHaveBeenCalled()
    expect(onError.mock.calls[0]![1]).toMatchObject({
      status: 401,
      message: 'Anyoauth login failed: The user denied consent',
    })
    expect(remote.fetch).not.toHaveBeenCalled()
    expect(utils.handleState).not.toHaveBeenCalled()
  })
})

describe('AnyOAuth callback', () => {
  it('exchanges the code with the PKCE verifier and loads the profile with the bearer token', async () => {
    stubAnyOAuth()
    request.query = { code: 'auth-code', state: 'test-state-0123456789' }
    const { login, onSuccess, onError } = runHandler(config)

    expect(await login()).toBe('on-success')
    expect(onError).not.toHaveBeenCalled()

    const token = tokenRequest()
    expect(token.method).toBe('POST')
    expect(token.headers).toMatchObject({ 'Content-Type': 'application/json' })
    expect(token.body).toEqual({
      grant_type: 'authorization_code',
      client_id: 'client-id',
      client_secret: 'client-secret',
      code: 'auth-code',
      redirect_uri: 'https://app.example.com/auth/anyoauth',
      code_verifier: 'test-verifier',
    })

    const profileCall = remote.fetch.mock.calls.find(([url]) => url === 'https://api.anyoauth.com/v1/profile')
    expect(profileCall).toBeDefined()
    expect(profileCall![1]).toMatchObject({
      headers: {
        Authorization: 'Bearer aop_profile-token',
        Accept: 'application/json',
      },
    })

    expect(onSuccess).toHaveBeenCalledOnce()
    expect(onSuccess.mock.calls[0]![1]).toEqual({
      tokens: tokenResponse,
      user: profile,
    })
  })

  it('rejects a callback whose state does not match', async () => {
    stubAnyOAuth()
    request.query = { code: 'auth-code', state: 'another-state' }
    const { login, onSuccess, onError } = runHandler(config)

    expect(await login()).toBe('on-error')
    expect(onSuccess).not.toHaveBeenCalled()
    expect(onError.mock.calls[0]![1]).toMatchObject({
      status: 500,
      message: 'Anyoauth login failed: state mismatch',
    })
    expect(remote.fetch).not.toHaveBeenCalled()
  })

  it('reports a token error through onError', async () => {
    stubAnyOAuth({ tokens: { error: 'invalid_grant', error_description: 'Invalid or expired code' } })
    request.query = { code: 'auth-code', state: 'test-state-0123456789' }
    const { login, onSuccess, onError } = runHandler(config)

    expect(await login()).toBe('on-error')
    expect(onSuccess).not.toHaveBeenCalled()
    expect(onError.mock.calls[0]![1]).toMatchObject({
      status: 401,
      message: 'Anyoauth login failed: Invalid or expired code',
    })
  })

  it.each([
    ['missing', {}],
    ['empty', { subject: '' }],
    ['blank', { subject: '   ' }],
    ['not a string', { subject: 123 }],
  ])('rejects a profile with a %s subject', async (_name, user) => {
    stubAnyOAuth({ user })
    request.query = { code: 'auth-code', state: 'test-state-0123456789' }
    const { login, onSuccess, onError } = runHandler(config)

    expect(await login()).toBe('on-error')
    expect(onSuccess).not.toHaveBeenCalled()
    expect(onError.mock.calls[0]![1]).toMatchObject({
      status: 500,
      message: 'AnyOAuth login failed: Profile is missing a subject',
    })
  })

  it('reports a rejected profile request through onError', async () => {
    remote.fetch.mockImplementation(async (url: string) => {
      if (url === 'https://api.anyoauth.com/v1/token') return tokenResponse
      throw Object.assign(new Error('Unauthorized'), { status: 401 })
    })
    request.query = { code: 'auth-code', state: 'test-state-0123456789' }
    const { login, onSuccess, onError } = runHandler(config)

    expect(await login()).toBe('on-error')
    expect(onSuccess).not.toHaveBeenCalled()
    const error = onError.mock.calls[0]![1]
    expect(error).toMatchObject({
      status: 401,
      message: 'AnyOAuth login failed: Could not get AnyOAuth profile',
    })
    expect(error.data).toEqual({ status: 401, reason: 'Unauthorized' })
    expect(JSON.stringify(error)).not.toContain('aop_profile-token')
  })

  it('reports a profile request failure without the tokens as a server error', async () => {
    remote.fetch.mockImplementation(async (url: string) => {
      if (url === 'https://api.anyoauth.com/v1/token') return tokenResponse
      throw new Error('network down')
    })
    request.query = { code: 'auth-code', state: 'test-state-0123456789' }
    const { login, onError } = runHandler(config)

    expect(await login()).toBe('on-error')
    const error = onError.mock.calls[0]![1]
    expect(error).toMatchObject({
      status: 500,
      message: 'AnyOAuth login failed: Could not get AnyOAuth profile',
    })
    expect(JSON.stringify(error)).not.toContain('aop_profile-token')
  })

  it('does not include tokens in the missing-subject error', async () => {
    stubAnyOAuth({ user: {} })
    request.query = { code: 'auth-code', state: 'test-state-0123456789' }
    const { login, onError } = runHandler(config)

    expect(await login()).toBe('on-error')
    expect(JSON.stringify(onError.mock.calls[0]![1])).not.toContain('aop_profile-token')
  })
})
