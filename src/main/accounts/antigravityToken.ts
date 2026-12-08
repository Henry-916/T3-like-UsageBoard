import { z } from 'zod'

export const cliToken = z.object({
  token: z.object({
    access_token: z.string().trim().min(1),
    refresh_token: z.string().trim().optional(),
    expiry: z.string().optional()
  }).passthrough()
}).passthrough()
