import type { ChannelDefinition } from '../../shared/channelTypes'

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
      title: '使用 RAM 只读账号查询代金券',
      steps: [
        '仅支持人民币结算的中国站账号，金额按 CNY 展示。',
        '在阿里云 RAM 控制台创建一个只读子账号，并只授予 bss:DescribeCoupons 权限。',
        '为该子账号创建 AccessKey，填入下方表单；AccessKey Secret 仅保存在本机加密凭证中。'
      ],
      copyableLabel: '复制最小权限策略',
      copyableText:
        '{"Version":"1","Statement":[{"Effect":"Allow","Action":["bss:DescribeCoupons"],"Resource":["*"]}]}'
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
