import { useEffect } from 'react'
import { reportSafeToEvict } from '../safeToEvict'

/**
 * Tells the main process, every time it changes, whether the hidden window may
 * be destroyed. The first report is the window's default: safe.
 */
export function useSafeToEvict(safe: boolean): void {
  useEffect(() => {
    reportSafeToEvict(safe)
  }, [safe])
}
