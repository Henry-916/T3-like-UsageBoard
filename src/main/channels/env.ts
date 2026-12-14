import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const ENV_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,127}$/
const REG_QUERY_TIMEOUT_MS = 1_500
const WINDOWS_ENV_KEYS = [
  'HKCU\\Environment',
  'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'
] as const

function parseRegQueryValue(stdout: string, name: string): string | undefined {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const matcher = new RegExp(`^\\s*${escaped}\\s+REG_(?:EXPAND_)?SZ\\s+(.+)$`, 'im')
  const match = stdout.match(matcher)
  const raw = match?.[1]?.trim()
  return raw && raw.length > 0 ? raw : undefined
}

async function readWindowsRegistryEnv(name: string): Promise<string | undefined> {
  for (const key of WINDOWS_ENV_KEYS) {
    try {
      const { stdout } = await execFileAsync(
        'reg.exe',
        ['query', key, '/v', name],
        { windowsHide: true, timeout: REG_QUERY_TIMEOUT_MS, encoding: 'utf8' }
      )
      const value = parseRegQueryValue(stdout, name)
      if (value) return value
    } catch {
      // Missing key/value or inaccessible registry hive: fall through safely.
    }
  }
  return undefined
}

/**
 * Reads a single host-whitelisted environment variable. Checks `process.env` first
 * and, on Windows, falls back to the user/machine registry hives so variables added
 * via `setx` or System Settings work without requiring an Explorer restart.
 */
export async function readHostEnvVar(name: string): Promise<string | undefined> {
  if (!ENV_NAME_PATTERN.test(name)) return undefined
  const direct = process.env[name]?.trim()
  if (direct) return direct
  if (process.platform === 'win32') {
    return await readWindowsRegistryEnv(name)
  }
  return undefined
}
