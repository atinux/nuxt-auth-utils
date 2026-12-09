import type { RequestEvent } from 'nuxt/server'
import { defineEventHandler, getQuery, sendRedirect, useRuntimeConfig } from 'nuxt/server'
import { $fetch } from 'ofetch'
import { withQuery } from 'ufo'
import { defu } from 'defu'
import { handleMissingConfiguration, handleAccessTokenErrorResponse, getOAuthRedirectURL, handleInvalidState, handleState, requestAccessToken } from '../utils'
import type { OAuthConfig } from '#auth-utils'

export interface OAuthXSUAAConfig {
  /**
   * XSUAA OAuth Client ID
   * @default process.env.NUXT_OAUTH_XSUAA_CLIENT_ID
   */
  clientId?: string
  /**
   * XSUAA OAuth Client Secret
   * @default process.env.NUXT_OAUTH_XSUAA_CLIENT_SECRET
   */
  clientSecret?: string
  /**
   * XSUAA OAuth Issuer
   * @default process.env.NUXT_OAUTH_XSUAA_DOMAIN
   */
  domain?: string
  /**
   * XSUAA OAuth Scope
   * @default []
   * @see https://sap.github.io/cloud-sdk/docs/java/guides/cloud-foundry-xsuaa-service
   * @example ['openid']
   */
  scope?: string[]
  /**
   * Redirect URL to to allow overriding for situations like prod failing to determine public hostname
   * @default process.env.NUXT_OAUTH_XSUAA_REDIRECT_URL or current URL
   */
  redirectURL?: string
}

export function defineOAuthXSUAAEventHandler({ config: userConfig, onSuccess, onError }: OAuthConfig<OAuthXSUAAConfig>) {
  return defineEventHandler(async (event: RequestEvent) => {
    const config = defu(userConfig, useRuntimeConfig().oauth?.xsuaa) as OAuthXSUAAConfig

    const query = getQuery<{ code?: string, error?: string, state?: string }>(event)

    if (!config.clientId || !config.clientSecret || !config.domain) {
      return handleMissingConfiguration(event, 'xsuaa', ['clientId', 'clientSecret', 'domain'], onError)
    }

    if (query.error) {
      return handleAccessTokenErrorResponse(event, 'xsuaa', query, onError)
    }
    const authorizationURL = `https://${config.domain}/oauth/authorize`
    const tokenURL = `https://${config.domain}/oauth/token`

    const redirectURL = config.redirectURL || getOAuthRedirectURL(event)
    const state = await handleState(event)

    if (!query.code) {
      config.scope = config.scope || []
      // Redirect to XSUAA Oauth page
      return sendRedirect(
        event,
        withQuery(authorizationURL as string, {
          response_type: 'code',
          client_id: config.clientId,
          redirect_uri: redirectURL,
          scope: config.scope.join(' '),
          state,
        }),
      )
    }

    if (!state || query.state !== state) {
      return handleInvalidState(event, 'xsuaa', onError)
    }

    const tokens = await requestAccessToken(tokenURL as string, {
      body: {
        grant_type: 'authorization_code',
        client_id: config.clientId,
        client_secret: config.clientSecret,
        redirect_uri: redirectURL,
        code: query.code,
      },
    })

    if (tokens.error) {
      return handleAccessTokenErrorResponse(event, 'xsuaa', tokens, onError)
    }

    const tokenType = tokens.token_type
    const accessToken = tokens.access_token

    // TODO: improve typing
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const user: any = await $fetch(`https://${config.domain}/userinfo`, {
      headers: {
        Authorization: `${tokenType} ${accessToken}`,
      },
    })

    return onSuccess(event, {
      tokens,
      user,
    })
  })
}
