import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  ChannelsReport, ConfirmLocalChannelImportInput, InstallChannelInput, LocalChannelImportPreview,
  RefreshChannelsInput, UninstallChannelInput
} from '../../shared/channelTypes'
import type { UsageApi } from '../../shared/ipc'

type ChannelsApi = Pick<UsageApi,
  'getChannelsReport' | 'refreshChannels' | 'saveHiddenChannels' | 'onChannelsUpdated'>

/**
 * SPEC 026 §3.5 — the registry bridge. It stays a separate shape because a reduced or older
 * preload exposes the v0.8.0 channel API without it, and the management surface must simply
 * not appear in that case.
 */
type RegistryApi = Pick<UsageApi,
  'checkChannelRegistryUpdates' | 'installChannel' | 'uninstallChannel' |
  'previewLocalChannelImport' | 'confirmLocalChannelImport'>

/** The single object the panel calls; every call is fire-and-report, never a local mutation. */
export interface ChannelRegistryActions {
  checkUpdates(): Promise<ChannelsReport | null>
  install(input: InstallChannelInput): Promise<ChannelsReport>
  uninstall(input: UninstallChannelInput): Promise<ChannelsReport>
  previewImport(): Promise<LocalChannelImportPreview | null>
  confirmImport(input: ConfirmLocalChannelImportInput): Promise<ChannelsReport>
  /** Re-reads the cached report, so a refused install can show the moved-on entry. */
  reload(): Promise<ChannelsReport | null>
}

const requiredChannelMethods = ['getChannelsReport', 'refreshChannels', 'saveHiddenChannels', 'onChannelsUpdated'] as const
const requiredRegistryMethods = [
  'checkChannelRegistryUpdates', 'installChannel', 'uninstallChannel',
  'previewLocalChannelImport', 'confirmLocalChannelImport'
] as const

function preload(): Partial<UsageApi> | null {
  if (typeof window === 'undefined') return null
  return (window as { usageApi?: Partial<UsageApi> }).usageApi ?? null
}

/**
 * The channel surface exists only when this preload exposes it. A reduced or older preload
 * (a plain test double, a partial build) must keep the rest of the app working, so every
 * caller asks first instead of calling a method that is not there.
 */
function resolveChannelsApi(): ChannelsApi | null {
  const api = preload()
  if (!api) return null
  return requiredChannelMethods.every((name) => typeof api[name] === 'function') ? api as ChannelsApi : null
}

function resolveRegistryApi(): RegistryApi | null {
  const api = preload()
  if (!api) return null
  const candidate = api as Record<string, unknown>
  return requiredRegistryMethods.every((name) => typeof candidate[name] === 'function')
    ? api as unknown as RegistryApi
    : null
}

/** True when the loaded preload can read, refresh and follow the external-channel reports. */
export function channelsApiAvailable(): boolean {
  return resolveChannelsApi() !== null
}

/** True when the loaded preload also carries the rule-library and local-import bridge. */
export function channelRegistryApiAvailable(): boolean {
  return resolveRegistryApi() !== null
}

/**
 * SPEC 025 §2.5 — external-channel report for the renderer.
 *
 * Reads the cached report once, then follows every main-process broadcast. `refresh` and
 * `saveHidden` are fire-and-forget for the panel and the tray: a failed IPC leaves the last
 * valid report on screen instead of blanking the section.
 *
 * SPEC 026 §3.5 — the registry calls return the report the main process produced; a failed
 * check or reload resolves to `null` so the panel can keep the installed channels usable.
 *
 * Without the channel API the hook stays inert: `report` is `null`, `available` is `false`
 * and neither call touches IPC, so the account view, the tray and settings keep loading
 * their local data as before.
 */
export function useChannelsData() {
  const api = resolveChannelsApi()
  const registryApi = resolveRegistryApi()
  const available = api !== null
  const [report, setReport] = useState<ChannelsReport | null>(null)
  const session = useRef(0)
  const updates = useRef(0)

  useEffect(() => {
    if (!api) return
    const active = ++session.current
    const before = updates.current
    const unsubscribe = api.onChannelsUpdated((next) => {
      if (session.current !== active) return
      updates.current++
      setReport(next)
    })
    void api.getChannelsReport().then((cached) => {
      if (session.current === active && updates.current === before) setReport(cached)
    }).catch(() => undefined)
    return () => {
      session.current++
      unsubscribe()
    }
  }, [api])

  const refresh = useCallback(async (input?: RefreshChannelsInput) => {
    if (!api) return
    const active = session.current
    const before = updates.current
    try {
      const next = await api.refreshChannels(input)
      if (session.current === active && updates.current === before) setReport(next)
    } catch {
      // The last report stays visible; per-instance issues carry the failure.
    }
  }, [api])

  const saveHidden = useCallback(async (ids: string[]) => {
    if (!api) return
    const active = session.current
    try {
      const next = await api.saveHiddenChannels(ids)
      if (session.current === active) {
        updates.current++
        setReport(next)
      }
    } catch {
      // Keep the current filter rather than showing a state the disk does not hold.
    }
  }, [api])

  /** A successful write publishes a new report; the main process also broadcasts it. */
  const publish = useCallback((next: ChannelsReport) => {
    updates.current++
    setReport(next)
    return next
  }, [])

  const reload = useCallback(async (): Promise<ChannelsReport | null> => {
    if (!api) return null
    try {
      return publish(await api.getChannelsReport())
    } catch {
      return null
    }
  }, [api, publish])

  const checkUpdates = useCallback(async (): Promise<ChannelsReport | null> => {
    if (!registryApi) return null
    try {
      return publish(await registryApi.checkChannelRegistryUpdates())
    } catch {
      // The panel shows the retained channels and the "cannot check" copy.
      return null
    }
  }, [publish, registryApi])

  const install = useCallback(async (input: InstallChannelInput): Promise<ChannelsReport> => {
    if (!registryApi) throw new Error('registry_unavailable')
    return publish(await registryApi.installChannel(input))
  }, [publish, registryApi])

  const uninstall = useCallback(async (input: UninstallChannelInput): Promise<ChannelsReport> => {
    if (!registryApi) throw new Error('registry_unavailable')
    return publish(await registryApi.uninstallChannel(input))
  }, [publish, registryApi])

  const previewImport = useCallback(async (): Promise<LocalChannelImportPreview | null> => {
    if (!registryApi) return null
    return registryApi.previewLocalChannelImport()
  }, [registryApi])

  const confirmImport = useCallback(async (input: ConfirmLocalChannelImportInput): Promise<ChannelsReport> => {
    if (!registryApi) throw new Error('registry_unavailable')
    return publish(await registryApi.confirmLocalChannelImport(input))
  }, [publish, registryApi])

  const registry: ChannelRegistryActions | null = registryApi ? {
    checkUpdates, install, uninstall, previewImport, confirmImport, reload
  } : null

  return { report, available, registry, refresh, saveHidden, reload }
}
