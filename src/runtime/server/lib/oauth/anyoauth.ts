import type { RequestEvent } from 'nuxt/server'
import { defineEventHandler, createError, getQuery, sendRedirect, useRuntimeConfig } from 'nuxt/server'
import { $fetch } from 'ofetch'
import { withQuery } from 'ufo'
import { defu } from 'defu'
import { handleAccessTokenErrorResponse, handleInvalidState, handleMissingConfiguration, getOAuthRedirectURL, requestAccessToken, handlePkceVerifier, handleState } from '../utils'
import type { OAuthConfig } from '#auth-utils'

export type AnyOAuthProvider = 'google' | 'github' | 'email'

export interface OAuthAnyOAuthConfig {
  /**
   * AnyOAuth Client ID
   * @default process.env.NUXT_OAUTH_ANYOAUTH_CLIENT_ID
   */
  clientId?: string

  /**
   * AnyOAuth Client Secret
   * @default process.env.NUXT_OAUTH_ANYOAUTH_CLIENT_SECRET
   */
  clientSecret?: string

  /**
   * Sign-in provider to use
   * @default 'google'
   */
  provider?: AnyOAuthProvider

  /**
   * AnyOAuth OAuth Scope
   * @example ['profile']
   */
  scope?: string[]

  /**
   * AnyOAuth Authorization URL
   * @see https://anyoauth.com/docs/
   * @default 'https://api.anyoauth.com/authorize'
   */
  authorizationURL?: string

  /**
   * AnyOAuth Token URL
   * @see https://anyoauth.com/docs/
   * @default 'https://api.anyoauth.com/v1/token'
   */
  tokenURL?: string

  /**
   * AnyOAuth Profile URL
   * @see https://anyoauth.com/docs/
   * @default 'https://api.anyoauth.com/v1/profile'
   */
  userURL?: string

  /**
   * Extra authorization parameters to provide to the authorization URL
   * @example { prompt: 'select_account' }
   */
  authorizationParams?: Record<string, string>

  /**
   * Redirect URL to allow overriding for situations like prod failing to determine public hostname
   * @default process.env.NUXT_OAUTH_ANYOAUTH_REDIRECT_URL or current URL
   */
  redirectURL?: string
}

export interface AnyOAuthUser {
  subject: string
  provider: AnyOAuthProvider
  providerSubject?: string
  name: string | null
  username: string | null
  email: string | null
  emailVerified: boolean
  avatarUrl: string | null
}

export interface AnyOAuthTokens {
  access_token: string
  token_type: string
  expires_in: number
  scope: string
}

const ANYOAUTH_PROVIDERS: AnyOAuthProvider[] = ['google', 'github', 'email']

export function defineOAuthAnyOAuthEventHandler({ config: userConfig, onSuccess, onError }: OAuthConfig<OAuthAnyOAuthConfig, { user: AnyOAuthUser, tokens: AnyOAuthTokens }>) {
  return defineEventHandler(async (event: RequestEvent) => {
    const config = defu(userConfig, useRuntimeConfig().oauth?.anyoauth, {
      provider: 'google',
      authorizationURL: 'https://api.anyoauth.com/authorize',
      tokenURL: 'https://api.anyoauth.com/v1/token',
      userURL: 'https://api.anyoauth.com/v1/profile',
      authorizationParams: {},
    }) as OAuthAnyOAuthConfig
    const query = getQuery<{ code?: string, error?: string, state?: string }>(event)

    if (!config.clientId || !config.clientSecret) {
      return handleMissingConfiguration(event, 'anyoauth', ['clientId', 'clientSecret'], onError)
    }

    if (!ANYOAUTH_PROVIDERS.includes(config.provider as AnyOAuthProvider)) {
      const error = createError({
        status: 500,
        message: `AnyOAuth login failed: unsupported provider "${config.provider}"`,
      })
      if (!onError) throw error
      return onError(event, error)
    }

    if (query.error) {
      return handleAccessTokenErrorResponse(event, 'anyoauth', query, onError)
    }

    // Create pkce verifier and state
    const verifier = await handlePkceVerifier(event)
    const state = await handleState(event)

    const redirectURL = config.redirectURL || getOAuthRedirectURL(event)

    if (!query.code) {
      const scope = config.scope?.join(' ').trim()

      // Redirect to AnyOAuth
      return sendRedirect(
        event,
        withQuery(config.authorizationURL as string, {
          ...config.authorizationParams,
          response_type: 'code',
          client_id: config.clientId,
          redirect_uri: redirectURL,
          provider: config.provider as AnyOAuthProvider,
          ...(scope ? { scope } : {}),
          state,
          code_challenge: verifier.code_challenge,
          code_challenge_method: verifier.code_challenge_method,
        }),
      )
    }

    if (!state || query.state !== state) {
      return handleInvalidState(event, 'anyoauth', onError)
    }

    const tokens = await requestAccessToken(config.tokenURL as string, {
      headers: {
        'Content-Type': 'application/json',
      },
      body: {
        grant_type: 'authorization_code',
        client_id: config.clientId,
        client_secret: config.clientSecret,
        code: query.code,
        redirect_uri: redirectURL,
        code_verifier: verifier.code_verifier,
      },
    })

    if (tokens.error) {
      return handleAccessTokenErrorResponse(event, 'anyoauth', tokens, onError)
    }

    let profile: Partial<AnyOAuthUser> | null | undefined
    try {
      profile = await $fetch<AnyOAuthUser>(config.userURL as string, {
        headers: {
          Authorization: `Bearer ${tokens.access_token}`,
          Accept: 'application/json',
        },
      })
    }
    catch (cause) {
      const status = typeof cause === 'object' && cause !== null && 'status' in cause && typeof cause.status === 'number'
        ? cause.status
        : 500
      const error = createError({
        status,
        message: 'AnyOAuth login failed: Could not get AnyOAuth profile',
        data: { status, reason: cause instanceof Error ? cause.message : 'Unknown error' },
      })
      if (!onError) throw error
      return onError(event, error)
    }

    if (!profile || typeof profile.subject !== 'string' || !profile.subject.trim()) {
      const error = createError({
        status: 500,
        message: 'AnyOAuth login failed: Profile is missing a subject',
      })
      if (!onError) throw error
      return onError(event, error)
    }

    return onSuccess(event, {
      tokens,
      user: profile as AnyOAuthUser,
    })
  })
}
