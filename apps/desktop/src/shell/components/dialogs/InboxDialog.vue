<!--
  全局收件箱非模态悬浮面板（Layer 4 FloatingPanel，browser-shell §4.1、`decisions/0034`）：
  - main 将 `overlayView` 几何精确收缩到本面板矩形（默认锚定右上角，支持按住标题栏拖动位置）；
  - 面板之外的网页区域完全无遮挡、可正常滚动阅读，人在审批六要素确认卡或借用请求时可实时对照网页现场。
-->
<template>
  <div class="shell-floating-panel" data-testid="inbox-panel">
    <div
      class="mb-2 flex shrink-0 cursor-move items-center justify-between border-b border-border-subtle pb-2"
      title="按住拖动面板位置"
      @pointerdown="onHeaderPointerDown"
    >
      <span class="text-xs font-semibold">待确认事项</span>
      <span class="flex items-center gap-1" @pointerdown.stop>
        <button class="shell-nav-btn" title="刷新" @click="loadInbox">↻</button>
        <button class="shell-nav-btn" title="关闭（Esc）" @click="closeInbox">×</button>
      </span>
    </div>

    <div class="min-h-0 flex-1 space-y-2 overflow-y-auto pr-0.5">
      <div
        v-for="request in lendRequests"
        :key="request.tabId"
        data-testid="lend-request"
        class="rounded-[10px] border border-border-subtle bg-card p-2.5"
      >
        <div class="mb-1 flex items-center gap-2 text-xs">
          <span class="rounded bg-well px-1.5 py-0.5 text-2xs">借用申请</span>
          <span class="text-text-secondary">{{ request.clientDisplayName }}</span>
          <span class="flex-1" />
          <span class="text-2xs text-text-muted">{{ formatTime(request.requestedAt) }}</span>
        </div>
        <p class="mb-2 text-2xs leading-5 text-text-secondary">
          申请借用标签「<b class="text-text-primary">{{ request.title || request.url }}</b>」
          <span v-if="request.reason">，理由：{{ request.reason }}</span>
        </p>
        <p
          v-if="request.writeGateStatus === 'entity_bound_no_endpoints'"
          class="mb-2 rounded border border-warning/40 bg-warning/10 px-2 py-1 text-2xs leading-4 text-warning"
          data-testid="lend-write-gate-warning"
        >
          写保护提示：该身份已绑定业务实体，但当前未挂载平台写端点闸门规则，网络层不会自动拦截写请求。
        </p>
        <p
          v-else-if="request.writeGateStatus === 'unprotected'"
          class="mb-2 text-2xs leading-4 text-text-muted"
          data-testid="lend-write-gate-unprotected"
        >
          此站点无写端点闸门保护。
        </p>
        <div class="flex gap-2">
          <button
            class="shell-btn-primary"
            data-testid="approve-lend"
            @click="guard(() => approveLendRequest(request.tabId))"
          >
            批准借用
          </button>
          <button
            class="shell-btn-danger"
            data-testid="reject-lend"
            @click="guard(() => rejectLendRequest(request.tabId))"
          >
            拒绝
          </button>
        </div>
      </div>

      <div
        v-for="item in needsHumanItems"
        :key="item.tabId"
        data-testid="needs-human-item"
        class="rounded-[10px] border border-warning/40 bg-card p-2.5"
      >
        <div class="mb-1 flex items-center gap-2 text-xs">
          <span class="rounded bg-well px-1.5 py-0.5 text-2xs">{{ needsHumanLabel(item.reason) }}</span>
          <span class="text-text-secondary">{{ item.clientName ?? '人' }}</span>
          <span class="flex-1" />
          <span class="text-2xs text-text-muted">{{
            item.flaggedAt > 0 ? formatTime(item.flaggedAt) : '时间未知'
          }}</span>
        </div>
        <p class="mb-2 text-2xs leading-5 text-text-secondary">
          后台标签「<b class="text-text-primary">{{ item.title || item.url }}</b>」需要你完成处理。
        </p>
        <button
          class="shell-btn-primary"
          data-testid="handle-needs-human"
          @click="guard(() => handleNeedsHumanItem(item.tabId))"
        >
          在此处理
        </button>
      </div>

      <div
        v-for="decision in pendingDecisions"
        :key="decision.decisionId"
        data-testid="inbox-decision"
        class="rounded-[10px] border border-border-subtle bg-card p-2.5"
      >
        <div class="mb-1 flex items-center gap-2 text-xs">
          <span class="rounded bg-well px-1.5 py-0.5 text-2xs">安全决定</span>
          <span class="text-text-secondary">{{ decision.title }}</span>
        </div>
        <p v-if="decision.message" class="mb-1 text-2xs leading-5 text-text-secondary">
          {{ decision.message }}
        </p>
        <p v-if="decision.detail" class="mb-2 text-2xs leading-5 text-text-muted">
          {{ decision.detail }}
        </p>
        <div class="flex flex-wrap gap-2">
          <button
            v-for="action in decision.actions"
            :key="action.id"
            :class="
              action.tone === 'danger'
                ? 'shell-btn-danger'
                : action.tone === 'primary'
                  ? 'shell-btn-primary'
                  : 'shell-btn'
            "
            data-testid="inbox-decision-action"
            @click="resolveInboxDecision(decision.decisionId, action.id)"
          >
            {{ action.label }}
          </button>
        </div>
      </div>

      <div
        v-for="card in inboxCards"
        :key="card.confirmationId"
        class="rounded-[10px] border border-border-subtle bg-card p-2.5"
      >
        <div class="mb-1 flex items-center gap-2 text-xs">
          <span class="shell-identity-dot h-2 w-2 rounded-full" :class="identityClass(card.sessionColor ?? '')" />
          <span class="truncate font-semibold text-text-primary">{{ card.sessionName ?? '未知身份' }}</span>
          <span class="shrink-0 text-text-secondary">{{ card.clientDisplayName }}</span>
          <span class="flex-1" />
          <span class="text-2xs text-text-muted">{{ formatTime(card.createdAt) }}</span>
        </div>
        <div class="mb-1.5 flex flex-wrap items-center gap-2 text-2xs">
          <span
            class="rounded px-1.5 py-0.5"
            :class="
              card.tier === 'read' || card.tier === 'act' ? 'bg-well text-text-secondary' : 'bg-warning/20 text-warning'
            "
          >
            {{ tierLabel(card.tier) }}
          </span>
          <span class="text-text-primary">{{ card.sixElements.whatToDo }}</span>
        </div>
        <p
          v-if="card.writeGateStatus === 'entity_bound_no_endpoints'"
          class="mb-1.5 rounded border border-warning/40 bg-warning/10 px-2 py-1 text-2xs leading-4 text-warning"
          data-testid="card-write-gate-warning"
        >
          写保护提示：该身份已绑定业务实体，但当前未挂载平台写端点闸门规则，网络层不会自动拦截写请求。
        </p>
        <p class="mb-1.5 text-2xs text-text-secondary">
          目标：{{ card.sixElements.targetScope }}
          <span v-if="card.origin"> · {{ card.origin }}</span>
        </p>
        <button
          class="mb-1.5 text-2xs text-accent hover:underline"
          data-testid="confirmation-toggle-elements"
          @click="toggleCard(card)"
        >
          {{ isCardOpen(card) ? '收起完整安全六要素' : '展开完整安全六要素' }}
        </button>
        <div v-show="isCardOpen(card)" class="mb-2 space-y-0.5 text-2xs leading-5 text-text-secondary">
          <p><b class="text-text-primary">作用对象：</b>{{ card.sixElements.targetScope }}</p>
          <p><b class="text-text-primary">档位与副作用：</b>{{ card.sixElements.tierAndSideEffect }}</p>
          <p><b class="text-text-primary">撤销 / 补偿：</b>{{ card.sixElements.undoOrCompensate }}</p>
          <p class="break-all"><b class="text-text-primary">实际参数：</b>{{ card.sixElements.paramsRedacted }}</p>
          <p><b class="text-text-primary">触发来源：</b>{{ card.sixElements.triggeredBy }}</p>
        </div>
        <p
          v-if="card.longTermAllowed"
          class="mb-1.5 text-2xs text-text-muted"
          data-testid="confirmation-long-term-hint"
        >
          {{ longTermScopeHint(card) }}
        </p>
        <div class="flex flex-wrap items-center gap-1.5">
          <button
            v-if="card.onceAllowed !== false"
            class="shell-btn-primary !h-7 !px-2.5"
            data-testid="approve-once"
            @click="guard(() => approveConfirmation(card, 'once'))"
          >
            本次允许
          </button>
          <button
            v-if="card.longTermAllowed"
            :class="card.onceAllowed === false ? 'shell-btn-primary !h-7 !px-2.5' : 'shell-btn !h-7 !px-2.5'"
            title="允许至今日 23:59"
            data-testid="approve-day"
            @click="guard(() => approveConfirmation(card, 'day'))"
          >
            今日允许
          </button>
          <button
            v-if="card.longTermAllowed"
            class="shell-btn !h-7 !px-2.5"
            data-testid="approve-forever"
            @click="guard(() => approveConfirmation(card, 'forever'))"
          >
            始终允许
          </button>
          <button
            class="shell-btn-danger !h-7 !px-2.5"
            data-testid="reject-confirmation"
            @click="guard(() => rejectConfirmation(card))"
          >
            拒绝
          </button>
          <button
            v-if="card.tabId"
            class="shell-btn !h-7 !px-2.5"
            data-testid="confirmation-focus-tab"
            @click="focusCardTab(card)"
          >
            切去现场
          </button>
        </div>
      </div>

      <p
        v-if="
          inboxCards.length === 0 &&
          lendRequests.length === 0 &&
          needsHumanItems.length === 0 &&
          pendingDecisions.length === 0
        "
        class="py-8 text-center text-xs text-text-muted"
      >
        暂无待确认事项。
      </p>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { ConfirmationSummary, SurfaceSpec } from '@ginko/desktop-contracts'
