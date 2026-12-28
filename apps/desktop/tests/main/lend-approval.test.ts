/**
 * 借出批准失败回滚（写端点闸门 fail-closed，`docs/design/02-control/control-plane.md` §5.2）。
 */
import { describe, expect, it } from 'vitest'
import type { Context } from '../../src/main/bedrock/api'
import { GinkoError } from '@ginko/browser-core'
import { approveLend } from '../../src/main/plugins/tab-lending/lend'

describe('tab_approveLend 失败回滚', () => {
  it('写端点闸门挂载失败时回滚借出、摘除 CDP 并广播', async () => {
    const calls: string[] = []
    const audits: Array<{ type: string }> = []
    const lend: Record<string, unknown> = {
      status: 'requested',
      clientId: 'harness:1',
      requestId: 'req_1',
      allowedOrigins: [],
      lendGen: 0,
    }
    const ctx = {
      windowManager: {
        requireWindow: () => ({ host: {} }),
        broadcastAll: () => calls.push('broadcast'),
      },
      sessionHost: {
        requireFoundTab: () => ({
          runtime: {
            getEntry: () => ({ url: 'https://shop.example.com/' }),
            activateTab: () => calls.push('activate'),
            webContentsFor: () => ({}),
          },
        }),
        tabs: {
          get: () => ({ tabId: 'tab_1', sessionId: 'ses_1', owner: 'human', lend }),
          approveLend: () => {
            lend.status = 'active'
            calls.push('approve')
            return { lend: { clientId: 'harness:1' } }
          },
          finishReclaim: () => {
            calls.push('finishReclaim')
          },
        },
        ensureCdp: async () => {
          throw new GinkoError('STAGE_UNAVAILABLE', '写端点闸门挂载失败', { tabId: 'tab_1' })
        },
        setControlledPolicy: async () => {
          calls.push('controlled')
        },
        attachShieldFor: () => calls.push('shield'),
        tabGuard: { disposeTab: () => calls.push('disposeTab') },
      },
      writeGateSource: { supersedeForTab: () => calls.push('supersede') },
      core: { onAudit: (event: { type: string }) => audits.push(event) },
    } as unknown as Context

    await expect(approveLend(ctx, 'win_1', 'tab_1')).rejects.toThrow(/闸门/)
    expect(calls).toEqual(['approve', 'activate', 'supersede', 'disposeTab', 'finishReclaim', 'broadcast'])
    expect(audits.map((event) => event.type)).toContain('lend.approve_failed')
    expect(audits.map((event) => event.type)).not.toContain('lend.approved')
  })
})
