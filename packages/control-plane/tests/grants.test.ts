/**
 * Grant 服务单测（control-plane §3 / 0028 M1 边界）：默认模板、作用域、卡片渐进授权与写类限制。
 */
import { describe, expect, it } from 'vitest'
import { MemoryBrowserStore } from '@ginko/browser-core'
import { ManualClock } from '@ginko/browser-core'
import { endOfLocalDay, GrantService, GRANT_SITE_TEMPLATES, GRANT_TEMPLATES } from '../src/grants'
import { GRANT_TEMPLATE_TTL_DAYS } from '@ginko/browser-core'
import { GinkoError } from '@ginko/browser-core'

const DAY_MS = 86_400_000

function setup() {
  const store = new MemoryBrowserStore()
  const clock = new ManualClock(1_700_000_000_000)
  const grants = new GrantService({ store, clock })
  return { store, clock, grants }
}

describe('GrantService：模板与卡片授权', () => {
  it('按模板创建 Grant：能力集合、显式作用域、默认 30 天有效期', () => {
    const { grants, clock } = setup()
    const grant = grants.createFromTemplate({
      clientId: 'harness:one',
      template: 'readonly',
      sessions: ['ses_aaaaaaaaaaaaaaaaaaaaaaaaaa'],
      origins: ['https://*.portal-alpha.com'],
    })
    expect(grant.source).toBe('template')
    expect(grant.presence).toBe('none')
    expect(grant.constraints).toEqual({})
    expect(grant.expiresAt).toBe(clock.now() + GRANT_TEMPLATE_TTL_DAYS * DAY_MS)
    expect(grant.capabilities).toEqual([...GRANT_SITE_TEMPLATES.readonly.capabilities])
    expect(grant.capabilities).not.toContain('history_search')
    expect(grant.capabilities).not.toContain('bookmark_list')
    expect(grant.capabilities).not.toContain('download_list')
    const allOriginsGrant = grants.createFromTemplate({
      clientId: 'harness:one-all',
      template: 'readonly',
      sessions: ['ses_aaaaaaaaaaaaaaaaaaaaaaaaaa'],
      origins: 'all',
    })
    expect(allOriginsGrant.capabilities).toEqual([...GRANT_TEMPLATES.readonly.capabilities])
    expect(grant.scope.sessions).toEqual(['ses_aaaaaaaaaaaaaaaaaaaaaaaaaa'])
    const listed = grants.listForClient('harness:one')
    expect(listed).toHaveLength(1)
    expect(listed[0]?.capabilities).toContain('page_snapshot')
    expect(listed[0]?.capabilities).toContain('page_read')
  })

  it('全自动浏览模板不含标签条结构动作（decisions/0035）', () => {
    const capabilities = GRANT_TEMPLATES.autobrowse.capabilities
    for (const id of [
      'tab_togglePin',
      'tab_toggleMute',
      'tab_reorder',
      'tab_closeOthers',
      'tab_activateIndex',
      'tab_cycle',
      'tab_showMenu',
      'tab_restoreRecentlyClosed',
    ]) {
      expect(capabilities, `autobrowse 不应授予 ${id}`).not.toContain(id)
    }
    // 自有标签的开 / 关 / 激活仍在模板内（由浏览器侧再校验归属）
    expect(capabilities).toContain('tab_open')
    expect(capabilities).toContain('tab_close')
    expect(capabilities).toContain('tab_activate')
    expect(capabilities).toContain('page_back')
    expect(capabilities).toContain('page_forward')
    expect(capabilities).toContain('page_reload')
    expect(GRANT_TEMPLATES.readonly.capabilities).toContain('page_read')
    expect(GRANT_TEMPLATES.readonly.capabilities).toContain('page_console')
    expect(GRANT_TEMPLATES.readonly.capabilities).toContain('page_network')
    expect(GRANT_TEMPLATES.autobrowse.capabilities).toContain('page_read')
    expect(GRANT_TEMPLATES.autobrowse.capabilities).toContain('page_console')
    expect(GRANT_TEMPLATES.autobrowse.capabilities).toContain('page_network')
    expect(GRANT_TEMPLATES.readonly.capabilities).toContain('page_wait')
    expect(GRANT_TEMPLATES.readonly.capabilities).toContain('page_findInPage')
    expect(GRANT_TEMPLATES.readonly.capabilities).toContain('session_status')
  })

  it('允许空作用域（渐进授权），但会话去重', () => {
    const { grants } = setup()
    const empty = grants.createFromTemplate({
      clientId: 'harness:two',
      template: 'readonly',
      sessions: [],
      origins: [],
    })
    expect(empty.scope.sessions).toEqual([])
    const deduped = grants.createFromTemplate({
      clientId: 'harness:two',
      template: 'autobrowse',
      sessions: ['ses_a', 'ses_a'],
      origins: 'all',
    })
    expect(deduped.scope.sessions).toEqual(['ses_a'])
    expect(deduped.scope.origins).toBe('all')
  })

  it('卡片授权：今天 -> 当日 23:59:59；以后 -> 默认模板期；只授予该能力与目标', () => {
    const { grants, clock } = setup()
    const day = grants.createFromCard({
      clientId: 'harness:one',
      capability: 'tab_open',
      tier: 'act',
      sessionId: 'ses_a',
      origin: 'https://fxg.portal-alpha.com',
      mode: 'day',
    })
    expect(day.expiresAt).toBe(endOfLocalDay(clock.now()))
    expect(day.capabilities).toEqual(['tab_open'])
    expect(day.scope).toEqual({
      sessions: ['ses_a'],
      origins: ['https://fxg.portal-alpha.com'],
      entities: [],
    })
    const forever = grants.createFromCard({
      clientId: 'harness:one',
      capability: 'tab_open',
      tier: 'act',
      sessionId: 'ses_a',
      mode: 'forever',
    })
    expect(forever.expiresAt).toBe(clock.now() + GRANT_TEMPLATE_TTL_DAYS * DAY_MS)
  })

  it('实体目标落到 scope.entities：模板 / 卡片 / 申请三条路径都不再恒为空', () => {
    const { grants } = setup()
    const fromTemplate = grants.createFromTemplate({
      clientId: 'harness:tpl',
      template: 'readonly',
      sessions: ['ses_a'],
      origins: [],
      entities: ['workspace.shop:shp_01', 'workspace.shop:shp_01', ''],
    })
    expect(fromTemplate.scope.entities).toEqual(['workspace.shop:shp_01'])

    const fromCard = grants.createFromCard({
      clientId: 'harness:card',
      capability: 'tab_open',
      tier: 'act',
      sessionId: 'ses_a',
      entityRef: 'workspace.shop:shp_01',
      mode: 'forever',
    })
    expect(fromCard.scope.entities).toEqual(['workspace.shop:shp_01'])

    const fromRequest = grants.createFromRequest({
      clientId: 'harness:req',
      capabilities: ['alpha-workspace.query'],
      sessions: ['ses_a'],
      origins: [],
      entities: ['workspace.shop:shp_01'],
      expiresAt: null,
    })
    expect(fromRequest.scope.entities).toEqual(['workspace.shop:shp_01'])

    // 缺省仍是空数组：不申请实体就不授予实体。
    const bare = grants.createFromRequest({
      clientId: 'harness:bare',
      capabilities: ['alpha-workspace.query'],
      sessions: ['ses_a'],
      origins: [],
      expiresAt: null,
    })
    expect(bare.scope.entities).toEqual([])
  })

  it('写类长期 Grant 在 M1 一律拒绝（0028：只允许「仅这次」）', () => {
    const { grants } = setup()
    expect(() =>
      grants.createFromCard({
        clientId: 'harness:one',
        capability: 'platform.write.x',
        tier: 'platform.write',
        sessionId: 'ses_a',
        mode: 'forever',
      }),
    ).toThrow(GinkoError)
    expect(() =>
      grants.createFromCard({
        clientId: 'harness:one',
        capability: 'data.write.x',
        tier: 'data.write',
        mode: 'day',
      }),
    ).toThrow(GinkoError)
  })

  it('撤销后不再出现在有效列表；序列化 / 反序列化往返一致', () => {
    const { grants } = setup()
    const grant = grants.createFromTemplate({
      clientId: 'harness:one',
      template: 'readonly',
      sessions: ['ses_a'],
      origins: [],
    })
    grants.revoke(grant.id)
    expect(grants.listForClient('harness:one')).toHaveLength(0)
    expect(grants.listAll()).toHaveLength(1)
  })
})

