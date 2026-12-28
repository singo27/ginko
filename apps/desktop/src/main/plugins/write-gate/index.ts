/**
 * 写端点闸门（Tier A，0 条独立能力）：向 `ctx.writeGateSource` 注册卡核销。
 */
import type { Context, Plugin } from '../../bedrock/api'
import type { CommandName } from '@ginko/desktop-contracts'
import type { WriteGateRule } from '@ginko/control-plane'
import { createWriteGateResolver, failRemainingPaused } from './resolver'

export const WRITE_GATE_CAPABILITIES: readonly CommandName[] = []

const FIXTURE_RULES: WriteGateRule[] = [
  {
    capability: 'endpoint:fixture.write',
    endpointId: 'fixture.write',
    methods: ['POST', 'PUT', 'PATCH', 'DELETE'],
    originPatterns: ['http://127.0.0.1:*', 'http://localhost:*'],
  },
]

export const writeGatePlugin: Plugin = {
  name: 'write-gate',
  inject: ['core', 'sessionHost', 'windowManager', 'writeGateSource'],
  apply(ctx: Context) {
    const gatePending = new Map<string, { tabId: string; requestId: string }>()
    if (process.env.GINKO_WRITE_GATE_FIXTURE === '1') {
      ctx.writeGateSource.addRules(FIXTURE_RULES)
    }
    const resolver = createWriteGateResolver(ctx, gatePending)
    ctx.writeGateSource.useCardResolver(resolver)
    ctx.effect(() => {
      const timer = setInterval(() => resolver.sweep(), 5_000)
      timer.unref?.()
      return () => {
        clearInterval(timer)
        failRemainingPaused(ctx, gatePending)
      }
    }, 'write-gate.sweep')
  },
}
