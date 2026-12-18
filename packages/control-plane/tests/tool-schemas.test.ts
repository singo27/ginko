/**
 * MCP 工具 Schema 与目标元数据契约测试（mcp-protocol §2 / §3.1 / §4；I2 / I13 / I16）。
 *
 * 覆盖：
 * - `loadCatalog(M1_CAPABILITY_SPECS)` 真实目录派生 `tools/list`：不含 human-only / viewAction；
 * - 每个工具的 description / inputSchema 形状合法，且 required 均在 properties 内声明；
 * - 关键工具（page.snapshot / session.create / page.navigate / find.stop 等）的 Schema 与
 *   `src/shared/protocol.ts` `CommandMap` 入参一致；
 * - 非 `read` 工具由生成器统一附加可选 `confirmationId`，静态表内不重复该字段；
 * - `TOOL_INPUT_SCHEMAS` 与工具面双向一致、不含 `confirmationId`；
 * - `TOOL_REQUIRES_TARGET` 覆盖全部工具，noTarget 白名单与显式目标能力分类正确；
 * - 缺 schema / 缺目标元数据的能力让 `buildToolList` 抛 `INVALID_INPUT`（防漏配）。
 *
 * 运行：`node node_modules/vitest/vitest.mjs run tests/control/tool-schemas.test.ts`
 */
import { describe, expect, it } from 'vitest'

import { CapabilityRegistry, type CapabilityInfo } from '../src/capabilities'
import { M1_CAPABILITY_SPECS } from '../src/capability-catalog'
import {
  ALL_CAPABILITY_SCHEMAS,
  buildRequiresTargetMap,
  buildToolList,
  HUMAN_AND_VIEW_SCHEMAS,
  TOOL_INPUT_SCHEMAS,
  toolRequiresTarget,
} from '../src/tool-schemas'
import type { JsonSchema, JsonSchemaProperty } from '../src/tool-schemas'
import { validateAgainstJsonSchema } from '../src/json-schema'
import { GinkoError, IDENTITY_COLOR_TOKENS } from '@ginko/browser-core'
import type { CommandName } from '@ginko/contracts'

/** 静态目录即可派生 tools/list，无需绑定 handler。 */
const registry = new CapabilityRegistry().loadCatalog(M1_CAPABILITY_SPECS)
const capabilities = registry.list()
const exposedCapabilities = capabilities.filter((capability) => !capability.humanOnly && !capability.viewAction)
const tools = buildToolList(capabilities)
const toolNames = tools.map((tool) => tool.name).sort()
const descriptionById = new Map<string, string>(
  capabilities.map((capability): [string, string] => [capability.id, capability.description]),
)

/** 取 Schema（缺项直接抛，避免测试里散落 `!` 非空断言）。 */
function schemaOf(id: string): JsonSchema {
  const schema = TOOL_INPUT_SCHEMAS[id]
  if (schema === undefined) throw new Error(`测试取 schema 失败：${id}`)
  return schema
}

/** 取叶子属性（嵌套对象属性不属于叶子，本测试只断言标量 / 枚举字段）。 */
function leafOf(id: string, key: string): JsonSchemaProperty {
  const property = schemaOf(id).properties[key]
  if (property === undefined) throw new Error(`测试取属性失败：${id}.${key}`)
  if (property.type === 'object' && 'properties' in property) {
    throw new Error(`测试取属性失败：${id}.${key} 是嵌套对象属性`)
  }
  return property as JsonSchemaProperty
}

/** 构造假能力（用于防漏配负例）。 */
function fakeCapability(overrides: Pick<CapabilityInfo, 'id'> & Partial<Omit<CapabilityInfo, 'id'>>): CapabilityInfo {
  return {
    tier: 'read',
    description: '测试用假能力',
    humanOnly: false,
    viewAction: false,
    companionOnly: false,
    targetKind: 'none',
    ...overrides,
  }
}

/** `CommandMap` 中 `Record<string, never>` 入参的能力（空对象 Schema）。 */
const EMPTY_INPUT_CAPABILITIES = [
  'session.list',
  'proxy.profile.list',
  'settings.get',
  'grant.list',
  'grant.capabilities',
  'ginko.overview',
]

