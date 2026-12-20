# SPEC 037: Antigravity Unified / Legacy 双槽位凭据适配

## 1. 目标

适配 Antigravity 2.42.0 / `agy` 1.6.1 的 `slottedTokenStorage` 双槽位机制，使当前账号识别、同槽与跨槽切换（含原子回滚）、活跃/离线额度探测及新增账号登录均正确支持 `unified` 与 `legacy` 两套槽位。

## 2. 允许修改的文件与硬契约

### 源码范围
1. `src/main/accounts/antigravityToken.ts`
2. `src/main/accounts/windowsCredentials.ts`
3. `src/main/accounts/switchAccount.ts`
4. `src/main/accounts/antigravityCli.ts`
5. `src/main/limits/probes/antigravity.ts`
6. `src/main/accounts/loginManager.ts`
7. `src/main/accounts/discovery.ts`
8. `src/main/accounts/service.ts`
9. `src/main/index.ts`

### 测试范围
1. `tests/windowsCredentials.test.ts`
2. `tests/switchAccount.test.ts`
3. `tests/antigravityCli.test.ts`
4. `tests/antigravityLimits.test.ts`
5. `tests/accountLogin.test.ts`
6. `tests/accountsService.test.ts`

### 接口与行为硬契约

#### 2.1 Token 判定（`antigravityToken.ts`）
- 导出 `AntigravityCredentialSlot = 'legacy' | 'unified'`。
- 导出 `isUnifiedAntigravityToken(value: unknown): boolean`：当且仅当 `value` 为非空对象且 `(value as Record<string, unknown>).unified === true` 返回 `true`。
- 导出 `antigravityTokenSlot(value: unknown): AntigravityCredentialSlot`：返回 `'unified'` 或 `'legacy'`。

#### 2.2 双槽位 Windows CredMan 传输与活跃槽位判定（`windowsCredentials.ts`）
- C# `AntigravityCredential` 支持双目标映射：
  - `'legacy'`（或空串）→ `gemini:antigravity`
  - `'unified'` → `gemini:antigravity-unified`
  - 其他值直接抛 `ArgumentException`。
- 新增 `CredDeleteW` P/Invoke 与 `Delete(string slot)`（Win32 错误 `1168` / `ERROR_NOT_FOUND` 视作成功幂等返回）。
- PowerShell helper 协议扩展：
  - `read`、`write`、`compareAndWrite` 支持可选字段 `slot`（`'unified'` 时发送 `slot: 'unified'`，`'legacy'` 或省略时走旧目标以保持既有测试帧兼容）。
  - 新增 `delete` 操作（接收 `slot`，响应 `{ id, ok: true }`）。
  - `readOnce(slot)` 只读降级同样按 `slot` 调用 `[AntigravityCredential]::Read('<slot>')`。
- 导出函数：
  - `antigravityUnifiedSessionFlagPath(home = homedir()): string` → `join(home, '.gemini', 'antigravity-unified-session')`。
  - `detectActiveAntigravitySlot(flagPath = antigravityUnifiedSessionFlagPath()): Promise<AntigravityCredentialSlot>`：`lstat(flagPath)` 存在返回 `'unified'`，`ENOENT` 返回 `'legacy'`，其余错误上抛。
  - `readAntigravityCredential(slot: AntigravityCredentialSlot = 'legacy'): Promise<WindowsCredential | undefined>`
  - `writeAntigravityCredential(entry: WindowsCredential, slot: AntigravityCredentialSlot = 'legacy'): Promise<void>`
  - `compareAndWriteAntigravityCredential(expected: Buffer, next: Buffer, slot: AntigravityCredentialSlot = 'legacy'): Promise<boolean>`
  - `deleteAntigravityCredential(slot: AntigravityCredentialSlot): Promise<void>`
  - `readActiveAntigravityCredential(flagPath = antigravityUnifiedSessionFlagPath()): Promise<(WindowsCredential & { slot: AntigravityCredentialSlot }) | undefined>`：先按 `detectActiveAntigravitySlot(flagPath)` 判定槽位，再读取对应 CredMan 目标。

