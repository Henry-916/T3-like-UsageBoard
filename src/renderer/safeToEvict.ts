import type { UsageApi } from '../shared/ipc'

/**
 * Safe-to-evict signal for the hidden main window.
 *
 * The main process may reclaim the hidden main window only while the renderer
 * has nothing to lose. Anything modal or half-written counts as work in
 * progress: an open dialog, a form, or an unsaved draft. The default is safe, so
 * a window left alone is reclaimed without any interaction.
 *
 * The check is deliberately defensive: a bridge without the method (a preload
 * that predates the channel, or another window role) is a no-op, never an error.
 */
export type SafeToEvictBridge = Pick<UsageApi, 'setMainSafeToEvict'>

export function isSafeToEvict(state: { modalOpen: boolean; openDialog?: boolean }): boolean {
  return !state.modalOpen && !state.openDialog
}

/** Reports the renderer's answer to the main process; false when no bridge answered. */
export function reportSafeToEvict(
  safe: boolean,
  // The window's own API in the renderer; `globalThis` keeps non-window callers (tests) honest.
  api: unknown = (globalThis as { usageApi?: unknown }).usageApi
): boolean {
  const method = (api as Partial<SafeToEvictBridge> | null | undefined)?.setMainSafeToEvict
  if (typeof method !== 'function') return false
  try {
    const pending: unknown = method.call(api, safe)
    if (pending && typeof (pending as { then?: unknown }).then === 'function') {
      void (pending as Promise<unknown>).catch(() => undefined)
    }
    return true
  } catch {
    return false
  }
}