import { identityClass } from '../../identity'
import { formatTime } from '../../format'
import { tierLabel } from '../../labels'
import { needsHumanLabel, useInbox } from '../../composables/useInbox'
import { useShellStore } from '../../store'

const props = defineProps<{ surface: SurfaceSpec }>()
const store = useShellStore()
const {
  inboxCount,
  inboxCards,
  lendRequests,
  needsHumanItems,
  pendingDecisions,
  loadInbox,
  closeInbox,
  approveLendRequest,
  rejectLendRequest,
  handleNeedsHumanItem,
  approveConfirmation,
  rejectConfirmation,
  resolveInboxDecision,
} = useInbox()

const expandedCards = ref<Set<string>>(new Set())

function forceExpanded(card: ConfirmationSummary): boolean {
  return card.tier === 'platform.write' || card.tier === 'gate_request'
}

function isCardOpen(card: ConfirmationSummary): boolean {
  return forceExpanded(card) || expandedCards.value.has(card.confirmationId)
}

function longTermScopeHint(card: ConfirmationSummary): string {
  if (card.capability === 'grant_request') {
    return '今日允许（至今日 23:59）或始终允许将按本次申请范围生效。'
  }
  const sessionLabel = card.sessionId !== undefined && card.sessionName ? `「${card.sessionName}」` : ''
  const originLabel = card.origin ? `「${card.origin}」` : ''
  const scope =
    sessionLabel && originLabel
      ? `仅对${sessionLabel}在${originLabel}的`
      : sessionLabel || originLabel
        ? `仅对${sessionLabel || originLabel}的`
        : '仅对'
  return `今日/始终允许${scope}「${card.capability}」生效。`
}

