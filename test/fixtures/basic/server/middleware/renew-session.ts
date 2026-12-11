import { defineEventHandler, getCookie } from 'nuxt/server'

// Renews the session of a returning visitor, whose session cookie expired before the refresh token
export default defineEventHandler(async (event) => {
  if (!getCookie(event, 'refresh_token')) return
  await replaceUserSession(event, { user: { name: 'renewed' } })
})
