import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it, expect } from 'vitest'
import { setup, $fetch, fetch, useTestContext } from '@nuxt/test-utils'

const SESSION_COOKIE = 'nuxt-auth-session'

function getCookie(response: Response, name: string) {
  return response.headers.getSetCookie()
    .map(cookie => cookie.split(';')[0]!)
    .findLast(cookie => cookie.startsWith(`${name}=`))
}

describe('serverUtilsOnly: true', async () => {
  await setup({
    rootDir: fileURLToPath(new URL('./fixtures/server-utils-only', import.meta.url)),
    nuxtConfig: {
      runtimeConfig: {
        appSecret: 'a-test-app-secret-with-at-least-32-characters',
      },
    },
  })

  it('does not register the session routes', async () => {
    for (const method of ['GET', 'DELETE']) {
      const response = await fetch('/api/_auth/session', { method, headers: { accept: 'application/json' } })
      expect(response.status, method).toBe(404)
    }
  })

  it('does not register the composables, the component and the session plugins', () => {
    const { nuxt } = useTestContext()
    const buildDir = nuxt!.options.buildDir
    const imports = readFileSync(join(buildDir, 'types/imports.d.ts'), 'utf8')
    const components = readFileSync(join(buildDir, 'components.d.ts'), 'utf8')

    expect(imports).not.toContain('useUserSession')
    expect(imports).not.toContain('useWebAuthn')
    expect(components).not.toContain('AuthState')
    expect(nuxt!.options.plugins.map(plugin => typeof plugin === 'string' ? plugin : plugin.src))
      .not.toContainEqual(expect.stringMatching(/runtime\/app\/plugins\/session\.(?:server|client)/))
  })

  it('keeps the server session helpers', async () => {
    const anonymous = await fetch('/api/me', { headers: { accept: 'application/json' } })
    expect(anonymous.status).toBe(401)

    const login = await fetch('/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ operation: 'set' }),
    })
    const cookie = getCookie(login, SESSION_COOKIE)!
    expect(cookie).toBeDefined()

    const me = await $fetch<{ user: unknown, session: { id: string } }>('/api/me', { headers: { cookie } })
    expect(me).toEqual({ user: { name: 'app' }, session: { user: { name: 'app' }, id: expect.any(String) } })

    const logout = await fetch('/session', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ operation: 'clear' }),
    })
    expect(await logout.json()).toEqual({ cleared: true })
    expect(logout.headers.getSetCookie().find(c => c.startsWith(`${SESSION_COOKIE}=`))).toMatch(/Max-Age=0/i)
    expect(await $fetch('/api/cleared-sessions')).toContain(me.session.id)
  })

  it('keeps the WebAuthn server helpers', async () => {
    const { creationOptions, attemptId } = await $fetch<{ creationOptions: { user: { name: string } }, attemptId: string }>('/webauthn/register', {
      method: 'POST',
      body: { verify: false, user: { userName: 'app' } },
    })
    expect(creationOptions.user.name).toBe('app')
    expect(attemptId).toMatch(/^[\w-]{43}$/)
  })
})
