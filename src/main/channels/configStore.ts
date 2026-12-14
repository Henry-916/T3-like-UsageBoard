import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  channelDefinitionIdSchema,
  channelEnvOverrideSchema,
  channelInstanceConfigSchema
} from '../../shared/channelTypes'
import type { ChannelEnvOverride, ChannelInstanceConfig } from '../../shared/channelTypes'
import { writeJsonAtomic } from '../jsonFile'

export const CHANNELS_CONFIG_VERSION = 1

/** Instance ids are host-minted; `ch-` plus a UUID v4 body. */
export const CHANNEL_INSTANCE_ID_PATTERN = /^ch-[a-f0-9-]{36}$/

export interface ChannelsConfigSnapshot {
  instances: ChannelInstanceConfig[]
  hiddenChannels: string[]
  /** Per-channel toggle state for host-discovered env instances (never holds secrets). */
  envOverrides: Record<string, ChannelEnvOverride>
  /**
   * Ids named by damaged entries. Their credential directories must survive the
   * startup orphan sweep even though the entries themselves did not load.
   */
  preservedInstanceIds: string[]
  /**
   * `false` when the file exists but could not be read, parsed or version-checked.
   * Callers must not sweep credentials or write the file back in that case: an
   * unreadable config is not the same thing as an empty one.
   */
  healthy: boolean
}

export interface ChannelsConfigDraft {
  instances: ChannelInstanceConfig[]
  hiddenChannels: string[]
  envOverrides: Record<string, ChannelEnvOverride>
}

export interface ChannelsConfigStore {
  readonly file: string
  /** Reads the file once and keeps the per-item tolerant result in memory. */
  load: () => Promise<ChannelsConfigSnapshot>
  snapshot: () => ChannelsConfigSnapshot
  /**
   * Serialized read-modify-write. Damaged entries stay in the file verbatim
   * while a normal instance is added, edited or removed.
   */
  mutate: (edit: (draft: ChannelsConfigDraft) => void | Promise<void>) => Promise<ChannelsConfigSnapshot>
}

export interface ChannelsConfigStoreOptions {
  userData: string
  /** Fault-injection seam for the atomic write; defaults to `writeJsonAtomic`. */
  writeConfig?: (file: string, value: unknown) => Promise<void>
  /** Fault-injection seam for the initial read; defaults to `readFile`. */
  readConfig?: (file: string) => Promise<string>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeHiddenChannels(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const ids: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const id = item.trim()
    if (!id || ids.includes(id)) continue
    ids.push(id)
  }
  return ids
}

/**
 * SPEC 026 §3.4.3 — an instance is kept whenever the row itself is well formed, even when the
 * channel it names is currently unknown, revoked or gone. Dropping it here (as v0.8.0 did) would
 * silently destroy the only pointer to a preserved ciphertext, so the channel id is *not* checked
 * against the installed list; the service pauses such an instance and reports the reason instead.
 */
