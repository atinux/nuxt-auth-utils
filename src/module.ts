import type { ScryptConfig } from '@adonisjs/hash/types'
import type { GenerateAuthenticationOptionsOpts, GenerateRegistrationOptionsOpts } from '@simplewebauthn/server'
import {
  addComponentsDir,
  addImports,
  addPlugin,
  addServerHandler,
  addServerImportsDir,
  addServerPlugin,
  createResolver,
  defineNuxtModule,
  getNitroVersion,
  logger,
} from '@nuxt/kit'
import { defu } from 'defu'
import type { SessionConfig } from 'nuxt/server'
import type { AtprotoProviderClientMetadata } from './runtime/types/atproto'
import type { OAuthRuntimeConfig } from './runtime/types/oauth-runtime-config'
import type { OAuthAnyOAuthConfig } from './runtime/server/lib/oauth/anyoauth'
import type { OAuthWorkOSConfig } from './runtime/server/lib/oauth/workos'
import { atprotoProviderDefaultClientMetadata, atprotoProviders, getClientMetadataFilename } from './runtime/utils/atproto'

export interface WebAuthnOptions {
  /**
   * Relying Party ID the passkeys are bound to.
   *
   * Set the registrable parent domain (such as `example.com`) to create and use passkeys across subdomains.
   * @default the request hostname
   */
  rpID?: string
  /**
   * Relying Party name shown by the authenticator when creating a passkey
   * @default the request hostname
   */
  rpName?: string
}

// Module options TypeScript interface definition
export interface ModuleOptions {
  /**
   * Enable WebAuthn (Passkeys)
   * @default false
   */
  webAuthn?: boolean | WebAuthnOptions
  /**
   * Enable atproto OAuth (Bluesky, etc.)
   * @default false
   */
  atproto?: boolean
  /**
   * Hash options used for password hashing
   */
  hash?: {
    /**
     * scrypt options used for password hashing
     */
    scrypt?: ScryptConfig
  }
  /**
   * Session load strategy
   * @default 'server-first'
   */
  loadStrategy?: 'server-first' | 'client-only' | 'none'
  /**
   * Only register the server utilities.
   *
   * Skips the `GET` and `DELETE` `/api/_auth/session` routes, the `useUserSession` and `useWebAuthn`
   * composables, the `<AuthState>` component and the session plugins (`loadStrategy` is ignored),
   * for apps that provide their own session endpoints and composables.
   * @default false
   */
  serverUtilsOnly?: boolean
}

declare module 'nuxt/schema' {
  interface RuntimeConfig {
    /**
     * Public origin of the app, an absolute `http` or `https` URL such as `https://example.com`.
     *
     * The module builds the OAuth callback URL, the atproto client metadata and the Steam `return_to` from
     * this origin and the path the request was served on, instead of the origin of the request. Set
     * `NUXT_APP_URL` to change it at runtime.
     */
    appURL: string
    /**
     * Whether the module reads `x-forwarded-host` from the request.
     *
     * The host decides where the provider sends the user back, and a client can set the header when the proxy
     * doesn't strip it, so the module ignores it by default. Set `NUXT_AUTH_TRUST_FORWARDED_HOST=true` when the
     * proxy rewrites `Host` to an internal address. Prefer `NUXT_APP_URL` to name the public origin.
     */
    auth: {
      trustForwardedHost: boolean
    }
    hash: {
      scrypt: ScryptConfig
    }
    /**
     * Session configuration, the session is sealed with a secret derived from `appSecret` (`NUXT_APP_SECRET`)
     */
    session: Omit<SessionConfig, 'password'>
    /**
     * WebAuthn settings, `rpID` and `rpName` are set from the `webAuthn` module option.
     *
     * Both can be overridden at runtime with `NUXT_WEBAUTHN_RP_ID` and `NUXT_WEBAUTHN_RP_NAME`.
     *
     * `register` and `authenticate` are merged into the options passed to
     * `generateRegistrationOptions()` and `generateAuthenticationOptions()`.
     */
    webauthn: {
      rpID: string
      rpName: string
      register: Partial<GenerateRegistrationOptionsOpts>
      authenticate: Partial<GenerateAuthenticationOptionsOpts>
    }
    /**
     * OAuth providers configuration, one key per provider (`github`, `google`, `keycloak`, ...).
     */
    oauth: OAuthRuntimeConfig
  }