// 审批动作防连点：主进程虽然幂等，但重复请求会制造失败提示与审计噪音。
const acting = ref(false)
async function guard(action: () => Promise<void>): Promise<void> {
  if (acting.value) return
  acting.value = true
  try {
    await action()
  } finally {
    acting.value = false
  }
}

function toggleCard(card: ConfirmationSummary): void {
  if (forceExpanded(card)) return
  const next = new Set(expandedCards.value)
  if (next.has(card.confirmationId)) next.delete(card.confirmationId)
  else next.add(card.confirmationId)
  expandedCards.value = next
}

async function focusCardTab(card: ConfirmationSummary): Promise<void> {
  if (card.tabId === undefined) return
  await store.invoke('tab_activate', { tabId: card.tabId })
}

let dragState: {
  startScreenX: number
  startScreenY: number
  pointerId: number
  captureEl: HTMLElement | null
} | null = null
let dragRaf = 0
let dragPendingDx = 0
let dragPendingDy = 0

function flushDragDelta(): void {
  dragRaf = 0
  if (dragPendingDx === 0 && dragPendingDy === 0) return
  const dx = dragPendingDx
  const dy = dragPendingDy
  dragPendingDx = 0
  dragPendingDy = 0
  void store.moveFloatingInbox({ x: dx, y: dy })
}

