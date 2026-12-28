/**
 * 受控输入与求值：`page_act`（7 原语可信输入 + 可动作性校验 + 失效自愈边界）与 `page_evaluate`。
 */
import type { Context } from '../../bedrock/api'
import { GinkoError } from '@ginko/browser-core'
import type { ProbeResolveResult } from '@ginko/desktop-contracts'
import type { CdpSession } from '../../../adapters/electron/cdp-session'
import { withTabLease } from './lease-helper'
import { requireClientMayNavigate } from './page-nav-wait'

const ACT_CAPSULE_LABELS: Record<string, string> = {
  click: '点击页面元素',
  hover: '悬停页面元素',
  fill: '填写输入框',
  type: '输入文本',
  press: '发送按键',
  scroll: '滚动页面',
  select: '选择下拉选项',
}

function assertActionStillAllowed(
  ctx: Context,
  tabId: string,
  clientId: string,
  expectedLendGen: number | null,
  lease: { callId: string; generation: number } | null,
): void {
  if (lease !== null) {
    ctx.sessionHost.leases.verify?.(tabId, clientId, lease.callId, lease.generation)
  }
  const current = ctx.sessionHost.tabs.get(tabId)
  if (current.owner === 'human') {
    const lend = current.lend
    if (
      lend === undefined ||
      lend.status !== 'active' ||
      lend.clientId !== clientId ||
      lend.lendGen !== expectedLendGen
    ) {
      throw new GinkoError('LEASE_LOST', '控制权已被人收回，本次输入被拒绝', {
        tabId,
        lendStatus: lend?.status ?? 'none',
      })
    }
    return
  }
  if (current.owner.clientId !== clientId) {
    throw new GinkoError('GRANT_DENIED', '该标签已不归此客户端控制')
  }
}

function assertElementActionable(ref: string, resolved: ProbeResolveResult): void {
  if (resolved.zeroSize === true) {
    throw new GinkoError('ELEMENT_NOT_ACTIONABLE', '目标元素尺寸为 0 或不可见，无法执行交互动作', {
      reason: 'element_not_visible',
      ref,
    })
  }
  if (resolved.occluded === true) {
    throw new GinkoError('ELEMENT_NOT_ACTIONABLE', '目标元素被上层遮挡，无法执行交互动作', {
      reason: 'element_occluded',
      ref,
      ...(resolved.occludedBy !== undefined ? { occludedBy: resolved.occludedBy } : {}),
    })
  }
}

