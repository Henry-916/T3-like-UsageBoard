import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { usageChannels } from '../src/shared/ipc'
import type { UsageSummary, UsageSummaryPanelOptions, UsageSummaryPanelResult } from '../src/shared/types'

const handle = vi.hoisted(() => vi.fn())
vi.mock('electron', () => ({ ipcMain: { handle }, clipboard: {} }))

const { registerIpc } = await import('../src/main/ipc')

function windowFixture() {
  const webContents = { mainFrame: {}, send: vi.fn(), isDestroyed: () => false }
  return {
    window: { webContents, isDestroyed: () => false } as unknown as BrowserWindow,
    event: { sender: webContents, senderFrame: webContents.mainFrame } as unknown as IpcMainInvokeEvent,
    child: { sender: webContents, senderFrame: {} } as unknown as IpcMainInvokeEvent,
  }
}

const main = windowFixture()
const tray = windowFixture()
const stranger = windowFixture()

const query = { sinceDay: '2026-11-01', untilDay: '2026-11-24', timeZone: 'UTC' }
const summary = {
  readAt: '2026-11-24T00:00:00.000Z',
  timeZone: 'UTC',
  sinceDay: '2026-11-01',
  untilDay: '2026-11-24',
  buckets: [],
  sources: [],
  pricing: 'ok',
  scanDurationMs: 1,
  modelPrices: {},
} as unknown as UsageSummary

const userData = await mkdtemp(join(tmpdir(), 'usageboard-panel-ipc-'))
afterAll(async () => { await rm(userData, { recursive: true, force: true }) })

const getSummary = vi.fn(async (_input: unknown, _refresh?: boolean) => summary)
const getSummaryPanel = vi.fn(async (
  _input: unknown, _options?: UsageSummaryPanelOptions
): Promise<UsageSummaryPanelResult> => ({ summary, refreshId: '3:7' }))
const awaitUsageRefresh = vi.fn(async (_refreshId: string) => {})

function invoke(channel: string, sender: IpcMainInvokeEvent, ...args: unknown[]) {
  const registration = handle.mock.calls.find(([registered]) => registered === channel)
  if (!registration) throw new Error(`Missing handler: ${channel}`)
  return registration[1](sender, ...args)
}

describe('usage panel IPC', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    registerIpc(
      () => main.window, userData, getSummary,
      {} as never, {} as never, {} as never, {} as never, async () => {},
      { getWindow: () => tray.window, send: vi.fn() } as never,
      async () => { throw new Error('unused') }, async () => [],
      { getSnapshot: vi.fn(), saveSettings: vi.fn(), cancel: vi.fn(), dismiss: vi.fn(),
        getWindow: () => tray.window, resize: vi.fn() } as never,
      { getSnapshot: vi.fn(), save: vi.fn(), refreshRate: vi.fn() } as never,
      undefined, undefined, undefined,
      getSummaryPanel, awaitUsageRefresh
    )
  })

  it('keeps the legacy summary channel working unchanged', async () => {
    await expect(invoke(usageChannels.summary, main.event, query, true)).resolves.toBe(summary)
    expect(getSummary).toHaveBeenCalledExactlyOnceWith(query, true, undefined)
  })

  it('accepts the panel channels from the main frame only', async () => {
    for (const sender of [tray.event, stranger.event, main.child]) {
      expect(() => invoke(usageChannels.summaryPanel, sender, query, {})).toThrow(/Untrusted/)
      expect(() => invoke(usageChannels.awaitRefresh, sender, '1:1')).toThrow(/Untrusted/)
    }
    await expect(invoke(usageChannels.summaryPanel, main.event, query, {})).resolves.toEqual({
      summary, refreshId: '3:7',
    })
    await expect(invoke(usageChannels.awaitRefresh, main.event, '3:7')).resolves.toBeUndefined()
  })

  it('rejects invalid panel queries before reaching the service', () => {
    for (const input of [undefined, null, {}, { ...query, sinceDay: 'not-a-day' }, 'nope']) {
      expect(() => invoke(usageChannels.summaryPanel, main.event, input, {})).toThrow(/Invalid usage query/)
    }
    expect(getSummaryPanel).not.toHaveBeenCalled()
  })

  it('whitelists only refresh, refreshProvider and twoPhase', async () => {
    const invalid = [
      { refresh: 'yes' },
      { refreshProvider: 'bogus' },
      { twoPhase: 1 },
      { twoPhase: false, extra: true },
      null,
      'twoPhase',
    ]
    for (const options of invalid) {
      expect(() => invoke(usageChannels.summaryPanel, main.event, query, options))
        .toThrow(/Invalid usage query/)
    }
    expect(getSummaryPanel).not.toHaveBeenCalled()

    await expect(invoke(usageChannels.summaryPanel, main.event, query, undefined))
      .resolves.toEqual({ summary, refreshId: '3:7' })
    expect(getSummaryPanel).toHaveBeenLastCalledWith(query, undefined)

    const options = { refresh: true, refreshProvider: 'codex', twoPhase: true }
    await expect(invoke(usageChannels.summaryPanel, main.event, query, options))
      .resolves.toEqual({ summary, refreshId: '3:7' })
    expect(getSummaryPanel).toHaveBeenLastCalledWith(query, options)
  })

  it('accepts only a short non-empty refresh id and passes it through trimmed', async () => {
    for (const refreshId of [undefined, null, '', '   ', 7, {}, 'x'.repeat(129)]) {
      expect(() => invoke(usageChannels.awaitRefresh, main.event, refreshId))
        .toThrow(/Invalid refresh id/)
    }
    expect(awaitUsageRefresh).not.toHaveBeenCalled()

    await expect(invoke(usageChannels.awaitRefresh, main.event, ' 3:7 ')).resolves.toBeUndefined()
    expect(awaitUsageRefresh).toHaveBeenCalledExactlyOnceWith('3:7')
  })
})
