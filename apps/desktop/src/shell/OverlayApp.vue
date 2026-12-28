<!--
  浮层渲染根（viewKind=overlay）：
  - 按 OverlayProjection 的 surfaces / decisions 经内容注册表动态挂载；
  - catcher 覆盖 overlay 平面空白区，点外关闭与 shield 一击收回由 main 同 tick 处理；
  - 卡片矩形来自 main 求解的 surface.rect（相对 overlayRect）；
  - 同停靠区的非模态轻浮层（如 find 与 inbox）并存时均可交互；存在模态时仅栈顶可交互，下层 inert 冻结。
-->
<template>
  <div
    ref="rootEl"
    class="shell-root relative h-full w-full text-text-primary"
    :class="rootClass"
    data-testid="layer4-overlay-root"
  >
    <div class="absolute inset-0" data-testid="overlay-catcher" @pointerdown="onCatcher" />
    <div v-if="overlayError !== null" class="shell-overlay" data-testid="overlay-error-boundary">
      <div class="w-[360px]">
        <ErrorBoundaryFallback
          compact
          title="浮层面板渲染异常"
          :message="overlayError"
          primary-label="重试"
          :secondary-label="surfaces.length > 0 ? '关闭面板' : ''"
          @retry="retryOverlay"
          @secondary="dismissBrokenSurface"
        />
      </div>
    </div>
    <template v-else>
      <div
        v-for="(surface, index) in surfaces"
        :key="
          surface.content.key === 'omnibox'
            ? `surface:omnibox:${overlayResetKey}`
            : `${surface.surfaceId}:${overlayResetKey}`
        "
        class="absolute"
        :style="surfaceStyle(surface)"
        :data-surface-id="surface.surfaceId"
        :data-surface-key="surface.content.key"
        :inert="hasModalSurface && index !== surfaces.length - 1"
        :aria-hidden="hasModalSurface && index !== surfaces.length - 1 ? 'true' : 'false'"
      >
        <component :is="componentForSurface(surface.content.key)" :surface="surface" />
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onErrorCaptured, ref, watch } from 'vue'
import type { SurfaceSpec } from '@ginko/desktop-contracts'
import { getBridge } from './bridge'
import { cn } from './cn'
import ErrorBoundaryFallback from './components/layout/ErrorBoundaryFallback.vue'
import { useShellKeyboard } from './composables/useShellKeyboard'
import { identityClass } from './identity'
import { componentForSurface } from './overlay-registry'
import { surfaceCssBox } from './overlay-geometry'
import { useShellStore } from './store'

const store = useShellStore()
const ui = computed(() => store.ui)
const surfaces = computed(() => store.ui.surfaces)
const hasModalSurface = computed(() => surfaces.value.some((surface) => surface.modality === 'window'))
const rootEl = ref<HTMLElement | null>(null)
const overlayError = ref<string | null>(null)
const overlayResetKey = ref(0)

const rootClass = computed(() =>
  cn(
    ui.value.theme === 'light' && 'theme-light',
    identityClass(store.sessionColor ?? store.activeSession?.color ?? 'crimson'),
  ),
)

function reportBoundaryError(event: string, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error)
  const stack = error instanceof Error ? error.stack?.split('\n').slice(1, 4).join('\n') : undefined
  try {
    void getBridge()
      .invoke('shell_reportError', {
        level: 'error',
        event,
        message: message.slice(0, 500),
        ...(stack !== undefined && stack !== '' ? { stack: stack.slice(0, 1_500) } : {}),
      })
      .catch(() => {})
  } catch {
    // 单测或桥未就绪时静默
  }
}

onErrorCaptured((error, _instance, info) => {
  reportBoundaryError(`vue-boundary-overlay-${String(info)}`, error)
  overlayError.value = (error instanceof Error ? error.message : String(error)).slice(0, 240)
  return false
})

function retryOverlay(): void {
  overlayError.value = null
  overlayResetKey.value += 1
}