/** 纯净底座静态交付 MCP 工具集（48 条，含 5 条 companionOnly，零内置 `data.*`）。 */
const M1_PROTOCOL_TOOLS = [
  'session.list',
  'session.status',
  'session.create',
  'session.update',
  'proxy.profile.list',
  'tab.list',
  'tab.open',
  'tab.close',
  'tab.activate',
  'tab.requestLend',
  'tab.release',
  'page.navigate',
  'page.back',
  'page.forward',
  'page.reload',
  'page.snapshot',
  'page.read',
  'page.console',
  'page.network',
  'page.screenshot',
  'page.act',
  'page.findInPage',
  'page.wait',
  'page.evaluate',
  'bookmark.list',
  'bookmark.tree',
  'bookmark.createFolder',
  'bookmark.update',
  'bookmark.move',
  'bookmark.add',
  'bookmark.remove',
  'history.search',
  'history.clear',
  'download.list',
  'settings.get',
  'settings.update',
  'grant.list',
  'grant.capabilities',
  'ginko.overview',
  'pkg.skill',
  'grant.request',
  'grant.revoke',
  'confirmation.status',
  'platform.identityProbe',
  'platform.signedFetch',
  'platform.downloadFile',
  'rpa.companion.reportState',
  'rpa.companion.syncBindings',
] as const

/** 允许的属性类型集合（JSON Schema 子集）。 */
const PROPERTY_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object'])

