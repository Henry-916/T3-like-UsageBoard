import { describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ templates: [] as unknown[][], quit: vi.fn() }))

vi.mock('electron', () => ({
  app: { quit: state.quit },
  Menu: { buildFromTemplate: (template: unknown[]) => ({ template }) },
  Tray: class {
    setToolTip(): void {}
    on(): void {}
    getBounds() { return { x: 0, y: 0, width: 24, height: 24 } }
    setContextMenu(menu: { template: unknown[] }): void { state.templates.push(menu.template) }
  }
}))

const { createTray } = await import('../src/main/tray')

describe('tray context menu', () => {
  it('keeps only show-main, a separator and quit', () => {
    const show = vi.fn()
    state.templates.length = 0
    createTray('icon.ico', { show, togglePanel: vi.fn() })
    expect(state.templates).toHaveLength(1)
    const template = state.templates[0] as { label?: string; type?: string; click?: () => void }[]
    expect(template.map(item => item.type === 'separator' ? '---' : item.label)).toEqual([
      '显示主面板', '---', '退出'
    ])
    template[0].click?.()
    expect(show).toHaveBeenCalledOnce()
    template[2].click?.()
    expect(state.quit).toHaveBeenCalledOnce()
  })
})
