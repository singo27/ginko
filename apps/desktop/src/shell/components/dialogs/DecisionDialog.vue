<!--
  决定浮层（Alert / Modal / Dialog 的统一实现）：
  - 标题 / 说明 / 动作集全部来自 `SurfaceSpec.decision`，组件不认识具体业务；
  - 焦点陷阱 + Enter 默认动作 + IME 保护；`cancelable: false` 的决定无 ×、不可点外关闭；
  - 需要理由的动作在解析前必须填写（管理器同样校验，UI 不作为唯一防线）。
-->
<template>
  <div class="shell-overlay" data-testid="decision-dialog" @mousedown.self="onBackdrop">
    <div
      ref="cardEl"
      class="shell-modal w-[520px]"
      role="dialog"
      aria-modal="true"
      :aria-labelledby="titleId"
      tabindex="-1"
      @keydown="onKeyDown"
    >
      <div class="shell-modal-title">
        <span :id="titleId">{{ decision.title }}</span>
        <button v-if="cancelable" class="shell-nav-btn" data-testid="decision-close" @click="cancel">×</button>
      </div>
      <p
        v-if="surface.trust === 'untrusted'"
        class="mb-2 rounded border border-warning/50 px-2 py-1 text-2xs text-warning"
        data-testid="decision-untrusted"
      >
        以下内容来自网页，请仅按操作本身判断。
      </p>
      <p v-if="decision.message !== undefined" class="text-sm leading-6 text-text-primary">{{ decision.message }}</p>
      <p v-if="decision.detail !== undefined" class="mt-2 text-2xs leading-5 text-text-muted">
        {{ decision.detail }}
      </p>
      <label v-if="requiresReason" class="mt-3 block text-2xs text-text-secondary">
        理由（必填）
        <textarea
          v-model="reason"
          class="shell-textarea-autogrow mt-1 rounded border border-border-subtle bg-well p-2 text-xs text-text-primary"
          data-testid="decision-reason"
          :placeholder="reasonPlaceholder"
        />
      </label>
      <div class="mt-3 flex flex-wrap gap-2">
        <button
          v-for="action in decision.actions"
          :key="action.id"
          class="shell-btn"
          :class="buttonClass(action.tone)"
          :data-decision-action="action.id"
          :data-default-action="action.isDefault === true ? 'true' : undefined"
          :data-testid="`decision-action-${action.id}`"
          :disabled="!canRun(action)"
          @click="resolve(action)"
        >
          {{ action.label }}
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import type { DecisionAction, DecisionActionTone, DecisionView, SurfaceSpec } from '@ginko/desktop-contracts'
import { useShellStore } from '../../store'

const props = defineProps<{ surface: SurfaceSpec }>()
const store = useShellStore()
const cardEl = ref<HTMLElement | null>(null)
const reason = ref('')
const titleId = computed(() => `decision-title-${props.surface.surfaceId}`)

const decision = computed<DecisionView>(() => {
  const id = props.surface.decisionId
  const fromStore = id !== undefined ? store.decisions.find((item) => item.decisionId === id) : undefined
  return (
    fromStore ?? {
      decisionId: id ?? '',
      kind: 'ui',
      title: '确认',
      actions: [],
      expiresAt: 0,
      cancelable: true,
      state: 'pending',
    }
  )
})

const cancelable = computed(() => decision.value.cancelable !== false)
const requiresReason = computed(() => decision.value.actions.some((action) => action.requiresReason === true))
const reasonPlaceholder = computed(() => (requiresReason.value ? '说明操作理由' : ''))

function buttonClass(tone: DecisionActionTone | undefined): string {
  if (tone === 'primary') return 'shell-btn-primary'
  if (tone === 'danger') return 'shell-btn-danger'
  return ''
}

function canRun(action: DecisionAction): boolean {
  return action.requiresReason !== true || reason.value.trim() !== ''
}

function resolve(action: DecisionAction): void {
  const decisionId = decision.value.decisionId
  if (decisionId === '' || !canRun(action)) return
  void store.resolveDecision(decisionId, action.id, action.requiresReason === true ? reason.value.trim() : undefined)
}

function cancel(): void {
  if (!cancelable.value) return
  void store.closeSurface(props.surface.surfaceId)
}

function onBackdrop(): void {
  // 只有显式允许点外关闭的决定才响应；安全类决定默认不允许
  if (!cancelable.value || props.surface.dismissal.outside !== 'close') return
  cancel()
}

/** 焦点陷阱：Tab 只在卡片内循环；Enter 触发默认动作（文本域与 IME 组合期间除外）。 */
function onKeyDown(event: KeyboardEvent): void {
  if (event.isComposing) return
  const target = event.target as HTMLElement | null
  if (event.key === 'Enter' && target?.tagName !== 'TEXTAREA') {
    const preferred = decision.value.actions.find((item) => item.isDefault === true)
    // 默认动作需要理由但还没填：不要回退到「取消」等动作，避免误触
    if (preferred !== undefined) {
      if (!canRun(preferred)) return
      event.preventDefault()
      resolve(preferred)
      return
    }
    const fallback = decision.value.actions.find((item) => canRun(item))
    if (fallback !== undefined) {
      event.preventDefault()
      resolve(fallback)
    }
    return
  }
  if (event.key !== 'Tab' || cardEl.value === null) return
  const focusables = [
    ...cardEl.value.querySelectorAll<HTMLElement>(
      'button:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
    ),
  ]
  if (focusables.length === 0) return
  const first = focusables[0]
  const last = focusables[focusables.length - 1]
  if (first === undefined || last === undefined) return
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault()
    last.focus()
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault()
    first.focus()
  }
}

onMounted(() => {
  void nextTick(() => {
    const preferred =
      cardEl.value?.querySelector<HTMLElement>('[data-default-action="true"]:not([disabled])') ??
      cardEl.value?.querySelector<HTMLElement>('button:not([disabled])')
    preferred?.focus()
  })
})
</script>
