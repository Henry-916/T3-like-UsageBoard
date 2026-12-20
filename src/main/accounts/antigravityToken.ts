import { z } from 'zod'

export const cliToken = z.object({
  token: z.object({
    access_token: z.string().trim().min(1),
    refresh_token: z.string().trim().optional(),
    expiry: z.string().optional()
  }).passthrough()
}).passthrough()

/**
 * Antigravity 2.42.0 keeps two credential slots (SPEC 037 §2.1): the historical
 * `gemini:antigravity` one and the `unified` slot the newer builds use.
 */
export type AntigravityCredentialSlot = 'legacy' | 'unified'

/** A stored document belongs to the unified slot only when it says so explicitly. */
export function isUnifiedAntigravityToken(value: unknown): boolean {
  return Boolean(value) && typeof value === 'object'
    && (value as Record<string, unknown>).unified === true
}

export function antigravityTokenSlot(value: unknown): AntigravityCredentialSlot {
  return isUnifiedAntigravityToken(value) ? 'unified' : 'legacy'
}
