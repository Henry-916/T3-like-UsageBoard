import { describe, expect, it } from 'vitest'
import {
  buildCanonicalQuery,
  createAcs3Nonce,
  rfc3986Encode,
  signAliyunAcs3Request
} from '../src/main/channels/auth/aliyunAcs3'

describe('ACS3-HMAC-SHA256 signer', () => {
  it('matches the official fixed signature vector', () => {
    const signed = signAliyunAcs3Request({
      accessKeyId: 'YourAccessKeyId',
      accessKeySecret: 'YourAccessKeySecret',
      host: 'ecs.cn-shanghai.aliyuncs.com',
      action: 'RunInstances',
      version: '2014-05-26',
      date: '2023-10-26T10:22:32Z',
      nonce: '3156853299f313e23d1673dc12e1703d',
      query: {
        ImageId: 'win2019_1809_x64_dtc_zh-cn_40G_alibase_20230811.vhd',
        RegionId: 'cn-shanghai'
      }
    })

    expect(signed.method).toBe('POST')
    expect(signed.url).toBe(
      'https://ecs.cn-shanghai.aliyuncs.com/?ImageId=win2019_1809_x64_dtc_zh-cn_40G_alibase_20230811.vhd&RegionId=cn-shanghai'
    )
    expect(signed.headers['x-acs-content-sha256']).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
    )
    expect(signed.headers.authorization).toBe(
      'ACS3-HMAC-SHA256 Credential=YourAccessKeyId,' +
        'SignedHeaders=host;x-acs-action;x-acs-content-sha256;x-acs-date;x-acs-signature-nonce;x-acs-version,' +
        'Signature=06563a9e1b43f5dfe96b81484da74bceab24a1d853912eee15083a6f0f3283c0'
    )
    expect(signed.headers).not.toHaveProperty('host')
  })

  it('applies RFC3986 encoding and sorts query parameters', () => {
    expect(rfc3986Encode(" !'()*~")).toBe('%20%21%27%28%29%2A~')
    expect(buildCanonicalQuery({ z: " !'()*~", a: true })).toBe('a=true&z=%20%21%27%28%29%2A~')

    const signed = signAliyunAcs3Request({
      accessKeyId: 'fake',
      accessKeySecret: 'fake',
      host: 'business.aliyuncs.com',
      action: 'QueryCashCoupons',
      version: '2017-12-14',
      query: { z: " !'()*~", a: true }
    })
    expect(signed.url).toBe(
      'https://business.aliyuncs.com/?a=true&z=%20%21%27%28%29%2A~'
    )
    expect(signed.headers['x-acs-date']).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/
    )
  })

  it('generates a fresh nonce for every signature', () => {
    const firstNonce = createAcs3Nonce()
    const secondNonce = createAcs3Nonce()
    expect(firstNonce).not.toBe(secondNonce)
    expect(firstNonce).toMatch(/^[0-9a-f-]{36}$/)

    const input = {
      accessKeyId: 'fake',
      accessKeySecret: 'fake',
      host: 'business.aliyuncs.com',
      action: 'QueryCashCoupons',
      version: '2017-12-14',
      query: { EffectiveOrNot: 'true' }
    }
    const first = signAliyunAcs3Request(input)
    const second = signAliyunAcs3Request(input)
    expect(first.headers['x-acs-signature-nonce']).not.toBe(
      second.headers['x-acs-signature-nonce']
    )
    expect(first.headers.authorization).not.toBe(second.headers.authorization)
  })

  it('keeps the AccessKey secret out of the URL and unsigned data', () => {
    const signed = signAliyunAcs3Request({
      accessKeyId: 'test-id',
      accessKeySecret: 'test-secret',
      host: 'business.aliyuncs.com',
      action: 'QueryCashCoupons',
      version: '2017-12-14',
      query: { EffectiveOrNot: 'true' }
    })
    expect(signed.url).not.toContain('test-secret')
    expect(JSON.stringify(signed.headers)).not.toContain('test-secret')
    expect(signed.headers.authorization).toContain('Credential=test-id')
  })
})
