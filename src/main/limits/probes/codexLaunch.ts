/**
 * Single source of truth for background Codex launch parameters (SPEC 019 §2.2.1).
 *
 * `features.plugins=false` stops `codex app-server`/`exec` from syncing the official plugin
 * marketplace, which otherwise spawns `git.exe ls-remote` and a `conhost.exe` grandchild on
 * every background start.
 *
 * `cli_auth_credentials_store="file"` belongs ONLY to file-auth sandboxes. A keyring login must
 * keep its own credential store, so it never receives that flag. `-c mcp_servers={}` is
 * deliberately absent: Codex merges config recursively and would not clear lower layers.
 */

export const CODEX_PLUGIN_ARGS: readonly string[] = ['-c', 'features.plugins=false']
export const CODEX_FILE_STORE_ARGS: readonly string[] = ['-c', 'cli_auth_credentials_store="file"']

export interface CodexAppServerOptions {
  /** True only when the process reads an isolated `auth.json` inside a file sandbox. */
  fileTokenStore: boolean
}

/** Arguments for one `codex app-server` invocation. */
export function codexAppServerArgs({ fileTokenStore }: CodexAppServerOptions): string[] {
  return [
    ...CODEX_PLUGIN_ARGS,
    ...(fileTokenStore ? CODEX_FILE_STORE_ARGS : []),
    'app-server'
  ]
}

/** Arguments for a background `codex exec` wakeup. */
export function codexExecArgs(extra: readonly string[] = []): string[] {
  return [
    'exec', '--ephemeral', '--skip-git-repo-check', '-s', 'read-only',
    ...CODEX_PLUGIN_ARGS, ...extra, 'hi'
  ]
}
