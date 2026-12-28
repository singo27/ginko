/**
 * 平台包端点声明契约单测（v0.6.0：仅 `EndpointDecl`）。
 */
import { describe, expect, it } from 'vitest'
import {
  CSRF_SOURCES,
  ENDPOINT_BODY_ENCODINGS,
  ENDPOINT_EFFECTS,
  ENDPOINT_METHODS,
  ENDPOINT_RESPONSE_KINDS,
  validateEndpointDecl,
  type DeclIssue,
  type DeclValidationResult,
  type EndpointDecl,
} from '../src/platform-declarations'
import { validateEndpointDecl as validateEndpointFromBarrel } from '../src'

const READ_ENDPOINT: EndpointDecl = {
  id: 'compass.get_shop_info',
  method: 'GET',
  origin: 'https://fxg.portal-alpha.com',
  pathTemplate: '/api/shop/common/get_shop_info',
  effect: 'read',
  response: { kind: 'json', schema: './schemas/shop-info.json', maxBytes: 1_048_576 },
}

const SCHEMA = './schemas/shop-info.json'

function expectOk<T>(result: DeclValidationResult<T>): T {
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error(result.issues.map((entry) => entry.message).join('；'))
  return result.decl
}

function expectIssues<T>(result: DeclValidationResult<T>): DeclIssue[] {
  expect(result.ok).toBe(false)
  if (result.ok) throw new Error('期望校验失败，但声明被接受')
  return result.issues
}

function endpoint(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ...READ_ENDPOINT, ...overrides }
}

describe('端点声明闭集', () => {
  it('端点闭集与设计一致', () => {
    expect(ENDPOINT_METHODS).toEqual(['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD'])
    expect(ENDPOINT_EFFECTS).toEqual(['read', 'write'])
    expect(ENDPOINT_RESPONSE_KINDS).toEqual(['json', 'text', 'base64', 'hostFetch'])
    expect(CSRF_SOURCES).toEqual(['cookie', 'meta', 'windowVar'])
    expect(ENDPOINT_BODY_ENCODINGS).toEqual(['form', 'json'])
    expect(validateEndpointFromBarrel).toBe(validateEndpointDecl)
  })
})

describe('validateEndpointDecl', () => {
  it('接受合法端点并原样保留已声明字段（未知字段 fail-closed）', () => {
    const decl = expectOk(
      validateEndpointDecl({
        ...endpoint(),
        csrf: { source: 'cookie', name: 'csrftoken', header: 'x-csrf-token' },
        gate: { capability: 'endpoint:alpha.compass.get_shop_info', redact: ['cookie', 'authorization'] },
      }),
    )
    expect(decl.id).toBe('compass.get_shop_info')
    expect(decl.method).toBe('GET')
    expect(decl.effect).toBe('read')
    expect(decl.csrf).toEqual({ source: 'cookie', name: 'csrftoken', header: 'x-csrf-token' })
    expect(decl.gate).toEqual({
      capability: 'endpoint:alpha.compass.get_shop_info',
      redact: ['cookie', 'authorization'],
    })

    expect(
      expectIssues(validateEndpointDecl({ ...endpoint(), extra: 'ignored' })).some((e) => e.path === 'extra'),
    ).toBe(true)
    expect(
      expectIssues(
        validateEndpointDecl(endpoint({ response: { kind: 'json', schema: SCHEMA, maxBytes: 1, extra: 1 } })),
      ).some((e) => e.path === 'response.extra'),
    ).toBe(true)
  })

  it('拒绝非法输入、非 https origin（本机回环除外）、坏 pathTemplate 与非正整数 maxBytes', () => {
    for (const input of [null, undefined, 42, 'endpoint', [], true]) {
      expect(validateEndpointDecl(input).ok).toBe(false)
    }
    for (const origin of [
      'http://fxg.portal-alpha.com',
      'https://',
      'https://fxg.portal-alpha.com/api',
      'https://fxg.portal-alpha.com?x=1',
      'https://user@fxg.portal-alpha.com',
      'fxg.portal-alpha.com',
      42,
    ]) {
      expect(expectIssues(validateEndpointDecl(endpoint({ origin }))).some((e) => e.path === 'origin')).toBe(true)
    }
    expect(validateEndpointDecl(endpoint({ origin: 'http://127.0.0.1:4321' })).ok).toBe(true)

    for (const pathTemplate of [
      'api/shop',
      '/a/../b',
      'https://evil.example/x',
      '//evil.example/x',
      '/a b',
      '',
      '/a?x=1',
    ]) {
      expect(
        expectIssues(validateEndpointDecl(endpoint({ pathTemplate }))).some((e) => e.path === 'pathTemplate'),
      ).toBe(true)
    }
    for (const maxBytes of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '1024']) {
      expect(
        expectIssues(validateEndpointDecl(endpoint({ response: { kind: 'json', schema: SCHEMA, maxBytes } }))).some(
          (e) => e.path === 'response.maxBytes',
        ),
      ).toBe(true)
    }
  })

  it('校验 params / body / effect / response.schema / match / idempotency', () => {
    const params = {
      type: 'object',
      properties: {
        shop_id: { type: 'string', description: '实体 id' },
        page: { type: 'integer', minimum: 1 },
      },
      required: ['shop_id'],
      additionalProperties: false,
    }
    expect(expectOk(validateEndpointDecl(endpoint({ params }))).params?.required).toEqual(['shop_id'])
    expect(validateEndpointDecl(endpoint({ body: { encoding: 'form' } })).ok).toBe(false)
    expect(validateEndpointDecl(endpoint({ method: 'POST', body: { encoding: 'form' } })).ok).toBe(true)
    expect(validateEndpointDecl(endpoint({ method: 'DELETE', effect: 'read' })).ok).toBe(false)
    expect(validateEndpointDecl(endpoint({ method: 'DELETE', effect: 'write' })).ok).toBe(true)
    expect(validateEndpointDecl(endpoint({ response: { kind: 'json', maxBytes: 1024 } })).ok).toBe(false)
    expect(validateEndpointDecl(endpoint({ response: { kind: 'base64', maxBytes: 1024 } })).ok).toBe(true)
    expect(validateEndpointDecl(endpoint({ response: { kind: 'base64', schema: SCHEMA, maxBytes: 1024 } })).ok).toBe(
      false,
    )
    expect(
      expectOk(validateEndpointDecl(endpoint({ idempotency: { header: 'x-idempotency-key' } }))).idempotency,
    ).toEqual({ header: 'x-idempotency-key' })
  })
})
