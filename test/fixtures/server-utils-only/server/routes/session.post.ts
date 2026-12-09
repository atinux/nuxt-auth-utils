import { defineEventHandler, readBody } from 'nuxt/server'

// The app owns its session endpoints
export default defineEventHandler(async (event) => {
  const { operation } = await readBody<{ operation: 'set' | 'clear' }>(event)
  if (operation === 'clear') {
    return { cleared: await clearUserSession(event) }
  }
  return setUserSession(event, { user: { name: 'app' } })
})
