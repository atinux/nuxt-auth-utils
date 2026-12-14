import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, it, expect } from 'vitest'
import { setup, $fetch, fetch, url } from '@nuxt/test-utils'

const SESSION_COOKIE = 'nuxt-auth-session'

function getCookie(response: Response, name: string) {
  return response.headers.getSetCookie()
    .map(cookie => cookie.split(';')[0]!)
    .findLast(cookie => cookie.startsWith(`${name}=`))
}

describe('ssr', async () => {
  await setup({
    rootDir: fileURLToPath(new URL('./fixtures/basic', import.meta.url)),
    nuxtConfig: {
      routeRules: {
        '/spa': { ssr: false },
      },
      runtimeConfig: {
        appSecret: 'a-test-app-secret-with-at-least-32-characters',
        oauth: {
          facebook: { clientId: 'facebook-client-id' },
          google: { scope: ['email'] },
        },
      },
    },
  })

  it('renders the index page', async () => {
    // Get response to a server-rendered page with `$fetch`.
    const html = await $fetch('/')
    expect(html).toContain('<div>Nuxt Auth Utils</div>')
  })

  it('removes the Facebook `#_=_` hash, also on `ssr: false` pages', async () => {
    for (const path of ['/', '/spa']) {
      expect(await $fetch<string>(path)).toContain('window.location.hash==="#_=_"')
    }
  })

  it('fetches the user session during SSR', async () => {
    expect(await $fetch('/me')).toContain('anonymous')

    const login = await fetch('/api/nuxt-server')
    const cookie = getCookie(login, SESSION_COOKIE)!
    const html = await $fetch<string>('/me', { headers: { cookie } })
    expect(html).toContain('{&quot;fromNuxtServer&quot;:true}')
  })

  it('exposes the status and error of a failed session fetch during SSR', async () => {
    const response = await fetch('/me', { headers: { 'x-fail-session': '1', 'x-render-id': crypto.randomUUID() } })
    const html = await response.text()
    expect(response.status).toBe(200)
    expect(html).toContain('anonymous')
    expect(html).toMatch(/<div id="session-status">\s*error\s*<\/div>/)
    expect(html).toMatch(/<div id="session-error">\s*503\s*<\/div>/)

    const success = await $fetch<string>('/me')
    expect(success).toMatch(/<div id="session-status">\s*success\s*<\/div>/)
    expect(success).not.toContain('session-error')
  })

  it('keeps the user session when a refetch fails', async () => {
    const login = await fetch('/api/nuxt-server')
    const cookie = getCookie(login, SESSION_COOKIE)!
    // Call 1 is the plugin fetch, calls 2 and 3 the overlapping refetches
    const render = (failing: string) => $fetch<string>('/refetch', {
      headers: { 'cookie': cookie, 'x-fail-session': failing, 'x-render-id': crypto.randomUUID() },
    })

    // The latest refetch fails
    expect(await render('3')).toMatch(/<div id="refetch">\s*true error 503\s*<\/div>/)
    // An older refetch fails after the latest one succeeded
    expect(await render('2')).toMatch(/<div id="refetch">\s*true success none\s*<\/div>/)
  })

  it('cancels the fetch in flight when clearing the user session', async () => {
    const login = await fetch('/api/nuxt-server')
    const cookie = getCookie(login, SESSION_COOKIE)!
    // Call 2, the refetch, answers after `clear()` has finished
    for (const header of ['x-delay-session', 'x-fail-session']) {
      const html = await $fetch<string>('/refetch?then=clear', {
        headers: { 'cookie': cookie, [header]: '2', 'x-render-id': crypto.randomUUID() },
      })
      expect(html, header).toMatch(/<div id="refetch">\s*false idle none\s*<\/div>/)
    }
  })

  async function loginWithOldToken() {
    const login = await fetch('/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ operation: 'set', data: { user: { name: 'login' }, refreshToken: 'old' } }),
    })
    return getCookie(login, SESSION_COOKIE)!
  }

  it('returns the session written in the `fetch` hook', async () => {
    const response = await fetch('/api/_auth/session', { headers: { cookie: await loginWithOldToken() } })
    expect(await response.json()).toEqual({ user: { name: 'refreshed' }, refreshToken: 'new', extra: 'added', id: expect.any(String) })

    const cookie = getCookie(response, SESSION_COOKIE)!
    expect(await $fetch('/api/_auth/session', { headers: { cookie } })).toEqual({ user: { name: 'refreshed' }, refreshToken: 'new', id: expect.any(String) })
  })

  it('returns the session replaced in the `fetch` hook without the removed keys', async () => {
    const login = await fetch('/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ operation: 'set', data: { user: { name: 'login' }, impersonatorId: 'expired' } }),
    })
    const session = await $fetch('/api/_auth/session', { headers: { cookie: getCookie(login, SESSION_COOKIE)! } })
    expect(session).toEqual({ user: { name: 'login' }, id: expect.any(String) })
  })

  it('does not store nested changes the `fetch` hook makes to the session', async () => {
    const login = await fetch('/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ operation: 'set', data: { user: { name: 'login' }, refreshToken: 'rotate' } }),
    })
    const response = await fetch('/api/_auth/session', { headers: { cookie: getCookie(login, SESSION_COOKIE)! } })
    expect(await response.json()).toEqual({ user: { name: 'login', premium: true }, refreshToken: 'rotated', id: expect.any(String) })

    const cookie = getCookie(response, SESSION_COOKIE)!
    expect(await $fetch('/api/_auth/session', { headers: { cookie } })).toEqual({ user: { name: 'login' }, refreshToken: 'rotated', id: expect.any(String) })
  })

  it('sends the session written in the `fetch` hook during SSR to the browser', async () => {
    const page = await fetch('/me', { headers: { cookie: await loginWithOldToken() } })
    expect(await page.text()).toContain('{&quot;name&quot;:&quot;refreshed&quot;}')

    const cookie = getCookie(page, SESSION_COOKIE)!
    expect(await $fetch('/api/_auth/session', { headers: { cookie } })).toMatchObject({ refreshToken: 'new' })
  })

  it('does not send the session written by a fetch cancelled by `clear()` during SSR', async () => {
    // Call 2, the refetch, writes the session in the `fetch` hook and answers after `clear()` has finished
    const page = await fetch('/refetch?then=clear', {
      headers: { 'cookie': await loginWithOldToken(), 'x-delay-session': '2', 'x-render-id': crypto.randomUUID() },
    })
    expect(await page.text()).toMatch(/<div id="refetch">\s*false idle none\s*<\/div>/)
    expect(page.headers.getSetCookie().findLast(c => c.startsWith(`${SESSION_COOKIE}=`))).toMatch(/Max-Age=0/i)
  })

  it('keeps the session cleared for a fetch after `clear()` during SSR', async () => {
    const page = await fetch('/refetch?then=clear-fetch', { headers: { cookie: await loginWithOldToken() } })
    expect(await page.text()).toMatch(/<div id="refetch">\s*false idle none\s*<\/div>/)
    expect(page.headers.getSetCookie().findLast(c => c.startsWith(`${SESSION_COOKIE}=`))).toMatch(/Max-Age=0/i)
  })

  it('renders the session created by a server middleware during SSR', async () => {
    const html = await $fetch<string>('/me', { headers: { cookie: 'refresh_token=valid' } })
    expect(html).toContain('{&quot;name&quot;:&quot;renewed&quot;}')
  })

  it('returns an empty session when a server middleware clears the session of an anonymous request', async () => {
    const response = await fetch('/api/_auth/session', { headers: { cookie: 'refresh_token=revoked' } })
    expect(await response.json()).toEqual({})
    expect(response.headers.getSetCookie().filter(c => !/Max-Age=0/i.test(c))).toEqual([])
  })

  it('returns an empty session without setting a cookie', async () => {
    const response = await fetch('/api/_auth/session')
    expect(await response.json()).toEqual({})
    expect(response.headers.getSetCookie()).toEqual([])
  })

  it('shares the session between `nuxt/server` and `/api/_auth/session`', async () => {
    const response = await fetch('/api/nuxt-server')
    const written = await response.json()
    const cookie = getCookie(response, SESSION_COOKIE)!

    expect(written).toMatchObject({ user: { fromNuxtServer: true } })

    const session = await $fetch('/api/_auth/session', { headers: { cookie } })
    expect(session).toEqual(written)
  })

  it('replaces existing cookie data in the current and following requests', async () => {
    const seeded = await fetch('/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ operation: 'set', data: { impersonatorId: 'admin' } }),
    })
    const original = await seeded.json()
    const originalCookie = seeded.headers.getSetCookie().at(-1)!.split(';')[0]!
    const replaced = await fetch('/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cookie': originalCookie },
      body: JSON.stringify({ operation: 'replace', data: { userId: 'user' } }),
    })
    const response = await replaced.json()

    expect(response.result).toEqual({ userId: 'user' })
    expect(response.session).toEqual({ userId: 'user', id: expect.any(String) })
    expect(response.session.id).toBe(original.session.id)

    const replacementCookie = replaced.headers.getSetCookie().at(-1)!.split(';')[0]!
    const session = await $fetch('/api/_auth/session', { headers: { cookie: replacementCookie } })
    expect(session).toEqual({ userId: 'user', id: expect.any(String) })
  })

  it('stores values such as dates in their JSON form', async () => {
    const response = await fetch('/api/date-session')
    const expected = { user: { createdAt: '2026-01-02T03:04:05.000Z' }, id: expect.any(String) }
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual(expected)

    const cookie = getCookie(response, SESSION_COOKIE)!
    expect(await $fetch('/api/_auth/session', { headers: { cookie } })).toEqual(expected)
  })

  it('accepts the event of an h3 v1 handler', async () => {
    const response = await fetch('/api/h3-handler')
    const written = await response.json()
    const cookie = getCookie(response, SESSION_COOKIE)!

    expect(written).toMatchObject({ user: { fromH3: true } })

    // Read from a `nuxt/server` handler and from an h3 handler
    expect(await $fetch('/api/protected', { headers: { cookie } })).toEqual({ user: { fromH3: true } })
    expect(await $fetch('/api/protected-h3', { headers: { cookie } })).toEqual({ user: { fromH3: true } })
  })

  it('requires a user session', async () => {
    for (const path of ['/api/protected', '/api/protected-h3']) {
      const response = await fetch(path, { headers: { accept: 'application/json' } })
      expect(response.status).toBe(401)
    }
  })

  it('ignores session cookies from nuxt-auth-utils < 0.6', async () => {
    const response = await fetch('/api/_auth/session', {
      headers: { cookie: 'nuxt-session=Fe26.2**legacy-sealed-session' },
    })
    const session = await response.json()
    expect(session).not.toHaveProperty('user')
  })

  it('keeps the user session apart from the app `nuxt/server` session', async () => {
    const login = await fetch('/api/nuxt-server')
    const userCookie = getCookie(login, SESSION_COOKIE)!

    const first = await fetch('/api/app-session', { headers: { cookie: userCookie } })
    const appCookie = getCookie(first, 'nuxt-session')!
    expect(await first.json()).toEqual({ visits: 1, user: { fromNuxtServer: true } })
    expect(getCookie(first, SESSION_COOKIE)).toBeUndefined()

    const second = await fetch('/api/app-session', { headers: { cookie: `${userCookie}; ${appCookie}` } })
    expect(await second.json()).toEqual({ visits: 2, user: { fromNuxtServer: true } })
  })

  it('clears the user session', async () => {
    const login = await fetch('/api/nuxt-server')
    const cookie = getCookie(login, SESSION_COOKIE)!

    const logout = await fetch('/api/_auth/session', { method: 'DELETE', headers: { cookie } })
    expect(await logout.json()).toEqual({ loggedOut: true })
    expect(logout.headers.getSetCookie().find(c => c.startsWith(`${SESSION_COOKIE}=`))).toMatch(/Max-Age=0/i)
  })

  it('passes the session id to the `clear` hook', async () => {
    const login = await fetch('/api/nuxt-server')
    const cookie = getCookie(login, SESSION_COOKIE)!
    const { id } = await $fetch<{ id: string }>('/api/_auth/session', { headers: { cookie } })

    await fetch('/api/_auth/session', { method: 'DELETE', headers: { cookie } })
    expect(id).toBeTruthy()
    expect(await $fetch('/api/cleared-sessions')).toContain(id)
  })

  it('forwards the logout cookie when clearing the session during SSR', async () => {
    const login = await fetch('/api/nuxt-server')
    const cookie = getCookie(login, SESSION_COOKIE)!

    const page = await fetch('/logout', { headers: { cookie } })
    expect(page.status).toBe(200)
    expect(page.headers.getSetCookie().find(c => c.startsWith(`${SESSION_COOKIE}=`))).toMatch(/Max-Age=0/i)
  })

  it('reads the user session in WebSocket handlers', async () => {
    const login = await fetch('/api/nuxt-server')
    const cookie = getCookie(login, SESSION_COOKIE)!
    const wsURL = url('/ws').replace(/^http/, 'ws')

    const message = await new Promise<string>((resolve, reject) => {
      // @ts-expect-error `headers` is supported by Node.js (undici)
      const ws = new WebSocket(wsURL, { headers: { cookie } })
      ws.addEventListener('message', (event) => {
        resolve(String(event.data))
        ws.close()
      })
      ws.addEventListener('error', reject)
    })
    expect(JSON.parse(message)).toEqual({
      user: { fromNuxtServer: true },
      writeError: expect.stringContaining('read-only in WebSocket handlers'),
    })

    const rejected = await new Promise<boolean>((resolve) => {
      const ws = new WebSocket(wsURL)
      ws.addEventListener('open', () => {
        resolve(false)
        ws.close()
      })
      ws.addEventListener('error', () => resolve(true))
    })
    expect(rejected).toBe(true)
  })

  it('generates state for OAuth authorization requests', async () => {
    const response = await fetch('/auth/google', {
      redirect: 'manual',
    })
    const location = new URL(response.headers.get('location')!)
    const state = location.searchParams.get('state')

    expect(response.status).toBe(302)
    expect(state).toBeTruthy()
    expect(state).not.toBe('configured-state-must-not-override-generated-state')
  })

  it('keeps the same OAuth scope across requests', async () => {
    const scopes: (string | null)[] = []
    for (let i = 0; i < 3; i++) {
      const response = await fetch('/auth/google', { redirect: 'manual' })
      scopes.push(new URL(response.headers.get('location')!).searchParams.get('scope'))
    }

    expect(scopes).toEqual(['openid email', 'openid email', 'openid email'])
  })

  it('starts the login of every OAuth provider without throwing', async () => {
    const oauthDirectory = fileURLToPath(new URL('../src/runtime/server/lib/oauth', import.meta.url))
    const exported = readdirSync(oauthDirectory)
      .flatMap(file => [...readFileSync(`${oauthDirectory}/${file}`, 'utf8').matchAll(/export function (defineOAuth\w+EventHandler)/g)].map(match => match[1]))
    const providers = await $fetch<string[]>('/oauth-providers/index')
    expect(providers.toSorted()).toEqual(exported.toSorted())

    const errors: Record<string, string> = {}
    for (const provider of providers) {
      const response = await fetch(`/oauth-providers/${provider}`, { redirect: 'manual' })
      if (response.status >= 500) errors[provider] = (await response.text()).slice(0, 200)
    }
    expect(errors).toEqual({})
  })

  it('sets the OAuth state cookie as Secure', async () => {
    const response = await fetch('/auth/google', {
      redirect: 'manual',
    })

    expect(response.headers.getSetCookie().find(c => c.startsWith('nuxt-auth-state='))).toMatch(/; Secure/i)
  })

  it('uses the forwarded protocol in the OAuth redirect URI', async () => {
    const response = await fetch('/auth/google', {
      redirect: 'manual',
      headers: { 'x-forwarded-proto': 'https' },
    })
    const location = new URL(response.headers.get('location')!)

    expect(location.searchParams.get('redirect_uri')).toMatch(/^https:\/\/[^/]+\/auth\/google$/)
  })

  it('ignores the forwarded host in the OAuth redirect URI by default', async () => {
    const response = await fetch('/auth/google', {
      redirect: 'manual',
      headers: { 'x-forwarded-proto': 'https', 'x-forwarded-host': 'auth.example.com' },
    })
    const redirectUri = new URL(response.headers.get('location')!).searchParams.get('redirect_uri')

    expect(redirectUri).not.toContain('auth.example.com')
    expect(redirectUri).toMatch(/^https:\/\/[^/]+\/auth\/google$/)
  })

  it('rejects OAuth callbacks without matching browser state', async () => {
    const response = await $fetch<{ success: boolean, error: string }>('/auth/google', {
      query: {
        code: 'attacker-code',
        state: 'attacker-state',
      },
    })

    expect(response).toEqual({
      success: false,
      error: 'Google login failed: state mismatch',
    })
  })

  it('rejects OAuth callbacks without state when the browser holds no state', async () => {
    const response = await $fetch<{ success: boolean, error: string }>('/auth/google', {
      query: {
        code: 'attacker-code',
      },
    })

    expect(response).toEqual({
      success: false,
      error: 'Google login failed: state mismatch',
    })
  })
})
