import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AppUpdater, UpdateCheckResult, UpdateInfo } from 'electron-updater'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { compareSemver, createUpdater } from '../src/main/updater'

vi.mock('electron', () => ({ app: {}, shell: {} }))

const directories: string[] = []
const version = '0.4.0'
const filename = 'usage-dashboard-0.4.1-portable-x64.exe'
const releaseUrl = 'https://github.com/Henry-916/UsageDashboard/releases/tag/v0.4.1'
const assetUrl = `https://github.com/Henry-916/UsageDashboard/releases/download/v0.4.1/${filename}`
const cdnUrl = 'https://release-assets.githubusercontent.com/fixture'

const portableName = (value: string) => `usage-dashboard-${value}-portable-x64.exe`
const portableAssetUrl = (value: string) => `https://github.com/Henry-916/UsageDashboard/releases/download/v${value}/${portableName(value)}`
const portableReleaseUrl = (value: string) => `https://github.com/Henry-916/UsageDashboard/releases/tag/v${value}`

function releaseVersion(value: string) {
  return Response.json({
    tag_name: `v${value}`,
    html_url: portableReleaseUrl(value),
    assets: [{ name: portableName(value), browser_download_url: portableAssetUrl(value), size: 4 }]
  })
}

function checkResult(remoteVersion: string): UpdateCheckResult {
  const updateInfo: UpdateInfo = {
    version: remoteVersion,
    files: [{ url: 'fixture.exe', sha512: 'fixture' }],
    path: 'fixture.exe',
    sha512: 'fixture',
    releaseDate: '2026-01-01T00:00:00.000Z'
  }
  return {
    isUpdateAvailable: compareSemver(remoteVersion, version) > 0,
    updateInfo,
    versionInfo: updateInfo
  }
}

function mockNsis(initialVersion = '0.4.1') {
  const nsis = Object.assign(new EventEmitter(), {
    remoteVersion: initialVersion,
    checkForUpdates: vi.fn<AppUpdater['checkForUpdates']>(async (): Promise<UpdateCheckResult> => {
      nsis.emit('checking-for-update')
      const result = checkResult(nsis.remoteVersion)
      nsis.emit(result.isUpdateAvailable ? 'update-available' : 'update-not-available', result.updateInfo)
      return result
    }),
    downloadUpdate: vi.fn(async () => {
      nsis.emit('download-progress', { percent: 41.8 })
      nsis.emit('update-downloaded', { version: nsis.remoteVersion, downloadedFile: 'fixture.exe' })
      return []
    }),
    quitAndInstall: vi.fn(),
    setFeedURL: vi.fn(),
    netSession: { webRequest: { onBeforeRequest: vi.fn<(fn: (details: { url: string }, reply: (result: { cancel: boolean }) => void) => void) => void>() } }
  })
  return { nsis, autoUpdater: nsis as unknown as AppUpdater }
}

const mockApp = (downloads = '', isPackaged = true) => ({
  isPackaged, getVersion: () => version, getPath: () => downloads
})

async function portable(options: { override?: string } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'usage-updater-test-'))
  directories.push(directory)
  const fetch = vi.fn<typeof globalThis.fetch>()
  const shell = { openExternal: vi.fn(async () => {}), showItemInFolder: vi.fn() }
  const onStateChanged = vi.fn()
  const updater = createUpdater({
    app: mockApp(directory),
    shell,
    fetch,
    onStateChanged,
    resourcesPath: directory,
    env: { PORTABLE_EXECUTABLE_FILE: 'fixture.exe', USAGE_DASHBOARD_UPDATE_URL: options.override }
  })
  return { directory, fetch, shell, onStateChanged, updater }
}

function release(assets = [{ name: filename, browser_download_url: assetUrl, size: 4 }]) {
  return Response.json({ tag_name: 'v0.4.1', html_url: releaseUrl, assets })
}

afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

describe('compareSemver', () => {
  it('orders core and prerelease components, ignoring build metadata', () => {
    expect(compareSemver('v1.10.0', '1.9.9')).toBeGreaterThan(0)
    expect(compareSemver('1.0.0', 'v1.0.0-rc.10')).toBeGreaterThan(0)
    expect(compareSemver('1.0.0-rc.10', '1.0.0-rc.2')).toBeGreaterThan(0)
    expect(compareSemver('1.0.0-rc.1', '1.0.0-rc.beta')).toBeLessThan(0)
    expect(compareSemver('v1.0.0+a', '1.0.0+b')).toBe(0)
    expect(() => compareSemver('1.0.0-01', '1.0.0')).toThrow()
    expect(() => compareSemver('1.01.0', '1.0.0')).toThrow()
    expect(() => compareSemver('1.0.0\n', '1.0.0')).toThrow()
  })
})