function onHeaderPointerDown(event: PointerEvent): void {
  if (event.button !== 0) return
  const captureEl = event.currentTarget instanceof HTMLElement ? event.currentTarget : null
  try {
    captureEl?.setPointerCapture(event.pointerId)
  } catch {
    // 合成事件可能无活跃指针
  }
  dragState = {
    startScreenX: event.screenX,
    startScreenY: event.screenY,
    pointerId: event.pointerId,
    captureEl,
  }
  dragPendingDx = 0
  dragPendingDy = 0
  window.addEventListener('pointermove', onWindowPointerMove)
  window.addEventListener('pointerup', onWindowPointerUp, { once: true })
  window.addEventListener('pointercancel', onWindowPointerUp, { once: true })
}

function onWindowPointerMove(event: PointerEvent): void {
  if (dragState === null) return
  const dx = event.screenX - dragState.startScreenX
  const dy = event.screenY - dragState.startScreenY
  if (dx === 0 && dy === 0) return
  dragState.startScreenX = event.screenX
  dragState.startScreenY = event.screenY
  dragPendingDx += dx
  dragPendingDy += dy
  if (dragRaf === 0) {
    dragRaf = requestAnimationFrame(flushDragDelta)
  }
}

function onWindowPointerUp(): void {
  if (dragRaf !== 0) {
    cancelAnimationFrame(dragRaf)
    dragRaf = 0
  }
  flushDragDelta()
  if (dragState !== null) {
    try {
      dragState.captureEl?.releasePointerCapture(dragState.pointerId)
    } catch {
      // 忽略已释放
    }
  }
  dragState = null
  window.removeEventListener('pointermove', onWindowPointerMove)
  window.removeEventListener('pointerup', onWindowPointerUp)
  window.removeEventListener('pointercancel', onWindowPointerUp)
}

watch([inboxCount, () => props.surface.openedAt], () => {
  void loadInbox()
})

onMounted(() => {
  void loadInbox()
})

onBeforeUnmount(() => {
  if (dragRaf !== 0) {
    cancelAnimationFrame(dragRaf)
    dragRaf = 0
  }
  dragPendingDx = 0
  dragPendingDy = 0
  dragState = null
  window.removeEventListener('pointermove', onWindowPointerMove)
  window.removeEventListener('pointerup', onWindowPointerUp)
  window.removeEventListener('pointercancel', onWindowPointerUp)
})
</script>
