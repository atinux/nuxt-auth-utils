import type { RequestEvent } from 'nuxt/server'
import { createError, defineEventHandler, deleteCookie, getCookie, getQuery, sendRedirect, setCookie, useRuntimeConfig } from 'nuxt/server'
import { withQuery } from 'ufo'
import { defu } from 'defu'
import { $fetch } from 'ofetch'
import { getOAuthRedirectURL, handleAccessTokenErrorResponse, handleInvalidState, handleState, isOAuthCookieSecure, requestAccessToken } from '../utils'
import type { OAuthConfig } from '#auth-utils'

export interface OAuthMastodonConfig {
  /**
   * The instance domain to authenticate against, e.g. `mastodon.social`.
   *
   * Unlike most OAuth providers, a Mastodon account lives on a single instance and there is no
   * shared authorization server, so the instance must be known before the flow can start. When set,
   * only this instance is accepted. If not set, it can be provided at runtime as an `instance` query
   * parameter on the initial request
   * (e.g. `/auth/mastodon?instance=mastodon.social`). A full handle such as `@user@mastodon.social`
   * or `user@mastodon.social` is also accepted, only the domain part is used.
   * @default process.env.NUXT_OAUTH_MASTODON_INSTANCE
   * @example 'mastodon.social'
   */
  instance?: string
  /**
   * The name of the application shown to users on the instance's authorization screen.
   *
   * Mastodon has no concept of a pre-registered, shared client id: an application must be
   * registered against every instance it authenticates users on (`POST /api/v1/apps`). This is
   * that application's display name.
   * @default 'Nuxt Auth Utils'
   */
  clientName?: string
  /**
   * Mastodon OAuth Scope.
   * @default ['read']
   * @see https://docs.joinmastodon.org/api/oauth-scopes/
   * @example ['read', 'read:accounts']
   */
  scope?: string[]
  /**
   * Redirect URL to allow overriding for situations like prod failing to determine public hostname
   * @default process.env.NUXT_OAUTH_MASTODON_REDIRECT_URL or current URL
   */
  redirectURL?: string
}

// https://docs.joinmastodon.org/entities/Account/
export interface OAuthMastodonUser {
  id: string
  username: string
  /**
   * Always `username@instance`, where `instance` is the domain the login ran against, so it identifies
   * the user across instances. Mastodon's API returns the bare username for your own account, and the
   * domain is never taken from the instance's response, since any server can claim to be any account.
   * Use `acct`, not `id`, to identify users: `id` is only unique within one instance.
   */
  acct: string
  display_name: string
  url: string
  avatar: string
  [key: string]: unknown
}

interface MastodonTokens {
  access_token: string
  token_type: string
  scope: string
  created_at: number
}

interface MastodonApp {
  client_id: string
  client_secret: string
}

/** What we persist about an in-progress flow so the callback needs nothing beyond this cookie. */
interface MastodonFlowState {
  instance: string
  clientId: string
  clientSecret: string
}

const FLOW_COOKIE_NAME = 'nuxt-auth-mastodon-flow'

// Registered apps, keyed by instance + redirect URL since Mastodon requires an exact redirect_uri
// match against what was registered. This is a best-effort optimization only, to skip a redundant
// `POST /api/v1/apps` call when the same worker recently registered the same app: the callback itself
// never depends on this cache (see FLOW_COOKIE_NAME), so a miss here just costs one extra registration
// call, it can't break a login the way relying on it for the callback would in a multi-worker/serverless
// deployment.
const appRegistry = new Map<string, MastodonApp>()
// In-flight registration promises, so two concurrent first logins to the same instance await the same
// registration instead of registering two separate apps (the second `set()` would otherwise silently
// invalidate the `client_secret` the first request is about to use).
const pendingRegistrations = new Map<string, Promise<MastodonApp>>()
// Arbitrary cap on distinct instances we'll register apps for, since `instance` is caller-controlled
// input: without a bound, a stream of made-up instance domains would grow this map forever.
const MAX_REGISTERED_INSTANCES = 1000

function appRegistryKey(instance: string, redirectURL: string): string {
  return `${instance}::${redirectURL}`
}

/**
 * Accepts a bare instance domain (`mastodon.social`) or a full handle (`@user@mastodon.social` or
 * `user@mastodon.social`) and returns the instance domain.
 */