describe('NSIS updates', () => {
  it('does not automatically download and prepares to quit before installing', async () => {
    const { nsis, autoUpdater } = mockNsis()
    const onStateChanged = vi.fn()
    const prepareQuitForUpdate = vi.fn(async () => { expect(nsis.quitAndInstall).not.toHaveBeenCalled() })
    const updater = createUpdater({ app: mockApp(), env: {}, autoUpdater, onStateChanged, prepareQuitForUpdate })
    expect(await updater.checkForUpdates()).toMatchObject({ mode: 'nsis', status: 'available', latestVersion: '0.4.1' })
    expect(autoUpdater).toMatchObject({ autoDownload: false, autoInstallOnAppQuit: true, allowDowngrade: false })
    expect(nsis.downloadUpdate).not.toHaveBeenCalled()
    expect(await updater.downloadUpdate()).toMatchObject({ status: 'downloaded', downloadPercent: 100 })
    expect(onStateChanged).toHaveBeenCalledWith(expect.objectContaining({ status: 'downloading', downloadPercent: 42 }))
    await updater.installUpdate()
    expect(prepareQuitForUpdate).toHaveBeenCalledOnce()
    expect(nsis.quitAndInstall).toHaveBeenCalledWith(false, true)
  })

  it.each([
    [new Error('404 Not Found'), 'up-to-date', '暂未检测到已发布的新版本'],
    [new Error('No published versions'), 'up-to-date', '暂未检测到已发布的新版本'],
    [new Error('network timeout'), 'error', '检查更新失败，请检查网络后重试']
  ])('silences scheduled failures and reports manual checks (%s)', async (error, status, message) => {
    vi.useFakeTimers()
    const { nsis, autoUpdater } = mockNsis()
    nsis.checkForUpdates.mockImplementation(async () => {
      nsis.emit('error', error)
      throw error
    })
    const updater = createUpdater({ app: mockApp(), env: {}, autoUpdater })
    updater.start()
    await vi.advanceTimersByTimeAsync(9_999)
    expect(nsis.checkForUpdates).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(nsis.checkForUpdates).toHaveBeenCalledTimes(1)
    expect(updater.getState()).toMatchObject({ status: 'idle', manual: false })
    expect(await updater.checkForUpdates()).toMatchObject({ status, message, manual: true })
    await vi.advanceTimersByTimeAsync(4 * 60 * 60_000)
    expect(nsis.checkForUpdates).toHaveBeenCalledTimes(3)
    expect(updater.getState()).toMatchObject({ status: 'idle', manual: false })
    updater.stop()
    await vi.advanceTimersByTimeAsync(4 * 60 * 60_000)
    expect(nsis.checkForUpdates).toHaveBeenCalledTimes(3)
  })

  it('immediately broadcasts a manual upgrade to an in-flight silent check and shares its outcome', async () => {
    const { nsis, autoUpdater } = mockNsis()
    const onStateChanged = vi.fn()
    const updater = createUpdater({ app: mockApp(), env: {}, autoUpdater, onStateChanged })
    let markStarted!: () => void
    const started = new Promise<void>(resolve => { markStarted = resolve })
    let finishCheck!: () => void
    const response = new Promise<void>(resolve => { finishCheck = resolve })
    nsis.checkForUpdates.mockImplementation(async () => {
      markStarted()
      await response
      nsis.emit('update-not-available')
      return checkResult('0.4.0')
    })

    const silent = updater.checkForUpdates(true)
    await started
    expect(onStateChanged).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'checking', manual: false }))
    const manual = updater.checkForUpdates(false)
    expect(manual).toBe(silent)
    expect(onStateChanged).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'checking', manual: true }))
    finishCheck()
    expect(await manual).toMatchObject({ status: 'up-to-date', manual: true })
    expect(onStateChanged).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'up-to-date', manual: true }))
    expect(nsis.checkForUpdates).toHaveBeenCalledOnce()
  })

  it('only permits a loopback HTTP override for development checks', async () => {
    const { nsis, autoUpdater } = mockNsis()
    const create = (url: string) => createUpdater({
      app: mockApp('', false), autoUpdater, env: { USAGE_DASHBOARD_UPDATE_URL: url }
    })
    const development = create('http://127.0.0.1.example.com/feed/')
    expect(await development.checkForUpdates()).toMatchObject({ mode: 'development', status: 'idle', manual: true })
    expect(nsis.setFeedURL).not.toHaveBeenCalled()
    expect(await create('http://127.0.0.1:9876/feed/').checkForUpdates()).toMatchObject({ status: 'available' })
    expect(nsis.setFeedURL).toHaveBeenCalledWith({ provider: 'generic', url: 'http://127.0.0.1:9876/feed/' })
    const [guard] = nsis.netSession.webRequest.onBeforeRequest.mock.calls[0]
    const reply = vi.fn()
    guard({ url: 'http://127.0.0.1:9876/setup.exe' }, reply)
    guard({ url: 'https://github.com/setup.exe' }, reply)
    expect(reply.mock.calls).toEqual([[{ cancel: false }], [{ cancel: true }]])
  })
})

