/**
 * Reports a failed renderer load to the main process.
 *
 * If the dashboard chunk cannot be fetched the window exists but can never draw
 * anything. Telling the main process lets it discard that broken window, so the
 * next "open dashboard" request builds a fresh one. Nothing here retries by
 * itself: an automatic reload loop would hide the failure and keep the app busy.
 *
 * The bridge is optional: while the channel is still rolling out, or in the tray
 * and reminder pages, a missing method is a no-op rather than an error.
 */
export type MainLoadFailureBridge = { reportMainLoadFailure(): unknown }

export function reportMainLoadFailure(
  api: unknown = (globalThis as { usageApi?: unknown }).usageApi
): boolean {
  const method = (api as Partial<MainLoadFailureBridge> | null | undefined)?.reportMainLoadFailure
  if (typeof method !== 'function') return false
  try {
    const pending: unknown = method.call(api)
    if (pending && typeof (pending as { then?: unknown }).then === 'function') {
      void (pending as Promise<unknown>).catch(() => undefined)
    }
    return true
  } catch {
    return false
  }
}
