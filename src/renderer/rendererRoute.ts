/**
 * Which window role this page belongs to: the tray panel, the reset-credit
 * reminder card, or the main dashboard.
 */
export type RendererRoute = 'tray' | 'reminder' | 'app'

export function resolveRendererRoute(hash: string, search: string): RendererRoute {
  if (hash === '#tray') return 'tray'
  if (new URLSearchParams(search).get('view') === 'reminder') return 'reminder'
  return 'app'
}