describe('portable updates', () => {
  it('reads packaged repository metadata, writes a verified stream and only reveals the result', async () => {
    const { directory, fetch, shell, onStateChanged, updater } = await portable()
    await writeFile(join(directory, 'app-update.yml'), 'provider: github\nowner: fixture-owner\nrepo: fixture-repo\n')
    fetch.mockResolvedValueOnce(release())
      .mockResolvedValueOnce(Response.redirect(cdnUrl))
      .mockResolvedValueOnce(new Response(new ReadableStream({
        start(stream) {
          stream.enqueue(Uint8Array.from([1, 2]))
          stream.enqueue(Uint8Array.from([3, 4]))
          stream.close()
        }
      })))
    expect(await updater.checkForUpdates()).toMatchObject({ mode: 'portable', status: 'available', releaseUrl })
    expect(String(fetch.mock.calls[0][0])).toBe('https://api.github.com/repos/fixture-owner/fixture-repo/releases/latest')
    expect(fetch.mock.calls[0][1]).toMatchObject({ redirect: 'error' })
    const target = join(directory, filename)
    expect(await updater.downloadUpdate()).toMatchObject({ status: 'downloaded', downloadedFile: target, downloadPercent: 100 })
    expect(String(fetch.mock.calls[2][0])).toBe(cdnUrl)
    expect(fetch.mock.calls[2][1]).toMatchObject({ redirect: 'manual' })
    expect(onStateChanged).toHaveBeenCalledWith(expect.objectContaining({ status: 'downloading', downloadPercent: 50 }))
    expect(await readFile(target)).toEqual(Buffer.from([1, 2, 3, 4]))
    expect(await readdir(directory)).not.toContain(`${filename}.part`)
    await updater.installUpdate()
    expect(shell.openExternal).not.toHaveBeenCalled()
    expect(shell.showItemInFolder).toHaveBeenCalledWith(target)
  })

  it('falls back to the release page without fetching unsafe assets', async () => {
    const { fetch, shell, updater } = await portable()
    fetch.mockResolvedValueOnce(release([
      { name: filename, browser_download_url: 'http://github.com/fixture', size: 4 },
      { name: filename, browser_download_url: 'https://github.com.example.com/fixture', size: 4 },
      { name: `../${filename}`, browser_download_url: assetUrl, size: 4 },
      { name: `${filename}\n`, browser_download_url: assetUrl, size: 4 },
      { name: filename, browser_download_url: assetUrl, size: -1 }
    ]))
    await updater.checkForUpdates()
    await updater.downloadUpdate()
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(shell.openExternal).toHaveBeenCalledWith(releaseUrl)
  })

  it('rejects unsafe redirect destinations before fetching', async () => {
    const { directory, fetch, updater } = await portable()
    fetch.mockResolvedValueOnce(release()).mockResolvedValueOnce(Response.redirect('https://untrusted.example/update.exe'))
    await updater.checkForUpdates()
    expect(await updater.downloadUpdate()).toMatchObject({ status: 'error' })
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(await readdir(directory)).toEqual([])
  })

  it.each(['123', '12345'])('cleans the partial file when the number of bytes differs (%s)', async body => {
    const { directory, fetch, updater } = await portable()
    fetch.mockResolvedValueOnce(release())
      .mockResolvedValueOnce(new Response(body))
      .mockResolvedValueOnce(new Response('1234'))
    await updater.checkForUpdates()
    expect(await updater.downloadUpdate()).toMatchObject({ status: 'error' })
    expect(await readdir(directory)).toEqual([])
    const target = join(directory, filename)
    expect(await updater.downloadUpdate()).toMatchObject({ status: 'downloaded', downloadedFile: target })
    expect(await readFile(target, 'utf8')).toBe('1234')
    expect(await readdir(directory)).toEqual([filename])
  })

  it('leaves a partial file it did not create untouched', async () => {
    const { directory, fetch, updater } = await portable()
    const partial = join(directory, `${filename}.part`)
    await writeFile(partial, 'existing')
    fetch.mockResolvedValueOnce(release()).mockResolvedValueOnce(new Response('1234'))
    await updater.checkForUpdates()
    expect(await updater.downloadUpdate()).toMatchObject({ status: 'error' })
    expect(await readFile(partial, 'utf8')).toBe('existing')
  })

  it('does not allow a loopback fixture to redirect outside its origin', async () => {
    const origin = 'http://127.0.0.1:9876'
    const { fetch, updater } = await portable({ override: `${origin}/latest` })
    fetch.mockResolvedValueOnce(release([{ name: filename, browser_download_url: `${origin}/asset`, size: 4 }]))
      .mockResolvedValueOnce(Response.redirect('http://127.0.0.1:9877/asset'))
    await updater.checkForUpdates()
    expect(String(fetch.mock.calls[0][0])).toBe(`${origin}/latest`)
    expect(await updater.downloadUpdate()).toMatchObject({ status: 'error' })
    expect(fetch).toHaveBeenCalledTimes(2)
  })
})