function resolveInstanceDomain(input: string): string {
  const withoutProtocol = input.replace(/^https?:\/\//, '').replace(/\/.*$/, '')
  const withoutLeadingAt = withoutProtocol.replace(/^@/, '')
  const domain = withoutLeadingAt.includes('@') ? withoutLeadingAt.split('@').pop()! : withoutLeadingAt
  // Normalize like `fetch` will (lowercase, punycode, canonical IPv4) so the checks below see the real host
  try {
    return new URL(`https://${domain}`).hostname
  }
  catch {
    return domain
  }
}

// `instance` is user-controlled, so we register applications and exchange tokens only against domains
// that look like public internet hostnames: this blocks the obvious SSRF vectors (loopback, private,
// link-local ranges, and bare IPs). It relies on the hostname string alone and does not resolve DNS, so
// a domain that only resolves to a private address at request time is not caught here.
function isPubliclyAddressableInstance(instance: string): boolean {
  if (!instance || /\s/.test(instance) || instance.endsWith('.')) return false
  // Compare with the hostname `fetch` would actually use, so `#`, `?`, ports, credentials and
  // alternative IP notations (`2130706433`, `0x7f.1`) can't smuggle in a different host
  try {
    if (new URL(`https://${instance}`).hostname !== instance) return false
  }
  catch {
    return false
  }
  if (instance === 'localhost' || instance.endsWith('.localhost') || instance.endsWith('.local')) return false
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(instance)) return false // bare IPv4
  if (instance.includes(':')) return false // bare IPv6 or a stray port
  return true
}

async function registerApp(instance: string, redirectURL: string, scope: string, clientName: string): Promise<MastodonApp> {
  const app = await $fetch<{ client_id: string, client_secret: string }>(`https://${instance}/api/v1/apps`, {
    method: 'POST',
    body: {
      client_name: clientName,
      redirect_uris: redirectURL,
      scopes: scope,
    },
  })

  return { client_id: app.client_id, client_secret: app.client_secret }
}

async function getOrRegisterApp(instance: string, redirectURL: string, scope: string, clientName: string): Promise<MastodonApp> {
  const key = appRegistryKey(instance, redirectURL)
  const cached = appRegistry.get(key)
  if (cached) return cached

  const pending = pendingRegistrations.get(key)
  if (pending) return pending

  const registration = registerApp(instance, redirectURL, scope, clientName)
    .then((app) => {
      if (appRegistry.size >= MAX_REGISTERED_INSTANCES && !appRegistry.has(key)) {
        const oldestKey = appRegistry.keys().next().value
        if (oldestKey) appRegistry.delete(oldestKey)
      }
      appRegistry.set(key, app)
      return app
    })
    .finally(() => {
      pendingRegistrations.delete(key)
    })

  pendingRegistrations.set(key, registration)
  return registration
}

