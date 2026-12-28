/**
 * 0025 单页借出（①）冻结 lentOrigin 与顶层跨域自动两段收回单测。
 */
import { describe, expect, it, vi } from 'vitest'
import type { Context } from '../../src/main/bedrock/api'
import { GinkoError } from '@ginko/browser-core'
import { approveLend, reclaimOnCrossOriginNavigation, resumeClientLends } from '../../src/main/plugins/tab-lending/lend'
import { requireClientMayNavigate } from '../../src/main/plugins/tabs-navigation/page-nav-wait'

describe('0025 单页借出跨域保护', () => {
  it('approveLend 冻结当前顶层 origin；同源与子帧导航不收回，顶层跨域自动两段收回并弹通知', async () => {
    const lend: Record<string, unknown> = {
      status: 'requested',
      clientId: 'harness:1',
      requestId: 'req_1',
      allowedOrigins: [],
      lendGen: 1,
    }
    const audits: Array<Record<string, unknown>> = []
    const notices: Array<{ windowId: string; payload: { severity: string; message: string } }> = []
    const reclaimTab = vi.fn(async () => {
      lend.status = 'returned'
      return { ok: true as const }
    })

    const ctx = {
      windowManager: {
        requireWindow: () => ({ host: {} }),
        broadcastAll: () => {},
        windowIdShowingSession: () => 'win_1',
        notices: {
          raise: (windowId: string, payload: { severity: string; message: string }) =>
            notices.push({ windowId, payload }),
        },
      },
      sessionHost: {
        requireFoundTab: () => ({
          runtime: {
            getEntry: () => ({ url: 'https://shop.example.com/orders?page=1' }),
            activateTab: () => {},
            webContentsFor: () => ({}),
          },
        }),
        tabs: {
          get: () => ({ tabId: 'tab_1', sessionId: 'ses_1', owner: 'human', lend }),
          approveLend: (_tabId: string, _approver: string, lentOrigin?: string) => {
            lend.status = 'active'
            lend.lentOrigin = lentOrigin
            return { lend }
          },
          finishReclaim: () => {},
        },
        ensureCdp: async () => {},
        setControlledPolicy: async () => {},
        attachShieldFor: () => {},
        reclaimTab,
      },
      writeGateSource: { supersedeForTab: () => {} },
      core: {
        onAudit: (event: Record<string, unknown>) => audits.push(event),
        onWarning: () => {},
      },
    } as unknown as Context

    await approveLend(ctx, 'win_1', 'tab_1')
    expect(lend.lentOrigin).toBe('https://shop.example.com')

    // 1. 子帧跨域导航：忽略不收回
    await reclaimOnCrossOriginNavigation(ctx, 'ses_1', 'tab_1', 'https://ads.other.com/frame', 'Ads', false)
    expect(reclaimTab).not.toHaveBeenCalled()

    // 2. 顶层同源导航：放行不收回
    await reclaimOnCrossOriginNavigation(ctx, 'ses_1', 'tab_1', 'https://shop.example.com/orders/99', 'Order 99', true)
    expect(reclaimTab).not.toHaveBeenCalled()

    // 3. 顶层跨域导航：自动两段收回 + 审计 + 轻通知
    await reclaimOnCrossOriginNavigation(ctx, 'ses_1', 'tab_1', 'https://mail.google.com/inbox', 'Gmail', true)
    expect(reclaimTab).toHaveBeenCalledTimes(1)
    expect(reclaimTab).toHaveBeenCalledWith('win_1', 'tab_1', 'menu')
    expect(audits.some((e) => e.type === 'lend.cross_origin_reclaimed')).toBe(true)
    expect(notices).toHaveLength(1)
    expect(notices[0]?.payload.severity).toBe('warning')
    expect(notices[0]?.payload.message).toContain('https://mail.google.com')
  })

  it('suspended 借出期间跨域跳转会被收回；重连 resumeClientLends 发现已漂移跨域时直接收回而不恢复', async () => {
    const lend: Record<string, unknown> = {
      status: 'suspended',
      clientId: 'harness:1',
      requestId: 'req_2',
      allowedOrigins: ['all'],
      lentOrigin: 'https://shop.example.com',
      lendGen: 2,
    }
    const entry = { tabId: 'tab_2', sessionId: 'ses_1', url: 'https://bank.example.com/transfer' }
    const audits: Array<Record<string, unknown>> = []
    const notices: Array<{ windowId: string; payload: { severity: string; message: string } }> = []
    const resumeLend = vi.fn()
    const reclaimTab = vi.fn(async () => {
      lend.status = 'returned'
      return { ok: true as const }
    })

    const ctx = {
      windowManager: {
        broadcastAll: () => {},
        windowIdShowingSession: () => 'win_1',
        notices: {
          raise: (windowId: string, payload: { severity: string; message: string }) =>
            notices.push({ windowId, payload }),
        },
      },
      sessionHost: {
        sessionRuntime: {
          allRuntimes: () => [{ list: () => [entry], getActiveEntry: () => entry, webContentsFor: () => ({}) }],
        },
        tabs: {
          get: () => ({ tabId: 'tab_2', sessionId: 'ses_1', owner: 'human', lend }),
          resumeLend,
        },
        reclaimTab,
      },
      core: {
        onAudit: (event: Record<string, unknown>) => audits.push(event),
        onWarning: () => {},
      },
    } as unknown as Context

    resumeClientLends(ctx, 'harness:1')
    await Promise.resolve()
    await Promise.resolve()

    expect(resumeLend).not.toHaveBeenCalled()
    expect(reclaimTab).toHaveBeenCalledWith('win_1', 'tab_2', 'menu')
    expect(audits.some((e) => e.type === 'lend.cross_origin_reclaimed' && e.onResume === true)).toBe(true)
    expect(notices).toHaveLength(1)
  })

  it('page_navigate 对借出 ① 发起跨域跳转时前置拒绝（GRANT_DENIED），同源放行', () => {
    const ctx = {
      sessionHost: {
        tabs: {
          get: () => ({
            tabId: 'tab_3',
            sessionId: 'ses_1',
            owner: 'human',
            lend: {
              status: 'active',
              clientId: 'harness:1',
              allowedOrigins: ['all'],
              lentOrigin: 'https://shop.example.com',
              lendGen: 1,
            },
          }),
        },
      },
    } as unknown as Context

    expect(() => requireClientMayNavigate(ctx, 'harness:1', 'tab_3', 'https://shop.example.com/orders/2')).not.toThrow()
    expect(() => requireClientMayNavigate(ctx, 'harness:1', 'tab_3', 'https://bank.example.com/account')).toThrow(
      GinkoError,
    )
  })
})
