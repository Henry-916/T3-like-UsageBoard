/**
 * Countdown timers that only run while the window is visible.
 *
 * Electron keeps a hidden window's renderer alive, so a plain `setInterval`
 * keeps waking a window nobody is looking at. A visibility clock stops itself
 * when the window is hidden and reads the clock again the moment it returns,
 * so the first number the user sees is never stale.
 */
export type VisibilitySource = {
  readonly visibilityState: DocumentVisibilityState
  addEventListener(type: 'visibilitychange', listener: () => void): void
  removeEventListener(type: 'visibilitychange', listener: () => void): void
}

export type VisibilityClock = {
  /** Reads the clock now, whether or not the timer is running. */
  tick: () => void
  /** Starts or stops the timer to match the window's current visibility. */
  sync: () => void
  dispose: () => void
}

export function createVisibilityClock({
  intervalMs,
  source,
  onTick,
  read = Date.now,
  schedule = (handler, ms) => globalThis.setInterval(handler, ms) as unknown as number,
  cancel = handle => globalThis.clearInterval(handle)
}: {
  intervalMs: number
  source: VisibilitySource
  onTick: (value: number) => void
  read?: () => number
  schedule?: (handler: () => void, ms: number) => number
  cancel?: (handle: number) => void
}): VisibilityClock {
  let handle: number | null = null

  const tick = () => onTick(read())
  const stop = () => {
    if (handle === null) return
    cancel(handle)
    handle = null
  }
  const start = () => {
    if (handle !== null) return
    // Show the right time immediately, then keep it moving.
    tick()
    handle = schedule(tick, intervalMs)
  }
  const sync = () => {
    if (source.visibilityState === 'hidden') stop()
    else start()
  }

  source.addEventListener('visibilitychange', sync)
  sync()
  return {
    tick,
    sync,
    dispose: () => {
      stop()
      source.removeEventListener('visibilitychange', sync)
    }
  }
}

/** Runs `listener` only when the window actually becomes hidden, never on the way back. */
export function subscribeWindowHidden(source: VisibilitySource, listener: () => void): () => void {
  const onVisibilityChange = () => {
    if (source.visibilityState === 'hidden') listener()
  }
  source.addEventListener('visibilitychange', onVisibilityChange)
  return () => source.removeEventListener('visibilitychange', onVisibilityChange)
}