export function defineOAuthMastodonEventHandler<TUser = OAuthMastodonUser>({ config: userConfig, onSuccess, onError }: OAuthConfig<OAuthMastodonConfig, { user: TUser, tokens: MastodonTokens }>) {
  return defineEventHandler(async (event: RequestEvent) => {
    // Merge into a fresh object each request instead of reassigning `userConfig`: defu concatenates
    // arrays, so reusing the same reference across requests would grow `scope` by one 'read' every time.
    // The default `scope` is applied manually (not through defu) for the same reason: defu concatenates
    // array values instead of letting a configured scope replace it, so `['read:accounts']` would
    // otherwise silently end up merged with the default into `['read:accounts', 'read']`.
    const config: OAuthMastodonConfig = defu({}, userConfig, useRuntimeConfig().oauth?.mastodon, {
      clientName: 'Nuxt Auth Utils',
    })
    config.scope ||= ['read']

    const query = getQuery<{ code?: string, error?: string, state?: string, instance?: string }>(event)

    if (query.error) {
      const error = createError({
        status: 401,
        message: `Mastodon login failed: ${query.error || 'Unknown error'}`,
        data: query,
      })
      if (!onError) throw error
      return onError(event, error)
    }

    const redirectURL = config.redirectURL || getOAuthRedirectURL(event)
    const state = await handleState(event)
    const scope = (config.scope || ['read']).join(' ')

    if (!query.code) {
      const rawInstance = config.instance || query.instance?.toString()
      if (!rawInstance) {
        const error = createError({
          status: 400,
          message: 'Mastodon login failed: missing instance. Provide it via the `instance` query parameter (e.g. `/auth/mastodon?instance=mastodon.social`), a full handle (`@user@mastodon.social`), or the `instance` config/`NUXT_OAUTH_MASTODON_INSTANCE` env variable.',
        })
        if (!onError) throw error
        return onError(event, error)
      }

      const instance = resolveInstanceDomain(rawInstance)

      if (!isPubliclyAddressableInstance(instance)) {
        const error = createError({
          status: 400,
          message: `Mastodon login failed: "${instance}" is not a valid instance domain.`,
        })
        if (!onError) throw error
        return onError(event, error)
      }

      let app: MastodonApp
      try {
        app = await getOrRegisterApp(instance, redirectURL, scope, config.clientName || 'Nuxt Auth Utils')
      }
      catch {
        const error = createError({
          status: 500,
          message: `Mastodon login failed: could not register the application with instance "${instance}". Make sure it is a reachable Mastodon (or compatible) server.`,
        })
        if (!onError) throw error
        return onError(event, error)
      }

      // Mastodon doesn't echo the instance back on the callback, and the app credentials it issued are
      // per instance+redirect URL, so instead of relying on server memory (which the callback may not
      // share with whatever registered the app, in multi-worker/serverless deployments) we persist what
      // the callback needs in a cookie, same pattern as the Bluesky provider's StateStore. The
      // client_secret ends up in this httpOnly/secure/10-min cookie; a leak only lets someone register
      // apps under this instance, it isn't a path to any user's data.
      const flowState: MastodonFlowState = { instance, clientId: app.client_id, clientSecret: app.client_secret }
      setCookie(event, FLOW_COOKIE_NAME, btoa(JSON.stringify(flowState)), {
        httpOnly: true,
        secure: isOAuthCookieSecure(),
        sameSite: 'lax',
        maxAge: 60 * 10,
        path: '/',
      })

      return sendRedirect(event, withQuery(`https://${instance}/oauth/authorize`, {
        client_id: app.client_id,
        redirect_uri: redirectURL,
        response_type: 'code',
        scope,
        state,
      }))
    }

    if (!state || query.state !== state) {
      return handleInvalidState(event, 'mastodon', onError)
    }

    const flowCookie = getCookie(event, FLOW_COOKIE_NAME)
    deleteCookie(event, FLOW_COOKIE_NAME, { path: '/' })

    let flowState: MastodonFlowState | undefined
    try {
      flowState = flowCookie ? JSON.parse(atob(flowCookie)) : undefined
    }
    catch {
      flowState = undefined
    }

    // The cookie is client-controlled, so re-check the instance before the server fetches it, and keep a
    // configured instance from being swapped for another one
    if (!flowState
      || !isPubliclyAddressableInstance(flowState.instance)
      || (config.instance && flowState.instance !== resolveInstanceDomain(config.instance))
    ) {
      const error = createError({
        status: 400,
        message: 'Mastodon login failed: could not recover the application credentials for this login (missing or invalid flow cookie, the flow may have taken too long or cookies are blocked).',
      })
      if (!onError) throw error
      return onError(event, error)
    }

    const { instance, clientId, clientSecret } = flowState

    const tokens = await requestAccessToken(`https://${instance}/oauth/token`, {
      body: {
        grant_type: 'authorization_code',
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectURL,
        code: query.code,
        scope,
      },
    })

    if (tokens.error) {
      return handleAccessTokenErrorResponse(event, 'mastodon', tokens, onError)
    }

    const account = await $fetch<OAuthMastodonUser>(`https://${instance}/api/v1/accounts/verify_credentials`, {
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
      },
    })

    // Mastodon returns the bare username as `acct` for the user's own account. Qualify it with the
    // instance we called, never a domain from the response: a malicious instance could otherwise return
    // `victim@mastodon.social` and sign in as anyone.
    const user = {
      ...account,
      acct: `${account.username}@${instance}`,
    } as TUser

    return onSuccess(event, {
      user,
      tokens,
    })
  })
}