function dismissBrokenSurface(): void {
  overlayError.value = null
  overlayResetKey.value += 1
  const top = surfaces.value[surfaces.value.length - 1]
  if (top !== undefined) {
    void store.closeSurface(top.surfaceId)
  }
}

function surfaceStyle(surface: SurfaceSpec): Record<string, string> {
  const overlay = store.overlayRect ?? { x: 0, y: 0, width: 0, height: 0 }
  const rect = surface.rect
  if (rect === undefined) return { left: '0px', top: '0px' }
  const box = surfaceCssBox(rect, overlay, store.overlayUiScale)
  return {
    left: `${box.left}px`,
    top: `${box.top}px`,
    width: `${box.width}px`,
    height: `${box.height}px`,
  }
}

function onCatcher(): void {
  void store.reportPointerDown('catcher')
}

const FOCUSABLE_SELECTOR =
  'input:not([disabled]), textarea:not([disabled]), select:not([disabled]), button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])'

function topSurfaceElement(): HTMLElement | undefined {
  const wrappers = rootEl.value?.querySelectorAll<HTMLElement>('[data-surface-id]')
  return wrappers?.[wrappers.length - 1]
}

async function focusTopSurface(): Promise<void> {
  const topSpec = surfaces.value[surfaces.value.length - 1]
  if (
    topSpec?.content.key === 'password-autofill' ||
    topSpec?.content.key === 'password-save' ||
    topSpec?.content.key === 'omnibox'
  ) {
    return
  }
  await nextTick()
  const top = topSurfaceElement()
  if (top === undefined) return
  top.querySelector<HTMLElement>(FOCUSABLE_SELECTOR)?.focus()
}

useShellKeyboard((event) => {
  if (event.key === 'Tab' && hasModalSurface.value) {
    const top = topSurfaceElement()
    if (top !== undefined) {
      const focusables = Array.from(top.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
        (el) => el.offsetParent !== null || el.getClientRects().length > 0,
      )
      if (focusables.length > 0) {
        const first = focusables[0]!
        const last = focusables[focusables.length - 1]!
        const active = document.activeElement as HTMLElement | null
        if (event.shiftKey) {
          if (active === null || active === first || !top.contains(active)) {
            event.preventDefault()
            last.focus()
          }
        } else if (active === null || active === last || !top.contains(active)) {
          event.preventDefault()
          first.focus()
        }
      } else {
        event.preventDefault()
      }
      return
    }
  }
  const meta = event.metaKey || event.ctrlKey
  if (meta && event.key.toLowerCase() === 'k') {
    event.preventDefault()
    void store.toggleCommandPalette()
    return
  }
  const hasFind = surfaces.value.some((surface) => surface.content.key === 'find')
  if (meta && hasFind && event.key.toLowerCase() === 'g') {
    event.preventDefault()
    void store.invoke('find_next', { forward: !event.shiftKey })
    return
  }
  if (meta && hasFind && event.key.toLowerCase() === 'f') {
    event.preventDefault()
    const input = rootEl.value?.querySelector<HTMLInputElement>('[data-testid="find-input"]')
    input?.focus()
    input?.select()
    return
  }
  if (event.key !== 'Escape') return
  const top = surfaces.value[surfaces.value.length - 1]
  if (top === undefined || top.dismissal.esc === false) return
  const decision =
    top.decisionId !== undefined ? store.decisions.find((item) => item.decisionId === top.decisionId) : undefined
  if (decision !== undefined && decision.cancelable === false) return
  event.preventDefault()
  if (top.content.key === 'find') {
    void store.invoke('find_stop', {})
    return
  }
  void store.closeSurface(top.surfaceId)
})

watch(
  () => surfaces.value.map((surface) => surface.surfaceId).join(','),
  () => {
    if (overlayError.value !== null) {
      overlayError.value = null
    }
    void focusTopSurface()
  },
)

void focusTopSurface()
</script>
