import { createError } from 'nuxt/server'
import type { RequestEvent } from 'nuxt/server'

// In memory is enough for the playground's single dev server; use a database or KV store in production
const challenges = new Map<string, string>()

export function storeChallenge(_event: RequestEvent, challenge: string, attemptId: string) {
  challenges.set(attemptId, challenge)
}

export function getChallenge(_event: RequestEvent, attemptId: string) {
  const challenge = challenges.get(attemptId)
  // Each challenge can only be used once
  challenges.delete(attemptId)
  if (!challenge)
    throw createError({ status: 400, message: 'Challenge expired' })
  return challenge
}