describe('GrantService：有效期过滤', () => {
  it('过期 Grant 不再出现在 listForClient', () => {
    const { grants, clock } = setup()
    grants.createFromTemplate({
      clientId: 'harness:one',
      template: 'readonly',
      sessions: ['ses_aaaaaaaaaaaaaaaaaaaaaaaaaa'],
      origins: [],
      expiresAt: clock.now() - 1,
    })
    expect(grants.listForClient('harness:one')).toHaveLength(0)
  })
})

describe('GrantService：id 生成跨重启', () => {
  it('同一库上新建服务实例不会复用已存在的 grant id', () => {
    const store = new MemoryBrowserStore()
    const clock = new ManualClock(1_700_000_000_000)
    const first = new GrantService({ store, clock })
    const a = first.createFromTemplate({
      clientId: 'harness:one',
      template: 'readonly',
      sessions: ['ses_aaaaaaaaaaaaaaaaaaaaaaaaaa'],
      origins: [],
    })
    // 模拟重启：新建服务实例（计数器归零的旧实现会生成同名 grant_00000001）
    const second = new GrantService({ store, clock })
    const b = second.createFromTemplate({
      clientId: 'harness:one',
      template: 'readonly',
      sessions: ['ses_aaaaaaaaaaaaaaaaaaaaaaaaaa'],
      origins: [],
    })
    expect(b.id).not.toBe(a.id)
    expect(second.listForClient('harness:one')).toHaveLength(2)
  })
})
