import { describe, expect, it } from 'vitest'
import { resolveRendererRoute } from '../src/renderer/rendererRoute'

describe('renderer route', () => {
  it('sends the tray window to the tray card', () => {
    expect(resolveRendererRoute('#tray', '')).toBe('tray')
    expect(resolveRendererRoute('#tray', '?view=reminder')).toBe('tray')
  })

  it('sends the reminder card window to the reminder card', () => {
    expect(resolveRendererRoute('', '?view=reminder')).toBe('reminder')
    expect(resolveRendererRoute('', '?view=anything-else')).toBe('app')
  })

  it('falls back to the dashboard', () => {
    expect(resolveRendererRoute('', '')).toBe('app')
    expect(resolveRendererRoute('#tray', '')).not.toBe('app')
    expect(resolveRendererRoute('#TRAY', '')).toBe('app')
  })
})
