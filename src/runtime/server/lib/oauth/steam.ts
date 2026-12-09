import type { RequestEvent } from 'nuxt/server'
import { defineEventHandler, createError, getQuery, sendRedirect, useRuntimeConfig } from 'nuxt/server'
import { $fetch } from 'ofetch'
import { withQuery, hasProtocol } from 'ufo'
import { defu } from 'defu'
import { handleInvalidState, handleMissingConfiguration, handleState } from '../utils'
import { getPublicRequestURL } from '../request-url'
import type { OAuthConfig } from '#auth-utils'

export interface OAuthSteamConfig {
  /**
   * Steam API Key
   * @default process.env.NUXT_OAUTH_STEAM_API_KEY
   * @see https://steamcommunity.com/dev
   */
  apiKey?: string

  /**
   * Steam Open ID OAuth Authorization URL
   * @default 'https://steamcommunity.com/openid/login'
   */
  authorizationURL?: string

  /**
   * Redirect URL to to allow overriding for situations like prod failing to determine public hostname
   * @default process.env.NUXT_OAUTH_STEAM_REDIRECT_URL or current URL
   */
  redirectURL?: string
}

/**
 * The URL Steam sends the user back to, which `openid.realm` must contain.
 *
 * An absolute `redirectURL` is used as is, so an app URL the module can't parse doesn't block a login that
 * configures its own callback.
 */
function getReturnURL(event: RequestEvent, redirectURL?: string): URL {
  if (redirectURL && hasProtocol(redirectURL)) {
    return new URL(redirectURL)
  }

  const requestURL = getPublicRequestURL(event)

  return new URL(redirectURL || requestURL.href, requestURL)
}

export function defineOAuthSteamEventHandler({ config: userConfig, onSuccess, onError }: OAuthConfig<OAuthSteamConfig>) {
  return defineEventHandler(async (event: RequestEvent) => {
    const config = defu(userConfig, useRuntimeConfig().oauth?.steam, {
      authorizationURL: 'https://steamcommunity.com/openid/login',
    }) as OAuthSteamConfig
    const query = getQuery<Record<string, string>>(event)

    if (!config.apiKey) {
      return handleMissingConfiguration(event, 'steam', ['apiKey'], onError)
    }

    // Steam sends the user back with `openid.mode=cancel` when they decline, or `openid.mode=error` on failure
    if (query['openid.mode'] === 'cancel' || query['openid.mode'] === 'error') {
      const error = createError({
        status: 401,
        message: `Steam login failed: ${query['openid.mode'] === 'cancel' ? 'Login cancelled.' : query['openid.error'] || 'Unknown error'}`,
        data: query,
      })
      if (!onError) throw error
      return onError(event, error)
    }

    const state = await handleState(event, { isCallback: Boolean(query['openid.claimed_id']) })
    if (!query['openid.claimed_id']) {
      // `openid.realm` must contain `openid.return_to`, so both follow the same URL
      const returnTo = getReturnURL(event, config.redirectURL)
      const redirectURL = withQuery(returnTo.href, { state })
      const realm = returnTo.origin
      const steamOpenIdParams = {
        'openid.ns': 'http://specs.openid.net/auth/2.0',
        'openid.mode': 'checkid_setup',
        'openid.return_to': redirectURL,
        'openid.realm': realm,
        'openid.identity': 'http://specs.openid.net/auth/2.0/identifier_select',
        'openid.claimed_id': 'http://specs.openid.net/auth/2.0/identifier_select',
      }
      // Redirect to Steam Oauth page
      return sendRedirect(event, withQuery(config.authorizationURL as string, steamOpenIdParams))
    }

    if (!state || query.state !== state) {
      return handleInvalidState(event, 'steam', onError)
    }

    if (!query['openid.signed']
      || !query['openid.sig']
    ) {
      const error = createError({
        status: 400,
        message: 'Steam login failed: Incomplete query.',
      })
      if (!onError) throw error
      return onError(event, error)
    }

    // Steam vouches for any assertion it signed, including one issued to another site, so the assertion
    // must be one Steam issued for this login: signed by Steam's endpoint, sent back to this callback with
    // this browser's state. The state cookie is single use, so a replayed assertion fails here too.
    const signedFields = query['openid.signed'].split(',')
    const expectedReturnTo = getReturnURL(event, config.redirectURL)
    const returnTo = URL.parse(query['openid.return_to'] || '')
    if (query['openid.mode'] !== 'id_res'
      || query['openid.op_endpoint'] !== config.authorizationURL
      || query['openid.identity'] !== query['openid.claimed_id']
      || ['op_endpoint', 'claimed_id', 'identity', 'return_to', 'response_nonce'].some(field => !signedFields.includes(field))
      || returnTo?.origin !== expectedReturnTo.origin
      || returnTo.pathname !== expectedReturnTo.pathname
      || returnTo.searchParams.get('state') !== state
    ) {
      const error = createError({
        status: 401,
        message: 'Steam login failed: The assertion was not issued for this login.',
      })
      if (!onError) throw error
      return onError(event, error)
    }

    const openIdCheck: Record<string, string> = {
      'openid.ns': 'http://specs.openid.net/auth/2.0',
      'openid.mode': 'check_authentication',
      'openid.signed': query['openid.signed'],
      'openid.sig': query['openid.sig'],
    }

    for (const signed of query['openid.signed'].split(',')) {
      if (!query[`openid.${signed}`]) {
        const error = createError({
          status: 400,
          message: 'Steam login failed: Incomplete query.',
        })
        if (!onError) throw error
        return onError(event, error)
      }
      openIdCheck[`openid.${signed}`] = query[`openid.${signed}`] as string
    }

    const auth_validation: string = await $fetch(withQuery(config?.authorizationURL as string, openIdCheck))

    const validRegex = /is_valid:true/
    const valid = validRegex.test(auth_validation)

    if (!valid) {
      const error = createError({
        status: 401,
        message: 'Steam login failed: Claimed identity is invalid.',
      })
      if (!onError) throw error
      return onError(event, error)
    }

    const idRegex = /^https?:\/\/steamcommunity\.com\/openid\/id\/(\d+)$/
    const steamIdCheck = idRegex.exec(query['openid.claimed_id'])

    const steamId = steamIdCheck?.[1]
    if (!steamId) {
      const error = createError({
        status: 401,
        message: 'Steam login failed: Claimed identity is invalid.',
      })
      if (!onError) throw error
      return onError(event, error)
    }

    // TODO: improve typing
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const user: any = await $fetch(withQuery('https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v2/', {
      key: config.apiKey,
      steamids: steamId,
    }))

    return onSuccess(event, {
      user: user.response.players[0],
      tokens: null,
    })
  })
}
