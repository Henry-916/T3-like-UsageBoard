import { useCallback, useEffect, useRef, useState } from 'react'
import type { ChannelsReport, RefreshChannelsInput } from '../../shared/channelTypes'
import type { UsageApi } from '../../shared/ipc'

type ChannelsApi = Pick<UsageApi,
  'getChannelsReport' | 'refreshChannels' | 'saveHiddenChannels' | 'onChannelsUpdated'>

/**
 * The channel surface exists only when this preload exposes it. A reduced or older preload
 * (a plain test double, a partial build) must keep the rest of the app working, so every
 * caller asks first instead of calling a method that is not there.
 */
function resolveChannelsApi(): ChannelsApi | null {
  if (typeof window === 'undefined') return null
  const api = (window as { usageApi?: Partial<UsageApi> }).usageApi
  if (!api) return null
  const required = ['getChannelsReport', 'refreshChannels', 'saveHiddenChannels', 'onChannelsUpdated'] as const
  return required.every((name) => typeof api[name] === 'function') ? api as ChannelsApi : null
}

/** True when the loaded preload can read, refresh and follow the external-channel reports. */
export function channelsApiAvailable(): boolean {
  return resolveChannelsApi() !== null
}

/**
 * SPEC 025 §2.5 — external-channel report for the renderer.
 *
 * Reads the cached report once, then follows every main-process broadcast. `refresh` and
 * `saveHidden` are fire-and-forget for the panel and the tray: a failed IPC leaves the last
 * valid report on screen instead of blanking the section.
 *
 * Without the channel API the hook stays inert: `report` is `null`, `available` is `false`
 * and neither call touches IPC, so the account view, the tray and settings keep loading
 * their local data as before.
 */
export function useChannelsData() {
  const api = resolveChannelsApi()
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

  return { report, available, refresh, saveHidden }
}