#### 2.3 同槽与跨槽切换事务（`switchAccount.ts` + `index.ts`）
- `prepareAntigravitySwitch(target: Buffer, cacheFiles: string[], store: AntigravitySwitchStore)`：
  - `AntigravitySwitchStore` 包含 `{ flagPath: string; read(slot); compareWrite(slot, expected, next); write(slot, value); remove(slot) }`。
  - `prepare` 阶段：
    - 通过 `lstat(store.flagPath)` 判定 `fromSlot`：`ENOENT` → `'legacy'`；常规文件（≤ 64 KiB）→ `'unified'` 并缓存原文件内容；非普通文件直接报错拒绝。
    - 读取 `before = await store.read(fromSlot)`（缺失则抛错），`original = before.blob`。
    - 解析 `target` 判定 `toSlot = antigravityTokenSlot(parsed)`。
    - 当 `fromSlot !== toSlot` 时预读 `previousTarget = await store.read(toSlot)`。
    - 预读 `cacheFiles`（保持现有校验）。
  - `apply` 阶段：
    - **同槽（`fromSlot === toSlot`）**：调用 `store.compareWrite(fromSlot, before.blob, target)`，返回 `false` 时抛错；随后删除 `cacheFiles`。
    - **跨槽（`fromSlot !== toSlot`）**：
      1. 复检 `store.flagPath` 状态仍匹配 `fromSlot`、`store.read(fromSlot)` 字节等于 `before.blob`、`store.read(toSlot)` 字节仍匹配 `previousTarget`（或同为 `undefined`）。
      2. **先写目标槽位**：`store.write(toSlot, { userName: previousTarget?.userName || (toSlot === 'unified' ? 'antigravity-unified' : 'antigravity'), comment: previousTarget?.comment, persist: previousTarget?.persist || before.persist || 2, blob: target })`。
      3. **再切标记文件**：`toSlot === 'unified'` 时 `writeFileAtomic(store.flagPath, Buffer.alloc(0))`；`toSlot === 'legacy'` 时 `rm(store.flagPath)`。
      4. 最后删除 `cacheFiles`。
  - `restore` 阶段（任一步失败或应用重启失败触发）：
    - 同槽：仅当当前字节非外部新写入时将 `before` 写回 `fromSlot`。
    - 跨槽：**先恢复 `store.flagPath`**（回 `'unified'` 写回原内容，回 `'legacy'` 删除标记文件），**再恢复 `toSlot`**（校验当前仍为 `target` 后写回 `previousTarget` 或调用 `store.remove(toSlot)`）。
    - 恢复已删的 `cacheFiles`；任一恢复失败抛 `Rollback incomplete`（由 `runAccountSwitch` 转为 `SwitchRollbackError`）。
- `index.ts`：
  - `createAccountService` 注入 `readAntigravityCredential: readActiveAntigravityCredential`。
  - `switchAccount` 中计算 `unifiedFlagPath = antigravityUnifiedSessionFlagPath()`，将 `unifiedFlagPath` 与 `cacheFiles` 一并经过 `assertSwitchPath` 校验，并传入 `prepareAntigravitySwitch`。

#### 2.4 沙箱探测兼容（`antigravityCli.ts` + `probes/antigravity.ts`）
- `antigravityCli.ts` 常量与路径：
  - `AGY_TOKEN_RELATIVE_PATH = join('.gemini', 'antigravity-cli', 'antigravity-oauth-token')`
  - `AGY_UNIFIED_TOKEN_RELATIVE_PATH = join('.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified')`
  - `AGY_NATIVE_UNIFIED_FLAG_RELATIVE_PATH = join('.gemini', 'antigravity-unified-session')`
  - `AGY_FILE_UNIFIED_FLAG_RELATIVE_PATH = join('.gemini', 'antigravity-cli', 'antigravity-oauth-token-unified-session')`