export function bindPageInspectAct(ctx: Context): void {
  const host = ctx.sessionHost

  ctx.capabilities.bind('page_act', async (input, invocation) => {
    const found = host.findTab(input.tabId)
    if (found === null) throw new GinkoError('NOT_FOUND', `标签不存在：${input.tabId}`)
    const record = host.tabs.get(input.tabId)
    if (record.owner === 'human') {
      const lend = record.lend
      if (lend === undefined || lend.status !== 'active' || lend.clientId !== invocation.clientId) {
        throw new GinkoError('NOT_LENT', '该标签未交给当前客户端，输入被拒绝', {
          tabId: input.tabId,
          lendStatus: lend?.status ?? 'none',
        })
      }
    } else if (record.owner.clientId !== invocation.clientId) {
      throw new GinkoError('GRANT_DENIED', '该标签属于其他客户端')
    }
    // I3：单调用租约互斥，并发操作同一标签立即返 TAB_BUSY；收回时吊销租约返 LEASE_LOST。
    return withTabLease(ctx, input.tabId, invocation.clientId, async (lease) => {
      host.noteAgentAction(input.tabId, ACT_CAPSULE_LABELS[input.kind] ?? '操作页面')
      found.runtime.ensureTabPainting?.(input.tabId)
      const webContents = found.runtime.webContentsFor(input.tabId)
      const controlled = record.owner !== 'human' || record.lend?.status === 'active'
      const expectedLendGen = record.owner === 'human' ? (record.lend?.lendGen ?? null) : null
      const cdp = (await host.ensureCdp(input.tabId, webContents, controlled)) as CdpSession
      assertActionStillAllowed(ctx, input.tabId, invocation.clientId, expectedLendGen, lease)

      const writeGateWarning =
        host.getWriteGateStatus(found.sessionId).status === 'entity_bound_no_endpoints'
          ? ('entity_bound_no_endpoints' as const)
          : undefined
      const actOutput = () => ({
        ok: true as const,
        interceptedWrites: [],
        ...(writeGateWarning !== undefined ? { writeGateWarning } : {}),
      })

      if (input.kind === 'press') {
        let pressSessionId: string | undefined
        if (input.value !== undefined && input.ref !== '') {
          const resolved = await host.tabGuard.probe.resolve(webContents, input.ref, {
            focusMode: 'focus',
            allowHeal: false,
          })
          assertActionStillAllowed(ctx, input.tabId, invocation.clientId, expectedLendGen, lease)
          if (!resolved.found) {
            throw new GinkoError('STALE_REF', '元素引用已失效，请重新 page_snapshot', {
              reason: 'stale_ref',
              ref: input.ref,
            })
          }
          assertElementActionable(input.ref, resolved)
          if (resolved.frameTarget !== undefined) {
            pressSessionId = await cdp.resolveSubframeSessionId?.({
              url: resolved.frameTarget.url,
              origin: resolved.frameTarget.origin,
              topFrameRect: resolved.frameTarget.frameRect,
            })
            assertActionStillAllowed(ctx, input.tabId, invocation.clientId, expectedLendGen, lease)
          }
        }
        if (pressSessionId !== undefined) await cdp.press(input.value ?? input.ref, pressSessionId)
        else await cdp.press(input.value ?? input.ref)
        ctx.core.onAudit({ type: 'page_act', tabId: input.tabId, kind: input.kind, clientId: invocation.clientId })
        return actOutput()
      }

      if (input.kind === 'select') {
        const selected = await host.tabGuard.probe.selectOption(webContents, input.ref, input.value ?? '')
        assertActionStillAllowed(ctx, input.tabId, invocation.clientId, expectedLendGen, lease)
        if (selected.found === false) {
          throw new GinkoError('STALE_REF', '下拉元素引用已失效，请重新 page_snapshot', {
            reason: 'stale_ref',
            ref: input.ref,
          })
        }
        if (!selected.matched) {
          throw new GinkoError('INVALID_INPUT', '下拉框中未找到匹配选项', { ref: input.ref })
        }
        ctx.core.onAudit({ type: 'page_act', tabId: input.tabId, kind: input.kind, clientId: invocation.clientId })
        return actOutput()
      }

      const focusMode = input.kind === 'fill' ? 'select-all' : input.kind === 'type' ? 'focus' : 'none'
      const allowHeal = input.kind === 'click' || input.kind === 'hover' || input.kind === 'scroll'
      const resolved = await host.tabGuard.probe.resolve(webContents, input.ref, { focusMode, allowHeal })
      assertActionStillAllowed(ctx, input.tabId, invocation.clientId, expectedLendGen, lease)
      if (!resolved.found || resolved.rect === undefined) {
        throw new GinkoError('STALE_REF', '元素引用已失效，请重新 page_snapshot', {
          reason: 'stale_ref',
          ref: input.ref,
        })
      }
      if (input.kind === 'click' || input.kind === 'hover' || input.kind === 'fill' || input.kind === 'type') {
        assertElementActionable(input.ref, resolved)
      }

      let targetX = resolved.rect.x + resolved.rect.width / 2
      let targetY = resolved.rect.y + resolved.rect.height / 2
      let targetSessionId: string | undefined
      if (resolved.frameTarget !== undefined) {
        targetSessionId = await cdp.resolveSubframeSessionId?.({
          url: resolved.frameTarget.url,
          origin: resolved.frameTarget.origin,
          topFrameRect: resolved.frameTarget.frameRect,
        })
        assertActionStillAllowed(ctx, input.tabId, invocation.clientId, expectedLendGen, lease)
        if (targetSessionId !== undefined) {
          targetX = resolved.frameTarget.localRect.x + resolved.frameTarget.localRect.width / 2
          targetY = resolved.frameTarget.localRect.y + resolved.frameTarget.localRect.height / 2
        }
      }
      if (input.kind === 'click') {
        if (targetSessionId !== undefined) await cdp.click(targetX, targetY, input.clickCount ?? 1, targetSessionId)
        else await cdp.click(targetX, targetY, input.clickCount ?? 1)
      } else if (input.kind === 'hover') {
        if (targetSessionId !== undefined) await cdp.hover(targetX, targetY, targetSessionId)
        else await cdp.hover(targetX, targetY)
      } else if (input.kind === 'fill' || input.kind === 'type') {
        const text = input.value ?? ''
        if (input.kind === 'fill' && text === '') {
          // Chromium CDP `Input.insertText({ text: '' })` 不会清空选区，改发 Backspace 清除已全选内容
          if (targetSessionId !== undefined) await cdp.press('Backspace', targetSessionId)
          else await cdp.press('Backspace')
        } else {
          if (targetSessionId !== undefined) await cdp.insertText(text, targetSessionId)
          else await cdp.insertText(text)
        }
        if (input.kind === 'fill') {
          const verified = await host.tabGuard.probe.verifyValue(webContents, input.ref, text)
          if (!verified.matched) {
            throw new GinkoError('STAGE_UNAVAILABLE', 'fill 回读校验不一致（页面可能拦截或改写了输入）', {
              reason: 'fill_readback_mismatch',
              ref: input.ref,
            })
          }
        }
      } else if (input.kind === 'scroll') {
        const delta = Number(input.value ?? 300)
        const scrollDelta = Number.isFinite(delta) ? delta : 300
        if (targetSessionId !== undefined) await cdp.scroll(targetX, targetY, scrollDelta, targetSessionId)
        else await cdp.scroll(targetX, targetY, scrollDelta)
      }
      ctx.core.onAudit({ type: 'page_act', tabId: input.tabId, kind: input.kind, clientId: invocation.clientId })
      return actOutput()
    })
  })

  ctx.capabilities.bind('page_evaluate', async (input, invocation) => {
    requireClientMayNavigate(ctx, invocation.clientId, input.tabId)
    const found = host.requireFoundTab(input.tabId)
    const session = host.sessions.get(found.sessionId)
    if (host.sessions.isBound(found.sessionId) || session.policy.evaluate !== true) {
      throw new GinkoError('GRANT_DENIED', 'page_evaluate 默认关闭：仅无业务实体绑定的会话经人显式开启后可用', {
        sessionId: found.sessionId,
      })
    }
    return withTabLease(ctx, input.tabId, invocation.clientId, async (lease) => {
      if (lease !== null) {
        host.leases.verify?.(input.tabId, invocation.clientId, lease.callId, lease.generation)
      }
      const result = await host.tabGuard.evaluate(found.runtime.webContentsFor(input.tabId), input.expression)
      if (lease !== null) {
        host.leases.verify?.(input.tabId, invocation.clientId, lease.callId, lease.generation)
      }
      return result
    })
  })
}
