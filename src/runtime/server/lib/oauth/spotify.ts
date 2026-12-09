import type { RequestEvent } from 'nuxt/server'
import { defineEventHandler, getQuery, sendRedirect, useRuntimeConfig } from 'nuxt/server'
import { $fetch } from 'ofetch'
import { withQuery } from 'ufo'
import { defu } from 'defu'
import { handleMissingConfiguration, handleAccessTokenErrorResponse, getOAuthRedirectURL, handleInvalidState, handleState, requestAccessToken } from '../utils'
import type { OAuthConfig } from '#auth-utils'

export interface OAuthSpotifyConfig {
  /**
   * Spotify OAuth Client ID
   * @default process.env.NUXT_OAUTH_SPOTIFY_CLIENT_ID
   */
  clientId?: string
  /**
   * Spotify OAuth Client Secret
   * @default process.env.NUXT_OAUTH_SPOTIFY_CLIENT_SECRET
   */
  clientSecret?: string
  /**
   * Spotify OAuth Scope
   * @default []
   * @see https://developer.spotify.com/documentation/web-api/concepts/scopes
   * @example ['playlist-read-private']
   */
  scope?: string[]
  /**
   * Require email from user, adds the ['user-read-email'] scope if not present
   *
   * Spotify doesn't return the email to Development Mode apps created since February 11, 2026, nor to existing ones since March 9, 2026. Extended Quota Mode apps still receive it.
   * @default false
   * @see https://developer.spotify.com/documentation/web-api/tutorials/february-2026-migration-guide
   */
  emailRequired?: boolean

  /**
   * Spotify OAuth Authorization URL
   * @default 'https://accounts.spotify.com/authorize'
   */
  authorizationURL?: string

  /**
   * Spotify OAuth Token URL
   * @default 'https://accounts.spotify.com/api/token'
   */
  tokenURL?: string

  /**
   * Extra authorization parameters to provide to the authorization URL
   * @see 'https://developer.spotify.com/documentation/web-api/tutorials/code-flow'
   * @example { show_dialog: 'true' }
   */
  authorizationParams?: Record<string, string>
  /**
   * Redirect URL to to allow overriding for situations like prod failing to determine public hostname
   * @default process.env.NUXT_OAUTH_SPOTIFY_REDIRECT_URL or current URL
   */
  redirectURL?: string
}

interface SpotifyUser {
  /** Stable identifier, recommended by Spotify for account linking instead of `id` */
  account_id: string
  display_name: string | null
  external_urls: {
    spotify: string
  }
  href: string
  id: string
  images: {
    url: string
    height: number | null
    width: number | null
  }[]
  type: string
  uri: string
  /** @deprecated Only returned to Extended Quota Mode apps since February 2026 */
  country?: string
  /** @deprecated Only returned to Extended Quota Mode apps since February 2026 */
  email?: string
  /** @deprecated Only returned to Extended Quota Mode apps since February 2026 */
  explicit_content?: {
    filter_enabled: boolean
    filter_locked: boolean
  }
  /** @deprecated Only returned to Extended Quota Mode apps since February 2026 */
  followers?: {
    href: string | null
    total: number
  }
  /** @deprecated Only returned to Extended Quota Mode apps since February 2026 */
  product?: string
}

interface SpotifyTokens {
  access_token: string
  token_type: string
  scope: string
  expires_in: number
  refresh_token: string
}

export function defineOAuthSpotifyEventHandler({ config: userConfig, onSuccess, onError }: OAuthConfig<OAuthSpotifyConfig, { user: SpotifyUser, tokens: SpotifyTokens }>) {
  return defineEventHandler(async (event: RequestEvent) => {
    const config = defu(userConfig, useRuntimeConfig().oauth?.spotify, {
      authorizationURL: 'https://accounts.spotify.com/authorize',
      tokenURL: 'https://accounts.spotify.com/api/token',
      authorizationParams: {},
    }) as OAuthSpotifyConfig
    const query = getQuery<{ code?: string, error?: string, state?: string }>(event)

    if (!config.clientId || !config.clientSecret) {
      return handleMissingConfiguration(event, 'spotify', ['clientId', 'clientSecret'], onError)
    }

    if (query.error) {
      return handleAccessTokenErrorResponse(event, 'spotify', query, onError)
    }

    const redirectURL = config.redirectURL || getOAuthRedirectURL(event)
    const state = await handleState(event)

    if (!query.code) {
      config.scope = config.scope || []
      if (config.emailRequired && !config.scope.includes('user-read-email')) {
        config.scope.push('user-read-email')
      }
      // Redirect to Spotify Oauth page
      return sendRedirect(
        event,
        withQuery(config.authorizationURL as string, {
          response_type: 'code',
          client_id: config.clientId,
          redirect_uri: redirectURL,
          scope: config.scope.join(' '),
          ...config.authorizationParams,
          state,
        }),
      )
    }

    if (!state || query.state !== state) {
      return handleInvalidState(event, 'spotify', onError)
    }

    const tokens = await requestAccessToken(config.tokenURL as string, {
      headers: {
        Authorization: `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString('base64')}`,
      },
      body: {
        client_id: config.clientId,
        grant_type: 'authorization_code',
        redirect_uri: redirectURL,
        code: query.code,
      },
    })

    if (tokens.error) {
      return handleAccessTokenErrorResponse(event, 'spotify', tokens, onError)
    }

    const accessToken = tokens.access_token

    const user = await $fetch<SpotifyUser>('https://api.spotify.com/v1/me', {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
    })

    return onSuccess(event, {
      tokens,
      user,
    })
  })
}