- `createAgyScratch(options)`：
  - `AgyScratchOptions` 增加 `unified?: boolean`。
  - `mode: 'native'`：当 `options.unified === true` 时，创建 `join(root, AGY_NATIVE_UNIFIED_FLAG_RELATIVE_PATH)`（空文件，`mode: 0o600`）。
  - `mode: 'file'`：按 `isUnifiedAntigravityToken(credential)` 决定落盘路径：
    - `unified === true`：写 `AGY_UNIFIED_TOKEN_RELATIVE_PATH` 并创建 `AGY_FILE_UNIFIED_FLAG_RELATIVE_PATH`（`mode: 0o600`）。
    - `unified === false`：写 `AGY_TOKEN_RELATIVE_PATH`（不创建标记文件）。
  - `AgyScratch` 可记录 `tokenPaths?: string[]`（或 `tokenPath` + 辅助路径），保证：
    - `readAgyScratchToken(scratch)` 优先读取目标槽位文件，并兼容检测 `agy` 刷新时写出的 `AGY_UNIFIED_TOKEN_RELATIVE_PATH`（若原 seeded 为 legacy 但被升级为 unified）。
    - `unlinkAgyScratchToken(scratch)` 必须清理 `AGY_TOKEN_RELATIVE_PATH` 与 `AGY_UNIFIED_TOKEN_RELATIVE_PATH` 两个路径（`ENOENT` 视作已清理），确保无任何明文 token 残留。
- `probes/antigravity.ts`：
  - `runActive` 解码 `account.currentCredential ?? account.credentialSource?.currentCredential`，将 `unified: isUnifiedAntigravityToken(decoded)` 传入 `createAgyScratch({ mode: 'native', unified, ... })`。

#### 2.5 登录与发现兼容（`loginManager.ts` + `discovery.ts` + `service.ts`）
- `loginManager.ts`：
  - Antigravity 登录子进程环境加入 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1'`（保留现有 `GEMINI_HOME`、`SSH_CONNECTION`、`AGY_CLI_DISABLE_AUTO_UPDATE`）。
  - `findAgyCredential(root)` 搜索顺序改为 `['antigravity-oauth-token-unified', 'antigravity-oauth-token', 'acp_token.json']`。
- `discovery.ts`：`credentials.antigravity` 改为 `['antigravity-oauth-token-unified', 'antigravity-oauth-token', 'acp_token.json']`。
- `service.ts`：`antigravityCredential(name)` 同时接受 `'antigravity-oauth-token-unified'`、`'antigravity-oauth-token'`、`'acp_token.json'`。

## 3. Non-Goals

- 不修改前端 UI、IPC 通道签名或 `src/shared/types.ts` 字段。
- 不强杀独立运行的 `agy.exe` CLI 进程（进程管理仅维持现有 `Antigravity.exe` 进程树逻辑）。
- 不修改 Codex / Claude / OpenCode 账号切换与探测逻辑。
- 不修改 Antigravity 用量日志读取器（`src/main/usage/readers/antigravity.ts`）。
- 不做版本发布或本地打包安装（由主代理后续按需执行）。

## 4. 测试预算

每条核心契约 1 个聚焦测试，不堆砌样板断言：
1. `tests/windowsCredentials.test.ts`：覆盖 `slot: 'unified'` 读/写/CAS/`delete` 帧与 C# 双目标脚本，以及 `detectActiveAntigravitySlot` / `readActiveAntigravityCredential`（临时目录模拟标记文件有无）。
2. `tests/switchAccount.test.ts`：覆盖 3 个新增场景——(a) unified → unified 同槽切换，(b) unified → legacy 跨槽切换及重启失败完整回滚（恢复标记文件与删除新建 legacy 槽位），(c) legacy → unified 跨槽切换及保留/回滚既有目标槽位。
3. `tests/antigravityCli.test.ts`：覆盖 `native + unified` 标记创建、`file + unified` 写 `-unified` 与 `-unified-session`、以及 `unlinkAgyScratchToken` 双文件清理与 `readAgyScratchToken` 读取。
4. `tests/antigravityLimits.test.ts`：覆盖 `runActive` 传入 unified `currentCredential` 时向沙箱写入 `.gemini/antigravity-unified-session`。
5. `tests/accountLogin.test.ts`：覆盖登录产出 `antigravity-oauth-token-unified` 且环境带 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`。
6. `tests/accountsService.test.ts`：覆盖 `antigravity-oauth-token-unified` 被 `addManagedAccount` / 发现识别。

## 5. Done 定义

以下命令全部退出码为 `0`：
1. `pnpm typecheck`
2. `pnpm test`
3. `pnpm build`
