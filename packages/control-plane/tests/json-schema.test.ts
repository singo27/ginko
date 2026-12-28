/**
 * 运行期 JSON Schema 子集校验（docs/design/02-control/control-plane.md）。
 */
import { describe, expect, it } from 'vitest'
import { GinkoError } from '@ginko/browser-core'
import type { JsonSchema } from '@ginko/desktop-contracts'
import { validateAgainstJsonSchema } from '../src/json-schema'
import { ALL_CAPABILITY_SCHEMAS, TOOL_INPUT_SCHEMAS } from '../src/tool-schemas'

const schema: JsonSchema = {
  type: 'object',
  properties: {
    sessionId: { type: 'string' },
    limit: { type: 'integer', minimum: 1, maximum: 10 },
    enable: { type: 'boolean' },
    kind: { type: 'string', enum: ['click', 'fill'] },
    tags: { type: 'array', items: { type: 'string' } },
    patch: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        count: { type: 'number' },
      },
      required: ['name'],
      additionalProperties: false,
    },
  },
  required: ['sessionId'],
  additionalProperties: false,
}

function expectInvalid(args: unknown, message: string): void {
  try {
    validateAgainstJsonSchema(schema, args)
    throw new Error('应当抛 INVALID_INPUT')
  } catch (error) {
    expect(error).toBeInstanceOf(GinkoError)
    expect((error as GinkoError).code).toBe('INVALID_INPUT')
    expect((error as GinkoError).message).toContain(message)
  }
}