describe('MCP 工具清单（tools/list 派生）', () => {
  it('只暴露非 human-only、非 viewAction 能力，session.delete 不在列表', () => {
    // 工具清单必须与注册表过滤结果逐项一致（顺序保持注册顺序）
    expect(tools.map((tool) => tool.name)).toEqual(exposedCapabilities.map((capability) => capability.id))
    expect(tools.length).toBeGreaterThan(0)

    const names = new Set(tools.map((tool) => tool.name))
    const neverExposed = [
      // human-only（I16）
      'session.delete',
      'session.togglePin',
      'session.reorder',
      'session.showMenu',
      'session.inspectExposure',
      'proxy.profile.create',
      'proxy.profile.update',
      'proxy.profile.delete',
      'pairing.list',
      'pairing.create',
      'pairing.revoke',
      'pairing.delete',
      'confirmation.list',
      'confirmation.approve',
      'confirmation.reject',
      // 人的地址栏动作（home 目标由 main 从偏好解析，客户端只许 page.navigate）
      'nav.home',
      'nav.back',
      'nav.forward',
      'nav.reload',
      'nav.stop',
      'find.start',
      'find.update',
      'find.next',
      'find.stop',
      'migrate.chromeBookmarks',
      'migrate.chromeHistory',
      'migrate.chromePasswords',
      'password.list',
      'password.save',
      'password.update',
      'password.remove',
      'password.reveal',
      'password.resolvePrompt',
      'password.applyAutofill',
      'download.open',
      'download.showInFolder',
      'history.list',
      'app.setDefaultBrowser',
      'app.clearSiteData',
      'devtools.toggle',
      'devtools.inspect',
      // 标签条结构 / 窗口级切换（decisions/0035：人的壳层动作，客户端只许开 / 关 / 激活自有标签）
      'tab.togglePin',
      'tab.toggleMute',
      'tab.reorder',
      'tab.closeOthers',
      'tab.activateIndex',
      'tab.cycle',
      'tab.showMenu',
      'tab.restoreRecentlyClosed',
      // viewAction（I13：纯视图 / 窗口管理不注册为业务能力、不导出工具）
      'layout.reportViewport',
      'nav.go',
      'ui.setViewMode',
      'ui.setContent',
      'ui.openSurface',
      'ui.reportSurfaceMetrics',
      'ui.moveSurface',
      'ui.pointerDown',
      'ui.closeSurface',
      'ui.setThemePreference',
      'notice.raise',
      'notice.dismiss',
      'notice.setExpanded',
      'session.switch',
      'nav.zoom',
      'app.newWindow',
      'app.closeWindow',
    ]
    for (const id of neverExposed) {
      expect(names.has(id), `${id} 不应出现在 tools/list`).toBe(false)
    }
    expect(names.has('session.delete'), 'session.delete 是 human-only，必须物理不存在').toBe(false)
  })

  it('tools/list 与 mcp-protocol.md §3.1 M1 工具表 100% 一致', () => {
    expect([...toolNames].sort()).toEqual([...M1_PROTOCOL_TOOLS].sort())
    expect(tools.length).toBe(M1_PROTOCOL_TOOLS.length)
  })

  it('每个工具都有非空 description 与合法 inputSchema', () => {
    for (const tool of tools) {
      // description 由注册表单一真源派生，不允许空串（否则 harness 无从判断工具用途）
      expect(tool.description.trim().length, `${tool.name} 的 description 为空`).toBeGreaterThan(0)
      expect(tool.description).toBe(descriptionById.get(tool.name))

      const schema = tool.inputSchema
      expect(schema.type, `${tool.name} inputSchema.type`).toBe('object')
      expect(schema.additionalProperties, `${tool.name} inputSchema.additionalProperties`).toBe(false)
      expect(Array.isArray(schema.required), `${tool.name} inputSchema.required`).toBe(true)
      expect(typeof schema.properties, `${tool.name} inputSchema.properties`).toBe('object')

      for (const key of schema.required) {
        expect(Object.hasOwn(schema.properties, key), `${tool.name}.required 含未声明属性 ${key}`).toBe(true)
      }
      for (const [key, property] of Object.entries(schema.properties)) {
        expect(PROPERTY_TYPES.has(property.type), `${tool.name}.${key} 类型非法`).toBe(true)
        if (property.type === 'object' && 'properties' in property) {
          // 一层嵌套对象：patch / proxy 的形状必须闭合，避免 harness 传野字段
          expect(property.additionalProperties, `${tool.name}.${key} 嵌套对象必须闭合`).toBe(false)
          expect(Array.isArray(property.required), `${tool.name}.${key} 嵌套 required`).toBe(true)
          for (const nestedKey of property.required) {
            expect(
              Object.hasOwn(property.properties, nestedKey),
              `${tool.name}.${key}.required 含未声明属性 ${nestedKey}`,
            ).toBe(true)
          }
        }
      }
    }
  })

  it('关键工具 schema 的 required 与 properties 与 CommandMap 入参一致', () => {
    // page.snapshot：读既有标签快照，tabId 必填（I2），mode 可选
    const pageSnapshot = schemaOf('page.snapshot')
    expect(pageSnapshot.required).toContain('tabId')
    expect(pageSnapshot.properties['tabId']?.type).toBe('string')
    expect(leafOf('page.snapshot', 'mode').enum).toEqual(['interactive', 'full'])
    expect(pageSnapshot.required).not.toContain('mode')

    // page.read：读既有标签正文或标题大纲，tabId 必填（I2），mode / maxChars 可选
    const pageRead = schemaOf('page.read')
    expect(pageRead.required).toEqual(['tabId'])
    expect(pageRead.additionalProperties).toBe(false)
    expect(leafOf('page.read', 'mode').enum).toEqual(['text', 'outline'])
    expect(leafOf('page.read', 'maxChars').type).toBe('integer')
    expect(leafOf('page.read', 'maxChars').minimum).toBe(1)

    // page.act：7 原语（含 hover）与可选 clickCount（1 | 2）
    const pageAct = schemaOf('page.act')
    expect(pageAct.required.sort()).toEqual(['kind', 'ref', 'tabId'])
    expect(pageAct.additionalProperties).toBe(false)
    expect(leafOf('page.act', 'kind').enum).toEqual(['click', 'hover', 'fill', 'type', 'press', 'scroll', 'select'])
    expect(leafOf('page.act', 'clickCount').type).toBe('integer')
    expect(leafOf('page.act', 'clickCount').enum).toEqual([1, 2])

    // 运行期 schema 校验：合法入参放行，非法枚举/超界/未知字段拒绝
    expect(() => validateAgainstJsonSchema(pageSnapshot, { tabId: 'tab_1', mode: 'interactive' })).not.toThrow()
    expect(() => validateAgainstJsonSchema(pageSnapshot, { tabId: 'tab_1', mode: 'invalid' })).toThrow(GinkoError)
    expect(() => validateAgainstJsonSchema(pageRead, { tabId: 'tab_1', mode: 'outline', maxChars: 2048 })).not.toThrow()
    expect(() => validateAgainstJsonSchema(pageRead, { mode: 'text' })).toThrow(GinkoError)
    expect(() => validateAgainstJsonSchema(pageRead, { tabId: 'tab_1', maxChars: 0 })).toThrow(GinkoError)
    expect(() => validateAgainstJsonSchema(pageAct, { tabId: 'tab_1', kind: 'hover', ref: 'g1:e1' })).not.toThrow()
    expect(() =>
      validateAgainstJsonSchema(pageAct, { tabId: 'tab_1', kind: 'click', ref: 'g1:e1', clickCount: 2 }),
    ).not.toThrow()
    expect(() =>
      validateAgainstJsonSchema(pageAct, { tabId: 'tab_1', kind: 'click', ref: 'g1:e1', clickCount: 3 }),
    ).toThrow(GinkoError)

    // session.create：名称必填，色 / 代理 / UA 可选；color 为 10 个命名 token（session-model §2.1）
    const sessionCreate = schemaOf('session.create')
    expect(sessionCreate.required).toContain('name')
    expect(sessionCreate.required).not.toContain('color')
    expect(Object.keys(sessionCreate.properties).sort()).toEqual(
      ['accountHint', 'color', 'name', 'proxy', 'userAgent'].sort(),
    )
    const colorProp = leafOf('session.create', 'color')
    expect(colorProp.enum).toEqual([...IDENTITY_COLOR_TOKENS])
    for (const token of IDENTITY_COLOR_TOKENS) {
      expect(colorProp.description).toContain(token)
    }
    expect(colorProp.description).not.toContain('#E8590C')

    // page.navigate：显式标签 + URL；不得出现 pasteMode（I8 只能经决定通道放行）
    const pageNavigate = schemaOf('page.navigate')
    expect(pageNavigate.required.sort()).toEqual(['tabId', 'url'].sort())
    expect(
      (pageNavigate.properties as Record<string, unknown>).pasteMode,
      'pasteMode 不得出现在工具 schema',
    ).toBeUndefined()
    // 地址栏动作 nav.go 属于人：MCP 工具面物理不存在
    const toolNames = new Set(tools.map((tool) => tool.name))
    expect(toolNames.has('nav.go'), 'nav.go 不应出现在 tools/list').toBe(false)
    expect(toolNames.has('page.navigate'), 'page.navigate 应出现在 tools/list').toBe(true)

    expect(toolNames.has('find.stop'), 'find.stop 不应出现在 tools/list').toBe(false)
    expect(toolNames.has('history.search'), 'history.search 应出现在 tools/list').toBe(true)
    expect(toolNames.has('history.list'), 'history.list 不应出现在 tools/list').toBe(false)

    // session.update：sessionId + patch 必填；patch 是一层嵌套对象
    const sessionUpdate = schemaOf('session.update')
    expect(sessionUpdate.required).toEqual(['sessionId', 'patch'])
    const updatePatch = sessionUpdate.properties['patch']
    expect(updatePatch?.type).toBe('object')
    if (updatePatch?.type === 'object' && 'properties' in updatePatch) {
      expect(Object.keys(updatePatch.properties).sort()).toEqual(
        ['accountHint', 'color', 'name', 'proxy', 'userAgent'].sort(),
      )
      expect(updatePatch.required).toEqual([])
    }

    // settings.update：patch 必填
    const settingsUpdate = schemaOf('settings.update')
    expect(settingsUpdate.required).toEqual(['patch'])

    // tab.open：枚举入参；sessionId 必填
    expect(leafOf('tab.open', 'render').enum).toEqual(['visible', 'background'])
    expect(schemaOf('tab.open').required).toContain('sessionId')
    expect(schemaOf('bookmark.list').required).toEqual([])
    expect(leafOf('bookmark.list', 'scope').enum).toEqual(['session', 'global'])
    // I2 / 0061：书签树与文件夹支持 scope='global' 省略 sessionId，否则由 ControlGate 强制显式传 sessionId
    expect(schemaOf('bookmark.tree').required).toEqual([])
    expect(schemaOf('bookmark.createFolder').required.sort()).toEqual(['root', 'title'].sort())
    expect(schemaOf('bookmark.update').required).toEqual(['bookmarkId'])
    expect(schemaOf('bookmark.move').required.sort()).toEqual(['bookmarkId', 'parentId', 'root'].sort())
    expect(schemaOf('bookmark.add').required.sort()).toEqual(['title', 'url'].sort())
    expect(schemaOf('bookmark.remove').required).toEqual(['bookmarkId'])
    expect(schemaOf('history.search').required).toEqual(['sessionId'])
    expect(schemaOf('history.clear').required).toEqual(['sessionId'])
    expect(schemaOf('download.list').required).toEqual(['sessionId'])
    expect(schemaOf('session.status').required).toEqual(['sessionId'])
    expect(schemaOf('page.back').required).toEqual(['tabId'])
    expect(schemaOf('page.findInPage').required.sort()).toEqual(['query', 'tabId'].sort())
    const pageWait = schemaOf('page.wait')
    expect(pageWait.required.sort()).toEqual(['tabId', 'until'].sort())
    const pageWaitUntil = pageWait.properties['until']
    expect(pageWaitUntil?.type).toBe('object')
    if (pageWaitUntil?.type === 'object' && 'properties' in pageWaitUntil) {
      expect(pageWaitUntil.additionalProperties).toBe(false)
      expect(Object.keys(pageWaitUntil.properties).sort()).toEqual(
        ['load', 'refGone', 'selector', 'selectorGone', 'text', 'textGone', 'url'].sort(),
      )
    }
    expect(() =>
      validateAgainstJsonSchema(pageWait, {
        tabId: 'tab_1',
        until: {
          text: '完成',
          textGone: '加载中',
          selector: '.done',
          selectorGone: '.spinner',
          refGone: 'f7:g1:e2',
          url: '*/orders/*',
          load: 'networkidle',
        },
        timeoutMs: 2_000,
      }),
    ).not.toThrow()
    expect(() => validateAgainstJsonSchema(pageWait, { tabId: 'tab_1', until: { unknownField: 'x' } })).toThrow(
      GinkoError,
    )
    expect(schemaOf('page.evaluate').required.sort()).toEqual(['expression', 'tabId'].sort())
    expect(schemaOf('grant.request').required.sort()).toEqual(['capabilities', 'reason', 'scope'].sort())
    expect(schemaOf('confirmation.status').required).toEqual(['confirmationId'])
  })

  it('伴生绑定同步与动态 <packageId>.* 工具 schema 派生（buildToolList 优先使用 capability.inputSchema）', () => {
    const syncSchema = schemaOf('rpa.companion.syncBindings')
    expect(syncSchema.required.sort()).toEqual(['bindings', 'companionId', 'packageId'])
    expect(() =>
      validateAgainstJsonSchema(syncSchema, {
        companionId: 'alpha-companion',
        packageId: 'alpha-commerce',
        bindings: [
          {
            entityRef: 'workspace.shop:shp_01',
            primarySessionId: 'ses_main',
            sessionIds: ['ses_main', 'ses_ad_1'],
          },
        ],
      }),
    ).not.toThrow()
    expect(() =>
      validateAgainstJsonSchema(syncSchema, {
        companionId: 'alpha-companion',
        packageId: 'alpha-commerce',
        bindings: [{ entityRef: 'workspace.shop:shp_01', primarySessionId: 'ses_main' }],
      }),
    ).toThrow(GinkoError)

    const dynamicList = buildToolList([
      {
        id: 'alpha-workspace.import.file',
        tier: 'data.write',
        description: '导入电商导出文件',
        humanOnly: false,
        viewAction: false,
        targetKind: 'entity',
        taskSupport: 'optional',
        inputSchema: {
          type: 'object',
          properties: {
            entityRef: { type: 'string', description: '店铺实体引用' },
            path: { type: 'string', description: '文件路径' },
          },
          required: ['entityRef'],
          additionalProperties: false,
        },
      },
    ])
    expect(dynamicList).toHaveLength(1)
    expect(dynamicList[0]?.name).toBe('alpha-workspace.import.file')
    expect(dynamicList[0]?.taskSupport).toBe('optional')
    expect(Object.hasOwn(dynamicList[0]!.inputSchema.properties, 'confirmationId')).toBe(true)
    expect(dynamicList[0]?.inputSchema.required).toEqual(['entityRef'])
  })

  it('非 read 工具由生成器统一附加可选 confirmationId', () => {
    const tierById = new Map<string, string>(
      capabilities.map((capability): [string, string] => [capability.id, capability.tier]),
    )
    for (const tool of tools) {
      const hasConfirmationId = Object.hasOwn(tool.inputSchema.properties, 'confirmationId')
      if (tool.name === 'confirmation.status') {
        // 业务入参就是 confirmationId，不是非 read 工具的重调令牌
        expect(hasConfirmationId).toBe(true)
        expect(tool.inputSchema.required).toContain('confirmationId')
      } else if (tierById.get(tool.name) === 'read') {
        expect(hasConfirmationId, `${tool.name} 是 read，不应带 confirmationId`).toBe(false)
      } else {
        expect(hasConfirmationId, `${tool.name} 非 read，必须附加 confirmationId`).toBe(true)
        expect(tool.inputSchema.properties['confirmationId']?.type).toBe('string')
        expect(tool.inputSchema.required, 'confirmationId 必须是可选字段').not.toContain('confirmationId')
      }
      // 静态表只放业务入参：confirmationId 由生成器统一附加，不逐工具重复
      if (tool.name !== 'confirmation.status') {
        expect(
          Object.hasOwn(schemaOf(tool.name).properties, 'confirmationId'),
          `${tool.name} 的 TOOL_INPUT_SCHEMAS 不应内联 confirmationId`,
        ).toBe(false)
      }
    }
    // 抽样：read 的 page.snapshot 不带、system 的 session.create 带
    expect(
      Object.hasOwn(
        tools.find((tool) => tool.name === 'page.snapshot')?.inputSchema.properties ?? {},
        'confirmationId',
      ),
    ).toBe(false)
    expect(
      Object.hasOwn(
        tools.find((tool) => tool.name === 'session.create')?.inputSchema.properties ?? {},
        'confirmationId',
      ),
    ).toBe(true)
  })

  it('无入参能力使用空对象 schema', () => {
    for (const id of EMPTY_INPUT_CAPABILITIES) {
      const schema = schemaOf(id)
      expect(schema.type, id).toBe('object')
      expect(schema.additionalProperties, id).toBe(false)
      expect(Object.keys(schema.properties), `${id} 应为空入参`).toEqual([])
      expect(schema.required, `${id} 应为空 required`).toEqual([])
    }
  })

  it('ALL_CAPABILITY_SCHEMAS 覆盖注册表全部能力，含 human-only / viewAction', () => {
    for (const capability of capabilities) {
      expect(ALL_CAPABILITY_SCHEMAS[capability.id], capability.id).toBeDefined()
    }
    expect(Object.hasOwn(ALL_CAPABILITY_SCHEMAS, 'session.delete')).toBe(true)
    expect(Object.hasOwn(ALL_CAPABILITY_SCHEMAS, 'nav.go')).toBe(true)
    expect(Object.hasOwn(ALL_CAPABILITY_SCHEMAS, 'ui.pointerDown')).toBe(true)
    expect(Object.hasOwn(TOOL_INPUT_SCHEMAS, 'session.delete')).toBe(false)
  })

  it('session.inspectExposure 保持 human-only：含可选 probeExit，不进 MCP 工具面', () => {
    expect(Object.hasOwn(TOOL_INPUT_SCHEMAS, 'session.inspectExposure')).toBe(false)
    expect(toolNames).not.toContain('session.inspectExposure')
    const schema = HUMAN_AND_VIEW_SCHEMAS['session.inspectExposure']
    expect(schema).toBeDefined()
    expect(schema?.properties.probeExit?.type).toBe('boolean')
    expect(schema?.required).toEqual(['sessionId'])
    expect(schema?.required).not.toContain('probeExit')
  })

  it('proxy.profile.list 与 MCP TOOL_INPUT_SCHEMAS 无 credential / password 字段', () => {
    expect(Object.hasOwn(TOOL_INPUT_SCHEMAS, 'proxy.profile.list')).toBe(true)
    expect(Object.hasOwn(TOOL_INPUT_SCHEMAS['proxy.profile.list']!.properties, 'credential')).toBe(false)
    expect(Object.hasOwn(TOOL_INPUT_SCHEMAS, 'proxy.profile.create')).toBe(false)
    expect(Object.hasOwn(TOOL_INPUT_SCHEMAS, 'proxy.profile.update')).toBe(false)
    expect(JSON.stringify(TOOL_INPUT_SCHEMAS)).not.toContain('"credential"')
    expect(JSON.stringify(TOOL_INPUT_SCHEMAS)).not.toContain('"password"')
    expect(Object.hasOwn(ALL_CAPABILITY_SCHEMAS['proxy.profile.create']!.properties, 'credential')).toBe(true)
    expect(Object.hasOwn(ALL_CAPABILITY_SCHEMAS['proxy.profile.update']!.properties, 'credential')).toBe(true)
  })

  it('TOOL_INPUT_SCHEMAS 与工具面双向一致且不含 confirmationId', () => {
    // 不漏：所有工具都有 schema；不多：schema 表里没有 human-only / viewAction 残留
    expect(Object.keys(TOOL_INPUT_SCHEMAS).sort()).toEqual(toolNames)
    expect(Object.hasOwn(TOOL_INPUT_SCHEMAS, 'session.delete')).toBe(false)

    // confirmationId 由控制面统一附加（control-plane §3.1），不在本表内联；
    // 例外：confirmation.status 的业务入参就是 confirmationId。
    for (const [id, schema] of Object.entries(TOOL_INPUT_SCHEMAS)) {
      if (id === 'confirmation.status') {
        expect(Object.hasOwn(schema.properties, 'confirmationId')).toBe(true)
        continue
      }
      expect(Object.hasOwn(schema.properties, 'confirmationId'), `${id} 不应内联 confirmationId`).toBe(false)
    }
  })

  it('targetKind 覆盖列表内全部工具并标注关键能力', () => {
    const requiresTarget = buildRequiresTargetMap(capabilities)
    for (const tool of tools) {
      expect(typeof requiresTarget[tool.name], `${tool.name} 缺少 targetKind`).toBe('boolean')
    }
    expect(Object.keys(requiresTarget).sort()).toEqual(toolNames)

    const byId = new Map(capabilities.map((capability) => [capability.id, capability]))
    // noTarget 白名单：自描述 / 全局管理 / 新建 / 伴生进程自上报，不需要既有浏览器目标
    for (const id of [
      'session.list',
      'session.create',
      'proxy.profile.list',
      'settings.get',
      'settings.update',
      'grant.list',
      'grant.capabilities',
      'ginko.overview',
      'pkg.skill',
      'grant.request',
      'grant.revoke',
      'confirmation.status',
      'app.setDefaultBrowser',
      'rpa.companion.reportState',
      'rpa.companion.syncBindings',
    ] as const) {
      const capability = byId.get(id)
      expect(capability, id).toBeDefined()
      if (capability === undefined) continue
      expect(toolRequiresTarget(capability), `${id} 应免显式目标`).toBe(false)
    }
    // 作用于既有会话 / 标签的能力必须显式目标（I2）
    for (const id of [
      'tab.list',
      'page.snapshot',
      'page.read',
      'page.navigate',
      'bookmark.list',
      'history.search',
      'download.list',
      'session.status',
      'page.evaluate',
      'platform.identityProbe',
      'platform.signedFetch',
      'platform.downloadFile',
    ] as const) {
      const capability = byId.get(id)
      expect(capability, id).toBeDefined()
      if (capability === undefined) continue
      expect(toolRequiresTarget(capability), `${id} 应要求显式目标`).toBe(true)
    }
  })

  it('buildToolList 对缺 schema 的能力抛 INVALID_INPUT（防漏配）', () => {
    const missingSchema = fakeCapability({ id: 'fake.missing-schema' as unknown as CommandName })
    let thrown: unknown
    try {
      buildToolList([missingSchema])
    } catch (error) {
      thrown = error
    }
    expect(thrown, '缺 schema 必须抛错，不得静默导出半成品工具').toBeInstanceOf(GinkoError)
    expect((thrown as GinkoError).code).toBe('INVALID_INPUT')
    expect((thrown as GinkoError).message).toContain('缺少工具 schema：fake.missing-schema')
  })

  it('buildToolList 先过滤 human-only / viewAction，不要求被过滤能力配 schema', () => {
    const filtered = buildToolList([
      fakeCapability({
        id: 'fake.human-only' as unknown as CommandName,
        tier: 'human-only',
        humanOnly: true,
      }),
      fakeCapability({ id: 'fake.view-action' as unknown as CommandName, viewAction: true }),
    ])
    expect(filtered).toEqual([])
  })

  it('buildToolList 对 targetKind 缺对应 required 字段抛 INVALID_INPUT', () => {
    let thrown: unknown
    try {
      buildToolList([
        fakeCapability({
          id: 'session.list',
          targetKind: 'tab',
        }),
      ])
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(GinkoError)
    expect((thrown as GinkoError).code).toBe('INVALID_INPUT')
    expect((thrown as GinkoError).message).toContain('必须把 tabId 列入 required')
  })
})
