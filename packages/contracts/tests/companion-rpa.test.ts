import { describe, expect, it } from 'vitest'

import {
  clampCompanionMaxOldSpaceMb,
  COMPANION_HEARTBEAT_STALE_MS,
  DEFAULT_COMPANION_MAX_OLD_SPACE_MB,
  ENDPOINT_TRANSPORTS,
  MAX_COMPANION_MAX_OLD_SPACE_MB,
  MIN_COMPANION_MAX_OLD_SPACE_MB,
  validateEndpointDecl,
} from '../src'

function baseReadEndpoint(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'compass.download_file_sync',
    method: 'GET',
    origin: 'https://compass.portal-alpha.com',
    pathTemplate: '/compass_api/download_center/shop/download_file_sync',
    effect: 'read',
    response: { kind: 'text', schema: './schemas/export.json', maxBytes: 10 * 1024 * 1024 },
    ...extra,
  }
}

describe('companion-rpa contracts & EndpointDecl transport/headers（0026 Phase 1）', () => {
  it('导出心跳超时常量与传输方式闭集', () => {
    expect(COMPANION_HEARTBEAT_STALE_MS).toBe(90_000)
    expect(ENDPOINT_TRANSPORTS).toEqual(['fetch', 'xhr'])
  })

  it('接受合法 transport（fetch/xhr）与安全 headers', () => {
    const res = validateEndpointDecl(
      baseReadEndpoint({
        transport: 'xhr',
        headers: {
          'x-requested-with': 'XMLHttpRequest',
          accept: 'application/json',
        },
      }),
    )
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.decl.transport).toBe('xhr')
      expect(res.decl.headers).toEqual({
        'x-requested-with': 'XMLHttpRequest',
        accept: 'application/json',
      })
    }
  })

  it('拒绝非法 transport 值', () => {
    const res = validateEndpointDecl(baseReadEndpoint({ transport: 'axios' }))
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.issues.some((i) => i.path === 'transport')).toBe(true)
    }
  })

  it('拒绝敏感保留请求头（cookie / set-cookie / authorization / host / origin，大小写无关）', () => {
    for (const forbidden of ['Cookie', 'set-cookie', 'Authorization', 'Host', 'ORIGIN']) {
      const res = validateEndpointDecl(
        baseReadEndpoint({
          headers: { [forbidden]: 'tampered' },
        }),
      )
      expect(res.ok, `should reject header ${forbidden}`).toBe(false)
      if (!res.ok) {
        expect(res.issues.some((i) => i.path === `headers.${forbidden}`)).toBe(true)
      }
    }
  })

  it('clampCompanionMaxOldSpaceMb 默认 1024 MiB 并夹取至 [256, 4096] 安全边界', () => {
    expect(DEFAULT_COMPANION_MAX_OLD_SPACE_MB).toBe(1024)
    expect(MIN_COMPANION_MAX_OLD_SPACE_MB).toBe(256)
    expect(MAX_COMPANION_MAX_OLD_SPACE_MB).toBe(4096)
    expect(clampCompanionMaxOldSpaceMb(undefined)).toBe(1024)
    expect(clampCompanionMaxOldSpaceMb(Number.NaN)).toBe(1024)
    expect(clampCompanionMaxOldSpaceMb(64)).toBe(256)
    expect(clampCompanionMaxOldSpaceMb(1536.8)).toBe(1537)
    expect(clampCompanionMaxOldSpaceMb(16384)).toBe(4096)
  })
})