describe('cross-version rechecks', () => {
  it('silently refreshes an available NSIS update and keeps it when the recheck fails', async () => {
    const { nsis, autoUpdater } = mockNsis()
    const onStateChanged = vi.fn()
    const updater = createUpdater({ app: mockApp(), env: {}, autoUpdater, onStateChanged })
    expect(await updater.checkForUpdates(true)).toMatchObject({ status: 'available', latestVersion: '0.4.1' })

    onStateChanged.mockClear()
    nsis.remoteVersion = '0.4.4'
    expect(await updater.checkForUpdates(true)).toMatchObject({ status: 'available', latestVersion: '0.4.4' })
    expect(onStateChanged.mock.calls.map(([next]) => next.status)).toEqual(['available'])
    expect(onStateChanged).toHaveBeenCalledWith(expect.objectContaining({ status: 'available', latestVersion: '0.4.4' }))

    nsis.checkForUpdates.mockRejectedValueOnce(new Error('network timeout'))
    expect(await updater.checkForUpdates(true)).toMatchObject({ status: 'available', latestVersion: '0.4.4' })
    expect(updater.getState()).toMatchObject({ status: 'available', latestVersion: '0.4.4' })
  })

  it('picks up a newer available NSIS release on the 4-hour background poll', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const { nsis, autoUpdater } = mockNsis('0.4.1')
    const onStateChanged = vi.fn()
    const updater = createUpdater({ app: mockApp(), env: {}, autoUpdater, onStateChanged })
    updater.start()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(nsis.checkForUpdates).toHaveBeenCalledTimes(1)
    expect(updater.getState()).toMatchObject({ status: 'available', latestVersion: '0.4.1' })

    onStateChanged.mockClear()
    nsis.remoteVersion = '0.4.4'
    await vi.advanceTimersByTimeAsync(4 * 60 * 60_000)
    expect(nsis.checkForUpdates).toHaveBeenCalledTimes(2)
    expect(updater.getState()).toMatchObject({ status: 'available', latestVersion: '0.4.4' })
    expect(onStateChanged.mock.calls.map(([next]) => next.status)).toEqual(['available'])
    updater.stop()
  })

  it('switches a downloaded NSIS update back to available for a newer release and re-enables install-on-quit', async () => {
    const { nsis, autoUpdater } = mockNsis()
    const onStateChanged = vi.fn()
    const updater = createUpdater({ app: mockApp(), env: {}, autoUpdater, onStateChanged })
    await updater.checkForUpdates()
    expect(await updater.downloadUpdate()).toMatchObject({ status: 'downloaded', latestVersion: '0.4.1' })
    expect(autoUpdater.autoInstallOnAppQuit).toBe(true)

    expect(await updater.checkForUpdates(true)).toMatchObject({ status: 'downloaded', latestVersion: '0.4.1' })
    expect(autoUpdater.autoInstallOnAppQuit).toBe(true)

    nsis.remoteVersion = '0.4.4'
    expect(await updater.checkForUpdates(true)).toMatchObject({ status: 'available', latestVersion: '0.4.4' })
    expect(autoUpdater.autoInstallOnAppQuit).toBe(false)
    expect(updater.getState().downloadedFile).toBeUndefined()
    expect(onStateChanged).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'available', latestVersion: '0.4.4' }))

    expect(await updater.downloadUpdate()).toMatchObject({ status: 'downloaded', latestVersion: '0.4.4' })
    expect(autoUpdater.autoInstallOnAppQuit).toBe(true)
  })

  it('keeps a portable available asset when a silent recheck fails and follows a newer release', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const { fetch, updater } = await portable()
    fetch.mockResolvedValueOnce(releaseVersion('0.4.1'))
    expect(await updater.checkForUpdates()).toMatchObject({ status: 'available', latestVersion: '0.4.1' })

    vi.setSystemTime(new Date('2026-01-01T00:01:01Z'))
    fetch.mockRejectedValueOnce(new Error('offline'))
    expect(await updater.checkForUpdates(true)).toMatchObject({
      status: 'available', latestVersion: '0.4.1', releaseUrl
    })

    fetch.mockResolvedValueOnce(releaseVersion('0.4.4'))
    expect(await updater.checkForUpdates(true)).toMatchObject({
      status: 'available', latestVersion: '0.4.4', releaseUrl: portableReleaseUrl('0.4.4')
    })

    fetch.mockResolvedValueOnce(new Response('1234'))
    expect(await updater.downloadUpdate()).toMatchObject({
      status: 'downloaded', latestVersion: '0.4.4', downloadedFile: join(directories.at(-1)!, portableName('0.4.4'))
    })
    expect(String(fetch.mock.calls.at(-1)![0])).toBe(portableAssetUrl('0.4.4'))
  })

  it('returns a downloaded portable update to available for a newer release and downloads the new asset', async () => {
    const { directory, fetch, updater } = await portable()
    fetch.mockResolvedValueOnce(releaseVersion('0.4.1'))
      .mockResolvedValueOnce(new Response('1234'))
    await updater.checkForUpdates()
    expect(await updater.downloadUpdate()).toMatchObject({
      status: 'downloaded', downloadedFile: join(directory, portableName('0.4.1'))
    })

    fetch.mockResolvedValueOnce(releaseVersion('0.4.1'))
    expect(await updater.checkForUpdates(true)).toMatchObject({ status: 'downloaded', latestVersion: '0.4.1' })
    expect(updater.getState().downloadedFile).toBe(join(directory, portableName('0.4.1')))

    fetch.mockResolvedValueOnce(releaseVersion('0.4.4'))
    expect(await updater.checkForUpdates(true)).toMatchObject({
      status: 'available', latestVersion: '0.4.4', releaseUrl: portableReleaseUrl('0.4.4')
    })
    expect(updater.getState().downloadedFile).toBeUndefined()

    fetch.mockResolvedValueOnce(new Response('1234'))
    expect(await updater.downloadUpdate()).toMatchObject({
      status: 'downloaded', latestVersion: '0.4.4', downloadedFile: join(directory, portableName('0.4.4'))
    })
  })
})

