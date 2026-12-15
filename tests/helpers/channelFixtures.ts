import type { ChannelDefinition } from '../../src/shared/channelTypes'

/**
 * SPEC 032 §2.4 — the first-party rule bodies, as test fixtures.
 *
 * The app no longer preinstalls any channel (SPEC 032 §2.2), so a test that needs the DeepSeek or
 * Aliyun rule can no longer read it out of `builtinDefinitions`. These two fixtures are the exact
 * signed bodies published by the rule library at `sequence: 5` — `deepseek@1.0.0` and
 * `aliyun-coupons@1.0.1` (whose setup guide carries the new AI prompt) — so the engine, service and
 * UI suites keep asserting against the real shape instead of a hand-widened copy.
 *
 * They are data only: every endpoint below is still authorized by `hostChannelPolicies`.
 */

/** `deepseek@1.0.0` — bearer API key, one GET to the official balance endpoint. */
export const deepseekFixture: ChannelDefinition = {
  schemaVersion: 1,
  id: 'deepseek',
  version: '1.0.0',
  name: 'DeepSeek',
  color: '#4D6BFE',
  refreshIntervalSec: 900,
  credentials: [
    { key: 'apiKey', label: 'API Key', secret: true, placeholder: 'sk-...', required: true }
  ],
  auth: { type: 'bearer', credentialKey: 'apiKey' },
  requests: [{ id: 'balance', method: 'GET', url: 'https://api.deepseek.com/user/balance' }],
  mapping: {
    kind: 'wallet_balance',
    requestId: 'balance',
    sourceMode: 'array',
    itemsPath: 'balance_infos',
    currencyPath: 'currency',
    totalPath: 'total_balance',
    cashPath: 'topped_up_balance',
    grantPath: 'granted_balance',
    availablePath: 'is_available',
    unit: 'major'
  }
}

const aliyunPolicy =
  '{"Version":"1","Statement":[{"Effect":"Allow","Action":["bss:DescribeCoupons"],"Resource":["*"]}]}'

/** `aliyun-coupons@1.0.1` — ACS3-signed POST, including the v0.8.1 AI prompt. */
export const aliyunCouponsFixture: ChannelDefinition = {
  schemaVersion: 1,
  id: 'aliyun-coupons',
  version: '1.0.1',
  name: '阿里云代金券',
  color: '#FF6A00',
  refreshIntervalSec: 1800,
  credentials: [
    { key: 'accessKeyId', label: 'AccessKey ID', secret: false, required: true },
    { key: 'accessKeySecret', label: 'AccessKey Secret', secret: true, required: true }
  ],
  setupGuide: {
    title: '如何获取 AccessKey？',
    note: '仅支持阿里云中国站人民币账号。建议使用只读子用户，勿使用主账号 AccessKey。',
    steps: [
      '打开「权限策略」页，点击「创建权限策略」→ 切到「脚本编辑」，粘贴下方权限策略并保存（如命名为 ReadCoupons）。',
      '打开「RAM 用户」页，点击「创建用户」，勾选「使用永久 AccessKey 访问」，创建后保存 AccessKey ID 与 Secret。',
      '在用户列表找到该用户，点击「添加权限」→ 切到「自定义策略」，勾选刚创建的策略并确认。',
      '将 AccessKey ID 与 Secret 填入上方表单。'
    ],
    links: [
      { label: '打开权限策略页', url: 'https://ram.console.aliyun.com/policies' },
      { label: '打开 RAM 用户页', url: 'https://ram.console.aliyun.com/users' }
    ],
    copyableLabel: '复制权限策略',
    copyableText: aliyunPolicy,
    aiPromptLabel: '复制 AI 引导提示词',
    aiPromptText: '请帮我在阿里云中国站（人民币账号）创建一个只读 RAM 子用户并获取 AccessKey，' +
      '仅用于本地工具查询代金券余额。\n\n规则：\n' +
      '1. 仅限阿里云中国站，创建新的只读子用户，不要使用主账号 AccessKey，也不要授予任何写权限。\n' +
      '2. 最小权限策略（脚本编辑中粘贴，可命名为 ReadCoupons）：\n' +
      `${aliyunPolicy}\n` +
      '3. 控制台入口：\n' +
      '- 权限策略：https://ram.console.aliyun.com/policies\n' +
      '- RAM 用户：https://ram.console.aliyun.com/users\n' +
      '4. 如果你能操作浏览器或已配置工具，可协助我推进流程（登录与查看密钥由我本人操作）；' +
      '否则每次只给我 1 步操作指令，等我回复「完成」或「遇到问题」再继续。\n' +
      '5. 提醒我 AccessKey Secret 创建后仅展示一次；绝对不要向我索取密钥，' +
      '也不要把密钥写入聊天记录或文件。\n\n现在从第 1 步开始。'
  },
  auth: { type: 'aliyun-acs3', accessKeyIdKey: 'accessKeyId', accessKeySecretKey: 'accessKeySecret' },
  requests: [{
    id: 'coupons',
    method: 'POST',
    url: 'https://business.aliyuncs.com/',
    query: { EffectiveOrNot: 'true' },
    acsAction: 'QueryCashCoupons',
    acsVersion: '2017-12-14'
  }],
  mapping: { kind: 'aliyun_cash_coupons', requestId: 'coupons', currency: 'CNY' }
}
