import { defineEventHandler, getCookie } from 'nuxt/server'

// Renews the session of a returning visitor, whose session cookie expired before the refresh token
export default defineEventHandler(async (event) => {
  const refreshToken = getCookie(event, 'refresh_token')
  if (!refreshToken) return
  if (refreshToken === 'revoked') {
    await clearUserSession(event)
    return
  }
  await replaceUserSession(event, { user: { name: 'renewed' } })
})