describe('download freshness', () => {
  it('skips a metadata request when the last successful check is fresh', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const { nsis, autoUpdater } = mockNsis()
    const updater = createUpdater({ app: mockApp(), env: {}, autoUpdater })
    await updater.checkForUpdates()
    vi.setSystemTime(new Date('2026-01-01T00:00:59Z'))
    expect(await updater.downloadUpdate()).toMatchObject({ status: 'downloaded', latestVersion: '0.4.1' })
    expect(nsis.checkForUpdates).toHaveBeenCalledTimes(1)
  })

  it('refreshes a stale NSIS target without flashing checking or available', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const { nsis, autoUpdater } = mockNsis()
    const onStateChanged = vi.fn()
    const updater = createUpdater({ app: mockApp(), env: {}, autoUpdater, onStateChanged })
    await updater.checkForUpdates()
    onStateChanged.mockClear()

    vi.setSystemTime(new Date('2026-01-01T00:01:01Z'))
    nsis.remoteVersion = '0.4.4'
    expect(await updater.downloadUpdate()).toMatchObject({ status: 'downloaded', latestVersion: '0.4.4' })
    expect(nsis.checkForUpdates).toHaveBeenCalledTimes(2)
    const statuses = onStateChanged.mock.calls.map(([next]) => next.status)
    expect(statuses).not.toContain('checking')
    expect(statuses).not.toContain('available')
    expect(statuses[0]).toBe('downloading')
    expect(onStateChanged).toHaveBeenCalledWith(expect.objectContaining({ status: 'downloading', latestVersion: '0.4.4' }))
  })

  it('falls back to the cached NSIS target when the stale refresh fails', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const { nsis, autoUpdater } = mockNsis()
    const updater = createUpdater({ app: mockApp(), env: {}, autoUpdater })
    await updater.checkForUpdates()
    vi.setSystemTime(new Date('2026-01-01T00:01:01Z'))
    nsis.checkForUpdates.mockRejectedValueOnce(new Error('offline'))
    expect(await updater.downloadUpdate()).toMatchObject({ status: 'downloaded', latestVersion: '0.4.1' })
    expect(nsis.checkForUpdates).toHaveBeenCalledTimes(2)
  })

  it('refreshes a stale portable target without flashing checking or available', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const { fetch, updater, onStateChanged } = await portable()
    fetch.mockResolvedValueOnce(releaseVersion('0.4.1'))
    await updater.checkForUpdates()
    onStateChanged.mockClear()

    vi.setSystemTime(new Date('2026-01-01T00:01:01Z'))
    fetch.mockResolvedValueOnce(releaseVersion('0.4.4'))
      .mockResolvedValueOnce(new Response('1234'))
    expect(await updater.downloadUpdate()).toMatchObject({ status: 'downloaded', latestVersion: '0.4.4' })
    expect(String(fetch.mock.calls.at(-1)![0])).toBe(portableAssetUrl('0.4.4'))
    const statuses = onStateChanged.mock.calls.map(([next]) => next.status)
    expect(statuses).not.toContain('checking')
    expect(statuses).not.toContain('available')
  })

  it('opens the newer release page when a stale portable refresh finds no asset', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const { fetch, shell, updater } = await portable()
    fetch.mockResolvedValueOnce(releaseVersion('0.4.1'))
    await updater.checkForUpdates()

    vi.setSystemTime(new Date('2026-01-01T00:01:01Z'))
    fetch.mockResolvedValueOnce(Response.json({
      tag_name: 'v0.4.4',
      html_url: portableReleaseUrl('0.4.4'),
      assets: []
    }))
    expect(await updater.downloadUpdate()).toMatchObject({
      status: 'available',
      latestVersion: '0.4.4',
      releaseUrl: portableReleaseUrl('0.4.4')
    })
    expect(shell.openExternal).toHaveBeenCalledWith(portableReleaseUrl('0.4.4'))
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('falls back to the cached portable asset when the stale refresh fails', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const { fetch, updater } = await portable()
    fetch.mockResolvedValueOnce(releaseVersion('0.4.1'))
    await updater.checkForUpdates()
    vi.setSystemTime(new Date('2026-01-01T00:01:01Z'))
    fetch.mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(new Response('1234'))
    expect(await updater.downloadUpdate()).toMatchObject({ status: 'downloaded', latestVersion: '0.4.1' })
    expect(String(fetch.mock.calls.at(-1)![0])).toBe(portableAssetUrl('0.4.1'))
  })

  it('aborts a stale portable download when the release was withdrawn', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const { fetch, updater } = await portable()
    fetch.mockResolvedValueOnce(releaseVersion('0.4.1'))
    await updater.checkForUpdates()
    vi.setSystemTime(new Date('2026-01-01T00:01:01Z'))
    fetch.mockResolvedValueOnce(Response.json({ tag_name: 'v0.4.1', draft: true, assets: [] }))
    expect(await updater.downloadUpdate()).toMatchObject({ status: 'up-to-date' })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('keeps the cached NSIS target when the stale refresh finds no valid metadata', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const { nsis, autoUpdater } = mockNsis()
    const updater = createUpdater({ app: mockApp(), env: {}, autoUpdater })
    await updater.checkForUpdates()
    vi.setSystemTime(new Date('2026-01-01T00:01:01Z'))
    // `null` means the updater was disabled, not that the release was withdrawn.
    nsis.checkForUpdates.mockResolvedValueOnce(null)
    expect(await updater.downloadUpdate()).toMatchObject({ status: 'downloaded', latestVersion: '0.4.1' })
    expect(nsis.checkForUpdates).toHaveBeenCalledTimes(2)
    expect(nsis.downloadUpdate).toHaveBeenCalledOnce()
  })

  it('stops a stale NSIS download when the release was withdrawn', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const { nsis, autoUpdater } = mockNsis()
    const updater = createUpdater({ app: mockApp(), env: {}, autoUpdater })
    await updater.checkForUpdates()
    vi.setSystemTime(new Date('2026-01-01T00:01:01Z'))
    nsis.remoteVersion = '0.4.0'
    expect(await updater.downloadUpdate()).toMatchObject({ status: 'up-to-date' })
    expect(nsis.downloadUpdate).not.toHaveBeenCalled()
  })
})