describe('validateAgainstJsonSchema', () => {
  it('接受最小合法对象', () => {
    expect(() => validateAgainstJsonSchema(schema, { sessionId: 'ses_1' })).not.toThrow()
  })

  it('拒绝非对象 / 缺必填 / 未知键', () => {
    expectInvalid([], '非数组对象')
    expectInvalid('x', '非数组对象')
    expectInvalid({}, '缺少必填字段：sessionId')
    expectInvalid({ sessionId: 'ses_1', extra: true }, '未声明字段：extra')
  })

  it('校验类型、枚举、范围与一层嵌套对象', () => {
    expectInvalid({ sessionId: 1 }, '类型应为 string')
    expectInvalid({ sessionId: 'ses_1', limit: 1.5 }, '类型应为 integer')
    expectInvalid({ sessionId: 'ses_1', limit: 0 }, '小于最小值')
    expectInvalid({ sessionId: 'ses_1', limit: 11 }, '大于最大值')
    expectInvalid({ sessionId: 'ses_1', kind: 'scroll' }, '不在枚举范围内')
    expectInvalid({ sessionId: 'ses_1', tags: ['a', 1] }, '类型应为 string')
    expectInvalid({ sessionId: 'ses_1', patch: { count: 1 } }, '缺少必填字段：patch.name')
    expectInvalid({ sessionId: 'ses_1', patch: { name: 'a', extra: 1 } }, '未声明字段：patch.extra')
    expect(() =>
      validateAgainstJsonSchema(schema, {
        sessionId: 'ses_1',
        limit: 3,
        enable: true,
        kind: 'fill',
        tags: ['a'],
        patch: { name: 'n', count: 1.5 },
      }),
    ).not.toThrow()
  })

  it('未声明 nullable: true 的可选对象字段拒绝 null；显式 nullable: true 才允许 null（如 proxy_profile_update.credential）', () => {
    expectInvalid({ sessionId: 'ses_1', patch: null }, '类型应为 object')
    expectInvalid({ sessionId: 'ses_1', enable: null }, '类型应为 boolean')
    const proxyUpdateSchema = ALL_CAPABILITY_SCHEMAS['proxy_profile_update']
    expect(proxyUpdateSchema).toBeDefined()
    expect(() =>
      validateAgainstJsonSchema(proxyUpdateSchema!, {
        profileId: 'pxp_1',
        patch: { bypassList: null },
        credential: null,
      }),
    ).not.toThrow()
  })

  it('标有 nullable: true 的标量或嵌套对象字段允许显式 null', () => {
    const nullableSchema: JsonSchema = {
      type: 'object',
      properties: {
        entityRef: { type: 'string' },
        toDay: { type: 'string', nullable: true },
        baseline: {
          type: 'object',
          nullable: true,
          properties: {
            from: { type: 'string' },
            to: { type: 'string' },
          },
          required: ['from', 'to'],
          additionalProperties: false,
        },
      },
      required: ['entityRef', 'toDay', 'baseline'],
      additionalProperties: false,
    }
    expect(() =>
      validateAgainstJsonSchema(nullableSchema, {
        entityRef: 'workspace.shop:s1',
        toDay: null,
        baseline: null,
      }),
    ).not.toThrow()
    expect(() =>
      validateAgainstJsonSchema(nullableSchema, {
        entityRef: 'workspace.shop:s1',
        toDay: '2026-08-01',
        baseline: { from: '2026-07-01', to: '2026-07-07' },
      }),
    ).not.toThrow()
  })

  it('递归校验多层嵌套 JsonSchemaObjectProperty 与数组的对象型 items', () => {
    const deepSchema: JsonSchema = {
      type: 'object',
      properties: {
        entityRef: { type: 'string' },
        ast: {
          type: 'object',
          properties: {
            window: {
              type: 'object',
              properties: {
                from: { type: 'string' },
                to: { type: 'string' },
              },
              required: ['from', 'to'],
              additionalProperties: false,
            },
            extraMeta: {
              type: 'object',
              properties: {},
              required: [],
              additionalProperties: true,
            },
          },
          required: ['window'],
          additionalProperties: false,
        },
        adAccounts: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              advertiserId: { type: 'string' },
              sessionId: { type: 'string' },
              tags: { type: 'array', items: { type: 'string' } },
            },
            required: ['advertiserId', 'sessionId'],
            additionalProperties: false,
          },
        },
      },
      required: ['entityRef', 'ast'],
      additionalProperties: false,
    }

    expect(() =>
      validateAgainstJsonSchema(deepSchema, {
        entityRef: 'workspace.shop:s1',
        ast: {
          window: { from: '2026-07-01', to: '2026-07-02' },
          extraMeta: { anyCustomKey: 123 },
        },
        adAccounts: [{ advertiserId: 'adv_1', sessionId: 'ses_2', tags: ['main'] }],
      }),
    ).not.toThrow()

    // 深层缺必填字段
    expect(() =>
      validateAgainstJsonSchema(deepSchema, {
        entityRef: 'workspace.shop:s1',
        ast: { window: { from: '2026-07-01' } },
      }),
    ).toThrow(/缺少必填字段：ast\.window\.to/)

    // 深层未声明字段
    expect(() =>
      validateAgainstJsonSchema(deepSchema, {
        entityRef: 'workspace.shop:s1',
        ast: { window: { from: '2026-07-01', to: '2026-07-02', bad: 1 } },
      }),
    ).toThrow(/未声明字段：ast\.window\.bad/)

    // 数组对象元素缺必填字段 / 未声明字段 / 子数组类型失配
    expect(() =>
      validateAgainstJsonSchema(deepSchema, {
        entityRef: 'workspace.shop:s1',
        ast: { window: { from: '2026-07-01', to: '2026-07-02' } },
        adAccounts: [{ advertiserId: 'adv_1' }],
      }),
    ).toThrow(/缺少必填字段：adAccounts\[0\]\.sessionId/)

    expect(() =>
      validateAgainstJsonSchema(deepSchema, {
        entityRef: 'workspace.shop:s1',
        ast: { window: { from: '2026-07-01', to: '2026-07-02' } },
        adAccounts: [{ advertiserId: 'adv_1', sessionId: 'ses_2', rogue: true }],
      }),
    ).toThrow(/未声明字段：adAccounts\[0\]\.rogue/)

    expect(() =>
      validateAgainstJsonSchema(deepSchema, {
        entityRef: 'workspace.shop:s1',
        ast: { window: { from: '2026-07-01', to: '2026-07-02' } },
        adAccounts: [{ advertiserId: 'adv_1', sessionId: 'ses_2', tags: [99] }],
      }),
    ).toThrow(/字段 adAccounts\[0\]\.tags\[0\] 类型应为 string/)

    // 内置 rpa_companion_syncBindings 同步校验对象数组
    const syncSchema = TOOL_INPUT_SCHEMAS['rpa_companion_syncBindings']
    expect(syncSchema).toBeDefined()
    expect(() =>
      validateAgainstJsonSchema(syncSchema!, {
        companionId: 'comp_1',
        packageId: 'alpha-commerce',
        bindings: [{ entityRef: 'workspace.shop:s1', primarySessionId: 'ses_1', sessionIds: ['ses_1', 'ses_2'] }],
      }),
    ).not.toThrow()
  })
})
