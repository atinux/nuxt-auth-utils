import type { RequestEvent } from 'nuxt/server'
import { defineEventHandler, getQuery, sendRedirect, useRuntimeConfig } from 'nuxt/server'
import { $fetch } from 'ofetch'
import { defu } from 'defu'
import { withQuery } from 'ufo'
import {
  getOAuthRedirectURL,
  handleAccessTokenErrorResponse,
  handleInvalidState,
  handleMissingConfiguration,
  handleState,
  requestAccessToken,
} from '../utils'
import type { OAuthConfig } from '#auth-utils'

export interface LiveChatTokens {
  access_token: string
  account_id: string
  expires_in: number
  organization_id: string
  refresh_token: string
  scope: string
  token_type: string
}

export interface LiveChatUser {
  account_id: string
  name: string
  email: string
  email_verified: boolean
  default_product: string | null
  default_organization_id: string | null
  avatar_url: string | null
  time_zone: string
  roles?: {
    role_id: string
    product: string
    role: string
    type: string
    predefined: boolean
  }[]
  updated_at: string
  created_at: string
  properties?: Record<string, unknown>
}

export interface LiveChatConfig {
  /**
   * LiveChat OAuth Client ID
   * @default process.env.NUXT_LIVECHAT_CLIENT_ID
   */
  clientId?: string

  /**
   * LiveChat OAuth Client Secret
   * @default process.env.NUXT_LIVECHAT_CLIENT_SECRET
   */
  clientSecret?: string

  /**
   * Redirect URL to to allow overriding for situations like prod failing to determine public hostname
   * @default process.env.NUXT_OAUTH_LIVECHAT_REDIRECT_URL or current URL
   */
  redirectURL?: string

  /**
   * LiveChat OAuth Authorization URL
   * @default 'https://accounts.livechat.com
   */
  authorizationURL?: string

  /**
   * LiveChat OAuth Token URL
   * @default 'https://accounts.livechat.com/v2/token
   */
  tokenURL?: string

  /**
   * LiveChat User URL
   * @default 'https://accounts.livechat.com/v2/accounts/me
   */
  userURL?: string

  /**
   * LiveChat OAuth Scope. If not provided, the default scope from LiveChat will be used.
   * @example ['accounts--my:ro', 'chats--my:ro']
   */
  scope?: string[]

  /**
   * Extra authorization parameters to provide to the authorization URL
   * @see https://platform.text.com/docs/authorization/authorization-in-practice
   */
  authorizationParams?: Record<string, string>
}

export function defineOAuthLiveChatEventHandler({
  config: userConfig,
  onSuccess,
  onError,
}: OAuthConfig<LiveChatConfig>) {
  return defineEventHandler(async (event: RequestEvent) => {
    const config = defu(userConfig, useRuntimeConfig().oauth?.livechat, {
      authorizationURL: 'https://accounts.livechat.com',
      tokenURL: 'https://accounts.livechat.com/v2/token',
      userURL: 'https://accounts.livechat.com/v2/accounts/me',
      authorizationParams: {},
    }) as LiveChatConfig

    if (!config.clientId || !config.clientSecret) {
      return handleMissingConfiguration(
        event,
        'livechat',
        ['clientId', 'clientSecret'],
        onError,
      )
    }

    const query = getQuery<{ code?: string, error?: string, state?: string }>(event)

    if (query.error) {
      return handleAccessTokenErrorResponse(event, 'livechat', query, onError)
    }

    const redirectURL = config.redirectURL || getOAuthRedirectURL(event)
    const state = await handleState(event)

    if (!query.code) {
      return sendRedirect(
        event,
        withQuery(config.authorizationURL!, {
          client_id: config.clientId,
          redirect_uri: redirectURL,
          response_type: 'code',
          scope: config.scope?.length ? config.scope.join(' ') : undefined,
          ...config.authorizationParams,
          state,
        }),
      )
    }

    if (!state || query.state !== state) {
      return handleInvalidState(event, 'livechat', onError)
    }

    const tokens = await requestAccessToken(config.tokenURL!, {
      params: {
        grant_type: 'authorization_code',
        code: query.code,
        client_id: config.clientId,
        client_secret: config.clientSecret,
        redirect_uri: redirectURL,
      },
    }).catch((error) => {
      return { error }
    })

    if (tokens.error) {
      return handleAccessTokenErrorResponse(event, 'livechat', tokens, onError)
    }

    const user = await $fetch<LiveChatUser>(config.userURL!, {
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
      },
    })

    return onSuccess(event, {
      tokens,
      user,
    })
  })
}