describe('recheck races', () => {
  it('restores a manual recheck of a downloaded NSIS update when the remote is not newer', async () => {
    const { nsis, autoUpdater } = mockNsis()
    const updater = createUpdater({ app: mockApp(), env: {}, autoUpdater })
    await updater.checkForUpdates()
    await updater.downloadUpdate()

    nsis.remoteVersion = '0.4.0'
    expect(await updater.checkForUpdates()).toMatchObject({
      status: 'downloaded', latestVersion: '0.4.1', downloadedFile: 'fixture.exe'
    })
    expect(updater.getState().status).toBe('downloaded')

    nsis.checkForUpdates.mockRejectedValueOnce(new Error('network timeout'))
    expect(await updater.checkForUpdates(true)).toMatchObject({ status: 'downloaded', latestVersion: '0.4.1' })
    expect(updater.getState()).toMatchObject({ status: 'downloaded', downloadedFile: 'fixture.exe' })
  })

  it('restores a manual portable recheck of a downloaded update when the release is unchanged', async () => {
    const { directory, fetch, updater } = await portable()
    fetch.mockResolvedValueOnce(releaseVersion('0.4.1'))
      .mockResolvedValueOnce(new Response('1234'))
    await updater.checkForUpdates()
    await updater.downloadUpdate()

    fetch.mockResolvedValueOnce(releaseVersion('0.4.1'))
    expect(await updater.checkForUpdates()).toMatchObject({
      status: 'downloaded', latestVersion: '0.4.1', downloadedFile: join(directory, portableName('0.4.1'))
    })
    expect(updater.getState().status).toBe('downloaded')
  })

  it('waits for an in-flight check before gating and downloading', async () => {
    const { nsis, autoUpdater } = mockNsis()
    const updater = createUpdater({ app: mockApp(), env: {}, autoUpdater })
    let markStarted!: () => void
    const started = new Promise<void>(resolve => { markStarted = resolve })
    let finish!: () => void
    const gate = new Promise<void>(resolve => { finish = resolve })
    nsis.checkForUpdates.mockImplementationOnce(async () => {
      markStarted()
      await gate
      return checkResult('0.4.1')
    })

    const checking = updater.checkForUpdates(true)
    await started
    expect(updater.getState().status).toBe('checking')
    const downloading = updater.downloadUpdate()
    finish()
    await checking
    expect(await downloading).toMatchObject({ status: 'downloaded', latestVersion: '0.4.1' })
    expect(nsis.downloadUpdate).toHaveBeenCalledOnce()
  })

  it('does not install a superseded downloaded file when a silent recheck finds a newer release', async () => {
    const { nsis, autoUpdater } = mockNsis()
    const updater = createUpdater({ app: mockApp(), env: {}, autoUpdater })
    await updater.checkForUpdates()
    await updater.downloadUpdate()
    expect(updater.getState().status).toBe('downloaded')

    let markStarted!: () => void
    const started = new Promise<void>(resolve => { markStarted = resolve })
    let finish!: () => void
    const gate = new Promise<void>(resolve => { finish = resolve })
    nsis.checkForUpdates.mockImplementationOnce(async () => {
      markStarted()
      await gate
      return checkResult('0.4.4')
    })

    const checking = updater.checkForUpdates(true)
    await started
    const installing = updater.installUpdate()
    finish()
    await checking
    await installing
    expect(updater.getState()).toMatchObject({ status: 'available', latestVersion: '0.4.4' })
    expect(nsis.quitAndInstall).not.toHaveBeenCalled()
  })
})
