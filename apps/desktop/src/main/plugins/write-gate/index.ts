/**
 * 写端点闸门（Tier A，0 条独立能力）：
 * - 向 `ctx.sessionHost.partitions.useBeforeRequestInterceptor` 挂载快速取消型 `session.webRequest` 闸门；
 * - 订阅 `ctx.sessionHost.tabGuard.networkTracker.onRequestSettled` 释放放行请求的在途实体写锁；
 * - 向 `ctx.writeGateSource` 注册确认卡核销与夹具规则（`GINKO_WRITE_GATE_FIXTURE=1`）。
 */
import type { Context, Plugin } from '../../bedrock/api'
import type { CommandName } from '@ginko/desktop-contracts'
import type { WriteGateRule } from '@ginko/control-plane'
import { createWriteGateController, type GatePending } from './resolver'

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
    const gatePending: GatePending = new Map()
    if (ctx.core.isPackaged !== true && process.env.GINKO_WRITE_GATE_FIXTURE === '1') {
      ctx.writeGateSource.addRules(FIXTURE_RULES)
    }
    const controller = createWriteGateController(ctx, gatePending)
    ctx.writeGateSource.useCardResolver(controller.resolver)

    ctx.effect(() => {
      const disposeBeforeRequest = ctx.sessionHost.partitions.useBeforeRequestInterceptor((sessionId, details) =>
        controller.handleBeforeRequest(sessionId, details),
      )
      const disposeSettled = ctx.sessionHost.tabGuard.networkTracker.onRequestSettled((details, isError) =>
        controller.handleRequestSettled(details, isError),
      )
      const timer = setInterval(() => controller.resolver.sweep(), 5_000)
      timer.unref?.()
      return () => {
        clearInterval(timer)
        disposeBeforeRequest()
        disposeSettled()
        controller.dispose()
      }
    }, 'write-gate.webRequest')
  },
}