export function createChannelsConfigStore(options: ChannelsConfigStoreOptions): ChannelsConfigStore {
  const file = join(options.userData, 'channels-config.json')
  const write = options.writeConfig ?? writeJsonAtomic
  const read = options.readConfig ?? ((target: string) => readFile(target, 'utf8'))

  let instances: ChannelInstanceConfig[] = []
  let hiddenChannels: string[] = []
  let envOverrides: Record<string, ChannelEnvOverride> = {}
  /** Unparsable entries kept in their original JSON shape, written back untouched. */
  let preserved: unknown[] = []
  let preservedEnvOverrides: Record<string, unknown> = {}
  let preservedInstanceIds: string[] = []
  let healthy = true
  let loading: Promise<ChannelsConfigSnapshot> | null = null
  let queue: Promise<unknown> = Promise.resolve()

  function cloneEnvOverrides(source: Record<string, ChannelEnvOverride>): Record<string, ChannelEnvOverride> {
    const copy: Record<string, ChannelEnvOverride> = {}
    for (const [key, value] of Object.entries(source)) copy[key] = { ...value }
    return copy
  }

  function snapshot(): ChannelsConfigSnapshot {
    return {
      instances: instances.map((item) => ({ ...item })),
      hiddenChannels: [...hiddenChannels],
      envOverrides: cloneEnvOverrides(envOverrides),
      preservedInstanceIds: [...preservedInstanceIds],
      healthy
    }
  }

  async function readFileOnce(): Promise<ChannelsConfigSnapshot> {
    let text: string
    try {
      text = await read(file)
    } catch (error) {
      // Only a genuinely missing file is a healthy empty config (first run).
      // Every other I/O failure must leave the on-disk state alone.
      healthy = (error as NodeJS.ErrnoException).code === 'ENOENT'
      return snapshot()
    }

    let raw: unknown
    try {
      raw = JSON.parse(text.replace(/^\uFEFF/, '')) as unknown
    } catch {
      // A whole-file corruption is not an empty config: never sweep credentials
      // and never replace the file with one derived from "nothing loaded".
      healthy = false
      return snapshot()
    }
    if (!isRecord(raw) || raw.version !== CHANNELS_CONFIG_VERSION) {
      // Unknown or missing version: the shape is not one we understand.
      healthy = false
      return snapshot()
    }
    healthy = true
    const source = raw
    if (source.instances !== undefined && !Array.isArray(source.instances)) {
      healthy = false
      return snapshot()
    }
    const rawInstances = Array.isArray(source.instances) ? source.instances : []
    const seen = new Set<string>()
    for (const entry of rawInstances) {
      const parsed = channelInstanceConfigSchema.safeParse(entry)
      if (parsed.success) {
        const config = parsed.data
        if (!CHANNEL_INSTANCE_ID_PATTERN.test(config.id) || seen.has(config.id)) {
          preserved.push(entry)
          collectPreservedId(entry)
          continue
        }
        seen.add(config.id)
        instances.push(config)
        continue
      }
      // One damaged entry never hides the healthy neighbours around it.
      preserved.push(entry)
      collectPreservedId(entry)
    }
    hiddenChannels = normalizeHiddenChannels(source.hiddenChannels)
    if (isRecord(source.envOverrides)) {
      for (const [channelId, entry] of Object.entries(source.envOverrides)) {
        const parsed = channelEnvOverrideSchema.safeParse(entry)
        if (parsed.success && channelDefinitionIdSchema.safeParse(channelId).success) {
          envOverrides[channelId] = parsed.data
        } else {
          preservedEnvOverrides[channelId] = entry
        }
      }
    }
    return snapshot()
  }

  function collectPreservedId(entry: unknown): void {
    if (!isRecord(entry) || typeof entry.id !== 'string') return
    if (!CHANNEL_INSTANCE_ID_PATTERN.test(entry.id)) return
    if (!preservedInstanceIds.includes(entry.id)) preservedInstanceIds.push(entry.id)
  }

  function load(): Promise<ChannelsConfigSnapshot> {
    loading ??= readFileOnce()
    return loading
  }

  async function mutate(edit: (draft: ChannelsConfigDraft) => void | Promise<void>): Promise<ChannelsConfigSnapshot> {
    const task = queue
      .catch(() => undefined)
      .then(async () => {
        await load()
        if (!healthy) {
          // Refuse to rewrite a file we could not understand: that would either
          // drop damaged entries or turn a transient I/O error into data loss.
          throw new Error('channels_config_unreadable')
        }
        const draft: ChannelsConfigDraft = {
          instances: instances.map((item) => ({ ...item })),
          hiddenChannels: [...hiddenChannels],
          envOverrides: cloneEnvOverrides(envOverrides)
        }
        await edit(draft)
        const nextInstances = draft.instances.map((item) => channelInstanceConfigSchema.parse(item))
        const nextHidden = normalizeHiddenChannels(draft.hiddenChannels)
        const nextEnvOverrides: Record<string, ChannelEnvOverride> = {}
        for (const [channelId, entry] of Object.entries(draft.envOverrides)) {
          if (!channelDefinitionIdSchema.safeParse(channelId).success) continue
          nextEnvOverrides[channelId] = channelEnvOverrideSchema.parse(entry)
        }
        const mergedEnvOverrides = { ...preservedEnvOverrides, ...nextEnvOverrides }
        const payload: Record<string, unknown> = {
          version: CHANNELS_CONFIG_VERSION,
          instances: [...nextInstances, ...preserved],
          hiddenChannels: nextHidden
        }
        if (Object.keys(mergedEnvOverrides).length > 0) {
          payload.envOverrides = mergedEnvOverrides
        }
        await write(file, payload)
        // Only a completed write may change what readers see.
        instances = nextInstances
        hiddenChannels = nextHidden
        envOverrides = nextEnvOverrides
        return snapshot()
      })
    queue = task
    return await task
  }

  return { file, load, snapshot, mutate }
}
