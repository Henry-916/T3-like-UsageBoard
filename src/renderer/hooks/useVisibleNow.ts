import { useEffect, useState } from 'react'
import { createVisibilityClock } from '../visibilityClock'

/**
 * Current time, refreshed every `intervalMs` while the window is visible.
 * Hiding the window stops the timer; showing it again reads the clock at once.
 */
export function useVisibleNow(intervalMs = 15_000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const clock = createVisibilityClock({ intervalMs, source: document, onTick: setNow })
    const refresh = () => clock.tick()
    window.addEventListener('focus', refresh)
    return () => {
      window.removeEventListener('focus', refresh)
      clock.dispose()
    }
  }, [intervalMs])
  return now
}