  interface PublicRuntimeConfig {
    auth: {
      loadStrategy: 'server-first' | 'client-only' | 'none'
    }
  }
}

export default defineNuxtModule<ModuleOptions>({
  meta: {
    name: 'auth-utils',
    configKey: 'auth',
    compatibility: {
      nuxt: '>=4.6.0',
    },
  },
  // Default configuration options of the Nuxt module
  defaults: {
    webAuthn: false,
    atproto: false,
    hash: {
      scrypt: {},
    },
    loadStrategy: 'server-first',
    serverUtilsOnly: false,
  },
  async setup(options, nuxt) {
    const resolver = createResolver(import.meta.url)

    nuxt.options.alias['#auth-utils'] = resolver.resolve(
      './runtime/types/index',
    )

    const composables = [
      { name: 'useUserSession', from: resolver.resolve('./runtime/app/composables/session') },
    ]

    if (options.webAuthn) {
      composables.push({ name: 'useWebAuthn', from: resolver.resolve('./runtime/app/composables/webauthn') })
    }

    // App
    if (!options.serverUtilsOnly) {
      addComponentsDir({ path: resolver.resolve('./runtime/app/components') })
      addImports(composables)
      if (options.loadStrategy !== 'none') {
        addPlugin(resolver.resolve('./runtime/app/plugins/session.server'))
        addPlugin(resolver.resolve('./runtime/app/plugins/session.client'))
      }
    }
    // Server
    addServerPlugin(resolver.resolve('./runtime/server/plugins/oauth-hash'))
    addServerImportsDir(resolver.resolve('./runtime/server/lib/oauth'))
    // WebAuthn enabled
    if (options.webAuthn) {
      // Check if dependencies are installed
      const missingDeps: string[] = []
      // `useWebAuthn` is not registered with `serverUtilsOnly`, so the browser package is not needed
      const peerDeps = options.serverUtilsOnly ? ['@simplewebauthn/server'] : ['@simplewebauthn/server', '@simplewebauthn/browser']
      for (const pkg of peerDeps) {
        await import(pkg).catch(() => {
          missingDeps.push(pkg)
        })
      }
      if (missingDeps.length > 0) {
        logger.withTag('nuxt-auth-utils').error(`Missing dependencies for \`WebAuthn\`, please install with:\n\n\`npx nypm i ${missingDeps.join(' ')}\``)
        process.exit(1)
      }
      addServerImportsDir(resolver.resolve('./runtime/server/lib/webauthn'))
      // Keep @simplewebauthn/server out of the bundle (Nitro 3): v14 imports `reflect-metadata` before
      // `@peculiar/x509`, and rolldown can move that import after it in chunked output, so tsyringe
      // throws on startup. See https://github.com/rolldown/rolldown/issues/6436
      if (getNitroVersion(nuxt) === 3) {
        const nitroOptions = nuxt.options.nitro as { traceDeps?: (string | RegExp)[] }
        nitroOptions.traceDeps ||= []
        if (!nitroOptions.traceDeps.includes('@simplewebauthn/server')) {
          nitroOptions.traceDeps.push('@simplewebauthn/server')
        }
      }
    }

    addServerImportsDir(resolver.resolve('./runtime/server/utils'))
    if (!options.serverUtilsOnly) {
      addServerHandler({
        handler: resolver.resolve('./runtime/server/api/session.delete'),
        route: '/api/_auth/session',
        method: 'delete',
      })
      addServerHandler({
        handler: resolver.resolve('./runtime/server/api/session.get'),
        route: '/api/_auth/session',
        method: 'get',
      })
    }
    // Set node:crypto as unenv external (Nitro 2)
    if (getNitroVersion(nuxt) === 2) {
      const nitroOptions = nuxt.options.nitro as { unenv?: { external?: string[] } }
      nitroOptions.unenv ||= {}
      nitroOptions.unenv.external ||= []
      if (!nitroOptions.unenv.external.includes('node:crypto')) {
        nitroOptions.unenv.external.push('node:crypto')
      }
    }

    // Runtime Config
    const runtimeConfig = nuxt.options.runtimeConfig

    // The session is sealed with a secret derived from `appSecret` (`NUXT_APP_SECRET`)
    const envSessionPassword = `${(runtimeConfig.nitro as { envPrefix?: string } | undefined)?.envPrefix || 'NUXT_'}SESSION_PASSWORD`
    if (process.env[envSessionPassword] || (runtimeConfig.session as SessionConfig | undefined)?.password) {
      logger.withTag('nuxt-auth-utils').warn(`\`${envSessionPassword}\` (\`runtimeConfig.session.password\`) is not used anymore. Set \`NUXT_APP_SECRET\` instead, for example with \`openssl rand -base64 32\`. Sessions are now sealed with a secret derived from \`appSecret\`, so users are logged out once.`)
    }

    runtimeConfig.session = defu(runtimeConfig.session, {
      // Declared so `NUXT_SESSION_NAME` can override it at runtime
      name: 'nuxt-auth-session',
      cookie: {
        sameSite: 'lax' as const,
      },
    })

    // Declared so `NUXT_AUTH_TRUST_FORWARDED_HOST` can override it at runtime
    runtimeConfig.auth = defu(runtimeConfig.auth, {
      trustForwardedHost: false,
    })

    runtimeConfig.hash = defu(runtimeConfig.hash, {
      scrypt: options.hash?.scrypt,
    })

    // Load strategy
    runtimeConfig.public.auth = defu(runtimeConfig.public.auth, {
      loadStrategy: options.loadStrategy ?? 'server-first',
    })

    // Declared so `NUXT_APP_URL` can override it at runtime
    runtimeConfig.appURL ||= ''

    // WebAuthn settings
    const webAuthnOptions = typeof options.webAuthn === 'object' ? options.webAuthn : undefined
    runtimeConfig.webauthn = defu(runtimeConfig.webauthn, {
      rpID: webAuthnOptions?.rpID ?? '',
      rpName: webAuthnOptions?.rpName ?? '',
      register: {},
      authenticate: {},
    })

    // OAuth settings
    runtimeConfig.oauth = defu(runtimeConfig.oauth, {})
    // AnyOAuth OAuth
    runtimeConfig.oauth.anyoauth = defu(runtimeConfig.oauth.anyoauth, {
      clientId: '',
      clientSecret: '',
      provider: 'google',
      redirectURL: '',
    } satisfies OAuthAnyOAuthConfig)
    // Gitea OAuth
    runtimeConfig.oauth.gitea = defu(runtimeConfig.oauth.gitea, {
      clientId: '',
      clientSecret: '',
      redirectURL: '',
      baseURL: '',
    })
    // Box OAuth
    runtimeConfig.oauth.box = defu(runtimeConfig.oauth.box, {
      clientId: '',
      clientSecret: '',
      redirectURL: '',
      scope: [],
    })
    // GitHub OAuth
    runtimeConfig.oauth.github = defu(runtimeConfig.oauth.github, {
      clientId: '',
      clientSecret: '',
      redirectURL: '',
    })
    // GitLab OAuth
    runtimeConfig.oauth.gitlab = defu(runtimeConfig.oauth.gitlab, {
      clientId: '',
      clientSecret: '',
      redirectURL: '',
      baseURL: 'https://gitlab.com',
    })
    // Spotify OAuth
    runtimeConfig.oauth.spotify = defu(runtimeConfig.oauth.spotify, {
      clientId: '',
      clientSecret: '',
      redirectURL: '',
    })
    // Google OAuth
    runtimeConfig.oauth.google = defu(runtimeConfig.oauth.google, {
      clientId: '',
      clientSecret: '',
      redirectURL: '',
    })
    // Twitch OAuth
    runtimeConfig.oauth.twitch = defu(runtimeConfig.oauth.twitch, {
      clientId: '',
      clientSecret: '',
      redirectURL: '',
    })
    // Auth0 OAuth
    runtimeConfig.oauth.auth0 = defu(runtimeConfig.oauth.auth0, {
      clientId: '',
      clientSecret: '',
      domain: '',
      audience: '',
      redirectURL: '',
    })
    // WorkOS OAuth
    runtimeConfig.oauth.workos = defu(runtimeConfig.oauth.workos, {
      clientId: '',
      clientSecret: '',
      connectionId: '',
      screenHint: 'sign-in',
      redirectURL: '',
    } satisfies OAuthWorkOSConfig)
    // Microsoft OAuth
    runtimeConfig.oauth.microsoft = defu(runtimeConfig.oauth.microsoft, {
      clientId: '',
      clientSecret: '',
      tenant: '',
      scope: [],
      authorizationURL: '',
      tokenURL: '',
      userURL: '',
      redirectURL: '',
    })
    // Azure OAuth
    runtimeConfig.oauth.azureb2c = defu(runtimeConfig.oauth.azureb2c, {
      clientId: '',
      policy: '',
      tenant: '',
      scope: [],
      authorizationURL: '',
      tokenURL: '',
      userURL: '',
      redirectURL: '',
    })
    // Discord OAuth
    runtimeConfig.oauth.discord = defu(runtimeConfig.oauth.discord, {
      clientId: '',
      clientSecret: '',
      redirectURL: '',
    })
    // Battle.net OAuth
    runtimeConfig.oauth.battledotnet = defu(runtimeConfig.oauth.battledotnet, {
      clientId: '',
      clientSecret: '',
      redirectURL: '',
    })
    // Cloudflare OAuth
    runtimeConfig.oauth.cloudflare = defu(runtimeConfig.oauth.cloudflare, {
      clientId: '',
      clientSecret: '',
      redirectURL: '',
    })

    // Atproto OAuth
    for (const provider of atprotoProviders) {
      runtimeConfig.oauth[provider] = defu(runtimeConfig.oauth[provider], atprotoProviderDefaultClientMetadata)
    }

    if (options.atproto) {
      const missingDeps: string[] = []
      const peerDeps = ['@atproto/oauth-client-node', '@atproto/api']
      for (const pkg of peerDeps) {
        await import(pkg).catch(() => {
          missingDeps.push(pkg)
        })
      }

      if (missingDeps.length > 0) {
        logger.withTag('nuxt-auth-utils').error(`Missing dependencies for \`atproto\`, please install with:\n\n\`npx nypm i ${missingDeps.join(' ')}\``)
        process.exit(1)
      }

      for (const provider of atprotoProviders) {
        addServerHandler({
          handler: resolver.resolve('./runtime/server/routes/atproto/client-metadata.json.get'),
          route: '/' + getClientMetadataFilename(provider, runtimeConfig.oauth[provider] as AtprotoProviderClientMetadata),
          method: 'get',
        })
      }
      addServerImportsDir(resolver.resolve('./runtime/server/lib/atproto'))
    }

    // Keycloak OAuth
    runtimeConfig.oauth.keycloak = defu(runtimeConfig.oauth.keycloak, {
      clientId: '',
      clientSecret: '',
      serverUrl: '',
      serverUrlInternal: '',
      realm: '',
      redirectURL: '',
    })
    // Linear OAuth
    runtimeConfig.oauth.linear = defu(runtimeConfig.oauth.linear, {
      clientId: '',
      clientSecret: '',
      redirectURL: '',
    })
    // LinkedIn OAuth
    runtimeConfig.oauth.linkedin = defu(runtimeConfig.oauth.linkedin, {
      clientId: '',
      clientSecret: '',
      redirectURL: '',
    })
    // Mastodon OAuth
    runtimeConfig.oauth.mastodon = defu(runtimeConfig.oauth.mastodon, {
      instance: '',
      clientName: '',
      redirectURL: '',
    })
    // Cognito OAuth
    runtimeConfig.oauth.cognito = defu(runtimeConfig.oauth.cognito, {
      clientId: '',
      clientSecret: '',
      region: '',
      userPoolId: '',
      redirectURL: '',
    })
    // Facebook OAuth
    runtimeConfig.oauth.facebook = defu(runtimeConfig.oauth.facebook, {
      clientId: '',
      clientSecret: '',
      redirectURL: '',
      apiVersion: 'v25.0',
    })
    // Instagram OAuth
    runtimeConfig.oauth.instagram = defu(runtimeConfig.oauth.instagram, {
      clientId: '',
      clientSecret: '',
      redirectURL: '',
    })
    // PayPal OAuth
    runtimeConfig.oauth.paypal = defu(runtimeConfig.oauth.paypal, {
      clientId: '',
      clientSecret: '',
      redirectURL: '',
    })
    // Steam OAuth
    runtimeConfig.oauth.steam = defu(runtimeConfig.oauth.steam, {
      apiKey: '',
      redirectURL: '',
    })
    // X OAuth
    runtimeConfig.oauth.x = defu(runtimeConfig.oauth.x, {
      clientId: '',
      clientSecret: '',
      redirectURL: '',
    })
    // XSUAA OAuth
    runtimeConfig.oauth.xsuaa = defu(runtimeConfig.oauth.xsuaa, {
      clientId: '',
      clientSecret: '',
      domain: '',
      redirectURL: '',
    })
    // VK OAuth
    runtimeConfig.oauth.vk = defu(runtimeConfig.oauth.vk, {
      clientId: '',
      clientSecret: '',
      redirectURL: '',
    })
    // Yandex OAuth
    runtimeConfig.oauth.yandex = defu(runtimeConfig.oauth.yandex, {
      clientId: '',
      clientSecret: '',
      redirectURL: '',
    })
    // TikTok OAuth
    runtimeConfig.oauth.tiktok = defu(runtimeConfig.oauth.tiktok, {
      clientKey: '',
      clientSecret: '',
      redirectURL: '',
    })
    // Dropbox OAuth
    runtimeConfig.oauth.dropbox = defu(runtimeConfig.oauth.dropbox, {
      clientId: '',
      clientSecret: '',
      redirectURL: '',
    })
    // Polar OAuth
    runtimeConfig.oauth.polar = defu(runtimeConfig.oauth.polar, {
      clientId: '',
      clientSecret: '',
      redirectURL: '',
    })
    // Zitadel OAuth
    runtimeConfig.oauth.zitadel = defu(runtimeConfig.oauth.zitadel, {
      clientId: '',
      clientSecret: '',
      domain: '',
      redirectURL: '',
    })
    // Authentik OAuth
    runtimeConfig.oauth.authentik = defu(runtimeConfig.oauth.authentik, {
      clientId: '',
      clientSecret: '',
      domain: '',
      redirectURL: '',
    })
    // Seznam OAuth
    runtimeConfig.oauth.seznam = defu(runtimeConfig.oauth.seznam, {
      clientId: '',
      clientSecret: '',
      redirectURL: '',
    })
    // Strava OAuth
    runtimeConfig.oauth.strava = defu(runtimeConfig.oauth.strava, {
      clientId: '',
      clientSecret: '',
      redirectURL: '',
    })
    // Hubspot OAuth
    runtimeConfig.oauth.hubspot = defu(runtimeConfig.oauth.hubspot, {
      clientId: '',
      clientSecret: '',
      redirectURL: '',
    })
    // Line OAuth
    runtimeConfig.oauth.line = defu(runtimeConfig.oauth.line, {
      clientId: '',
      clientSecret: '',
      redirectURL: '',
    })
    // WeChat OAuth
    runtimeConfig.oauth.wechat = defu(runtimeConfig.oauth.wechat, {
      appId: '',
      appSecret: '',
      redirectURL: '',
      scope: [],
    })
    // Atlassian OAuth
    runtimeConfig.oauth.atlassian = defu(runtimeConfig.oauth.atlassian, {
      clientId: '',
      clientSecret: '',
      redirectURL: '',
    })
    // Apple OAuth
    runtimeConfig.oauth.apple = defu(runtimeConfig.oauth.apple, {
      teamId: '',
      keyId: '',
      privateKey: '',
      redirectURL: '',
      clientId: '',
    })
    // Kick OAuth
    runtimeConfig.oauth.kick = defu(runtimeConfig.oauth.kick, {
      clientId: '',
      clientSecret: '',
      redirectURL: '',
    })
    // LiveChat OAuth
    runtimeConfig.oauth.livechat = defu(runtimeConfig.oauth.livechat, {
      clientId: '',
      clientSecret: '',
    })
    // Salesforce OAuth
    runtimeConfig.oauth.salesforce = defu(runtimeConfig.oauth.salesforce, {
      clientId: '',
      clientSecret: '',
      redirectURL: '',
      baseURL: '',
      userURL: '',
      scope: [],
    })
    // Slack OAuth
    runtimeConfig.oauth.slack = defu(runtimeConfig.oauth.slack, {
      clientId: '',
      clientSecret: '',
      redirectURL: '',
      scope: [],
    })
    // Heroku OAuth
    runtimeConfig.oauth.heroku = defu(runtimeConfig.oauth.heroku, {
      clientId: '',
      clientSecret: '',
      redirectURL: '',
      scope: [],
    })
    // Roblox OAuth
    runtimeConfig.oauth.roblox = defu(runtimeConfig.oauth.roblox, {
      clientId: '',
      clientSecret: '',
      redirectURL: '',
      scope: [],
    })
    // Okta OAuth
    runtimeConfig.oauth.okta = defu(runtimeConfig.oauth.okta, {
      clientId: '',
      clientSecret: '',
      domain: '',
      audience: '',
      scope: [],
      redirectURL: '',
    })
    // Ory OAuth
    runtimeConfig.oauth.ory = defu(runtimeConfig.oauth.ory, {
      clientId: '',
      clientSecret: '',
      sdkURL: '',
      redirectURL: '',
      scope: [],
      authorizationURL: '',
      tokenURL: '',
      userURL: '',
    })
    // Shopify Customer
    runtimeConfig.oauth.shopifyCustomer = defu(runtimeConfig.oauth.shopifyCustomer, {
      shopDomain: '',
      clientId: '',
      redirectURL: '',
      scope: [],
    })
    // OIDC OAuth
    runtimeConfig.oauth.oidc = defu(runtimeConfig.oauth.oidc, {
      clientId: '',
      clientSecret: '',
      openidConfig: '',
      redirectURL: '',
      scope: [],
    })
    // osu! OAuth
    runtimeConfig.oauth.osu = defu(runtimeConfig.oauth.osu, {
      clientId: '',
      clientSecret: '',
      redirectURL: '',
      scope: [],
    })
    // RiotGames OAuth
    runtimeConfig.oauth.riotgames = defu(runtimeConfig.oauth.riotgames, {
      clientId: '',
      clientSecret: '',
      redirectURL: '',
      scope: [],
    })
    // Zendesk OAuth
    runtimeConfig.oauth.zendesk = defu(runtimeConfig.oauth.zendesk, {
      clientId: '',
      clientSecret: '',
      subdomain: '',
      redirectURL: '',
      marketplaceName: '',
      marketplaceOrgId: '',
      marketplaceBotId: '',
      marketplaceAppId: '',
    })
  },
})
