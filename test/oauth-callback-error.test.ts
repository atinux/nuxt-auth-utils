import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineOAuthAppleEventHandler } from '../src/runtime/server/lib/oauth/apple'
import { defineOAuthGoogleEventHandler } from '../src/runtime/server/lib/oauth/google'
import { defineOAuthMicrosoftEventHandler } from '../src/runtime/server/lib/oauth/microsoft'
import { defineOAuthSteamEventHandler } from '../src/runtime/server/lib/oauth/steam'
import { defineOAuthXEventHandler } from '../src/runtime/server/lib/oauth/x'

// The callback request under test: its query, form body and headers.
const request = vi.hoisted(() => ({
  query: {} as Record<string, string>,
  body: {} as Record<string, string>,
  headers: {} as Record<string, string>,
}))

const utils = vi.hoisted(() => ({ handleState: vi.fn(() => 'test-state') }))

vi.mock('nuxt/server', async importOriginal => ({
  ...(await importOriginal<typeof import('nuxt/server')>()),
  defineEventHandler(handler: unknown) {
    return handler
  },
  getQuery: () => request.query,
  readBody: () => request.body,
  getRequestHeader: (_event: unknown, name: string) => request.headers[name],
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
  getOAuthRedirectURL: () => 'https://example.com/auth/callback',
  handleState: utils.handleState,
  handlePkceVerifier: () => ({ code_verifier: 'test-verifier', code_challenge: 'test-challenge', code_challenge_method: 'S256' }),
}))

type Handler = (event: unknown) => Promise<unknown>
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type DefineHandler = (options: any) => unknown

function runLogin(defineHandler: DefineHandler, config: Record<string, string>) {
  const onSuccess = vi.fn()
  const onError = vi.fn(() => 'on-error')
  // The mocked `defineEventHandler` returns the raw handler, and the event is never read.
  const login = defineHandler({ config, onSuccess, onError }) as Handler

  return { onSuccess, onError, login }
}

const providers: [string, DefineHandler, Record<string, string>][] = [
  ['Google', defineOAuthGoogleEventHandler, { clientId: 'client-id', clientSecret: 'client-secret' }],
  ['Microsoft', defineOAuthMicrosoftEventHandler, { clientId: 'client-id', clientSecret: 'client-secret', tenant: 'tenant-id' }],
  ['X', defineOAuthXEventHandler, { clientId: 'client-id', clientSecret: 'client-secret' }],
]

describe('OAuth callback errors', () => {
  afterEach(() => {
    request.query = {}
    request.body = {}
    request.headers = {}
    utils.handleState.mockClear()
    vi.unstubAllGlobals()
  })

  it.each(providers)('%s reports `?error=` through onError instead of restarting the login', async (name, defineHandler, config) => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    request.query = { error: 'access_denied', error_description: 'The user denied consent', state: 'test-state' }
    const { onSuccess, onError, login } = runLogin(defineHandler, config)
    const result = await login({})

    expect(result).toBe('on-error')
    expect(fetch).not.toHaveBeenCalled()
    expect(utils.handleState).not.toHaveBeenCalled()
    expect(onSuccess).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledOnce()
    expect(onError.mock.calls[0]![1]).toMatchObject({
      status: 401,
      message: `${name} login failed: The user denied consent`,
    })
  })

  it.each(providers)('%s falls back to the error code without a description', async (name, defineHandler, config) => {
    request.query = { error: 'access_denied', state: 'test-state' }
    const { onError, login } = runLogin(defineHandler, config)
    await login({})

    expect(onError).toHaveBeenCalledOnce()
    expect(onError.mock.calls[0]![1]).toMatchObject({ status: 401, message: `${name} login failed: access_denied` })
  })

  it('Apple reports a posted `error` through onError instead of restarting the login', async () => {
    request.headers = { 'content-type': 'application/x-www-form-urlencoded' }
    request.body = { error: 'user_cancelled_authorize', state: 'test-state' }
    const { onSuccess, onError, login } = runLogin(defineOAuthAppleEventHandler, {
      clientId: 'client-id',
      teamId: 'team-id',
      keyId: 'key-id',
      privateKey: 'private-key',
    })
    const result = await login({})

    expect(result).toBe('on-error')
    expect(utils.handleState).not.toHaveBeenCalled()
    expect(onSuccess).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledOnce()
    expect(onError.mock.calls[0]![1]).toMatchObject({ status: 401, message: 'Apple login failed: user_cancelled_authorize' })
  })

  it.each([
    [{ 'openid.mode': 'cancel' }, 'Steam login failed: Login cancelled.'],
    [{ 'openid.mode': 'error', 'openid.error': 'Invalid request' }, 'Steam login failed: Invalid request'],
    [{ 'openid.mode': 'error' }, 'Steam login failed: Unknown error'],
  ])('Steam reports %o through onError instead of restarting the login', async (query, message) => {
    request.query = { ...query, state: 'test-state' }
    const { onSuccess, onError, login } = runLogin(defineOAuthSteamEventHandler, { apiKey: 'api-key' })
    const result = await login({})

    expect(result).toBe('on-error')
    expect(utils.handleState).not.toHaveBeenCalled()
    expect(onSuccess).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledOnce()
    expect(onError.mock.calls[0]![1]).toMatchObject({ status: 401, message })
  })
})

const oauthDirectory = fileURLToPath(new URL('../src/runtime/server/lib/oauth', import.meta.url))
const providerFiles = readdirSync(oauthDirectory)
  .filter(file => file.endsWith('.ts'))
  .map(file => file.slice(0, -3))

// How each provider detects an error sent back to the callback, when it differs from `?error=`.
const errorChecks: Record<string, string> = {
  apple: 'if (error)',
  steam: `if (query['openid.mode'] === 'cancel' || query['openid.mode'] === 'error')`,
}

describe('OAuth callback error handling', () => {
  it.each(providerFiles)('%s handles a callback error before starting a new login', (provider) => {
    const source = readFileSync(`${oauthDirectory}/${provider}.ts`, 'utf8')
    const errorCheck = source.indexOf(errorChecks[provider] || 'if (query.error)')

    expect(errorCheck).toBeGreaterThan(-1)
    expect(errorCheck).toBeLessThan(source.indexOf('handleState(event'))
  })
})
