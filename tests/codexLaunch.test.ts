import { expect, test } from 'vitest'
import {
  CODEX_FILE_STORE_ARGS, CODEX_PLUGIN_ARGS, codexAppServerArgs, codexExecArgs
} from '../src/main/limits/probes/codexLaunch'
import { CODEX_APP_SERVER_ARGS } from '../src/main/limits/probes/codexSandbox'

const hasPluginsOff = (args: readonly string[]): boolean =>
  args.some((value, index) => value === '-c' && args[index + 1] === 'features.plugins=false')

test('every app-server launch disables the plugin sync', () => {
  expect(CODEX_PLUGIN_ARGS).toEqual(['-c', 'features.plugins=false'])
  expect(codexAppServerArgs({ fileTokenStore: true })).toEqual([
    '-c', 'features.plugins=false', '-c', 'cli_auth_credentials_store="file"', 'app-server'
  ])
  expect(codexAppServerArgs({ fileTokenStore: false })).toEqual([
    '-c', 'features.plugins=false', 'app-server'
  ])
})

test('only the file sandbox forces the file credential store', () => {
  const sandbox = codexAppServerArgs({ fileTokenStore: true })
  expect(sandbox.filter(value => value === 'cli_auth_credentials_store="file"')).toHaveLength(1)
  const keyring = codexAppServerArgs({ fileTokenStore: false })
  expect(keyring.join(' ')).not.toContain('cli_auth_credentials_store')
  expect(CODEX_FILE_STORE_ARGS).toEqual(['-c', 'cli_auth_credentials_store="file"'])
  // The exported sandbox constant is the single source the probes consume.
  expect(CODEX_APP_SERVER_ARGS).toEqual(sandbox)
})

test('never clears mcp servers through a config override', () => {
  for (const args of [
    codexAppServerArgs({ fileTokenStore: true }), codexAppServerArgs({ fileTokenStore: false }),
    codexExecArgs(['-c', 'model_reasoning_effort="low"'])
  ]) expect(args.join(' ')).not.toContain('mcp_servers')
})

test('background codex exec disables plugins and keeps the read-only ephemeral shape', () => {
  const args = codexExecArgs(['-c', 'model_reasoning_effort="low"'])
  expect(args).toEqual([
    'exec', '--ephemeral', '--skip-git-repo-check', '-s', 'read-only',
    '-c', 'features.plugins=false', '-c', 'model_reasoning_effort="low"', 'hi'
  ])
  expect(hasPluginsOff(args)).toBe(true)
  expect(codexExecArgs()).toEqual([
    'exec', '--ephemeral', '--skip-git-repo-check', '-s', 'read-only',
    '-c', 'features.plugins=false', 'hi'
  ])
})
