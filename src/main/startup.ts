/** Startup preferences keep a single source of truth for window visibility. */

export interface StartupPreferences {
  preferences: { startToTray?: boolean }
}

/** Default is on: cold starts stay in the tray until the user opens the panel. */
export function resolveStartToTray(config: StartupPreferences): boolean {
  return config.preferences.startToTray ?? true
}

/** The panel only pops on ready-to-show when the user opted out of tray-only startup. */
export function shouldShowOnReady(startToTray: boolean): boolean {
  return !startToTray
}
