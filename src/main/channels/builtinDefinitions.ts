import type { ChannelDefinition } from '../../shared/channelTypes'

/**
 * SPEC 025 §2.2.3-4 / SPEC 027 §3.2 — the minimal Aliyun policy, kept verbatim:
 * the copy button and the AI prompt must hand over exactly these bytes.
 */
const aliyunCouponPolicyText =
  '{"Version":"1","Statement":[{"Effect":"Allow","Action":["bss:DescribeCoupons"],"Resource":["*"]}]}'

/**
 * 随包内置的首批渠道定义（SPEC 025 §2.2.3-4）。
 * 这里只有数据；端点、方法、操作与认证类型仍需通过宿主 `HostChannelPolicy`。
 */
export const builtinDefinitions: ChannelDefinition[] = [
  {
    schemaVersion: 1,
    id: 'deepseek',
    version: '1.0.0',
    name: 'DeepSeek',
    color: '#4D6BFE',
    iconKey: 'deepseek',
    refreshIntervalSec: 900,
    credentials: [
      {
        key: 'apiKey',
        label: 'API Key',
        secret: true,
        placeholder: 'sk-...',
        required: true
      }
    ],
    auth: {
      type: 'bearer',
      credentialKey: 'apiKey'
    },
    requests: [
      {
        id: 'balance',
        method: 'GET',
        url: 'https://api.deepseek.com/user/balance'
      }
    ],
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
  },
  {
    schemaVersion: 1,
    id: 'aliyun-coupons',
    version: '1.0.0',
    name: '阿里云代金券',
    color: '#FF6A00',
    iconKey: 'aliyun',
    refreshIntervalSec: 1800,
    credentials: [
      {
        key: 'accessKeyId',
        label: 'AccessKey ID',
        secret: false,
        required: true
      },
      {
        key: 'accessKeySecret',
        label: 'AccessKey Secret',
        secret: true,
        required: true
      }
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
      copyableText: aliyunCouponPolicyText,
      aiPromptLabel: '复制 AI 引导提示词',
      aiPromptText: [
        '你是我的阿里云 RAM 配置助手。目标：帮我创建一个只读子用户，只用来查询阿里云中国站代金券余额，不授予任何写权限。',
        '',
        '请遵守以下约束：',
        '1. 仅适用于阿里云中国站（人民币）账号，不要混入国际站或其他云厂商的步骤。',
        '2. 使用最小权限策略，只允许 bss:DescribeCoupons。',
        '3. 建议使用只读子用户，不要让我使用主账号 AccessKey。',
        '4. 每次只给我 1 步操作指令，等我回复「完成」或「遇到问题」后再给下一步，不要一次列出全部步骤。',
        '5. 不要向我索取 AccessKey Secret，也不要把密钥写进聊天记录。',
        '',
        '在「创建权限策略」→「脚本编辑」中粘贴并保存的权限策略（可命名为 ReadCoupons）：',
        aliyunCouponPolicyText,
        '',
        'RAM 控制台链接：',
        '- 权限策略页：https://ram.console.aliyun.com/policies',
        '- RAM 用户页：https://ram.console.aliyun.com/users',
        '',
        '现在从第 1 步开始。'
      ].join('\n')
    },
    auth: {
      type: 'aliyun-acs3',
      accessKeyIdKey: 'accessKeyId',
      accessKeySecretKey: 'accessKeySecret'
    },
    requests: [
      {
        id: 'coupons',
        method: 'POST',
        url: 'https://business.aliyuncs.com/',
        query: { EffectiveOrNot: 'true' },
        acsAction: 'QueryCashCoupons',
        acsVersion: '2017-12-14'
      }
    ],
    mapping: {
      kind: 'aliyun_cash_coupons',
      requestId: 'coupons',
      currency: 'CNY'
    }
  }
]
