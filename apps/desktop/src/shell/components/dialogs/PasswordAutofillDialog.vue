<!-- 聚焦登录框下方原生自动填充候选列表（Layer 4 `password-autofill`）：零明文、不抢网页键焦、实色不透底。 -->
<template>
  <div
    data-testid="password-autofill-dialog"
    class="shell-popover-card !bg-card !p-0 flex h-full w-full flex-col overflow-hidden text-xs text-text-primary"
    @pointerdown.prevent
  >
    <div class="flex h-[34px] shrink-0 items-center justify-between border-b border-border-subtle bg-well px-3">
      <span class="truncate text-2xs font-medium text-text-secondary">自动填充 · {{ hostLabel }}</span>
      <button
        type="button"
        data-testid="password-autofill-close"
        class="shell-nav-btn !h-5 !w-5 shrink-0 text-xs"
        title="关闭（Esc）"
        aria-label="关闭自动填充"
        @pointerdown.prevent.stop="close"
        @click="close"
      >
        ×
      </button>
    </div>

    <div class="min-h-0 flex-1 space-y-0.5 overflow-y-auto p-1.5">
      <button
        v-for="item in autofillProps.items"
        :key="item.credentialId"
        type="button"
        data-testid="password-autofill-item"
        class="flex h-[44px] w-full items-center gap-2.5 rounded-[7px] px-2.5 text-left transition-colors hover:bg-well"
        :disabled="applying"
        @pointerdown.prevent="apply(item.credentialId)"
        @click="apply(item.credentialId)"
      >
        <svg
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          class="shrink-0 text-accent"
          aria-hidden="true"
        >
          <circle cx="7.5" cy="15.5" r="5.5" />
          <path d="m21 2-9.6 9.6" />
          <path d="m15.5 7.5 3 3L22 7l-3-3" />
        </svg>
        <div class="min-w-0 flex-1 leading-tight">
          <div class="truncate font-medium text-text-primary">{{ item.username || '（无账号）' }}</div>
          <div class="mt-0.5 truncate text-2xs tracking-wider text-text-muted">••••••••</div>
        </div>
        <span
          :class="
            cn(
              'shrink-0 rounded px-1.5 py-0.5 text-2xs font-medium leading-none',
              item.scope === 'global' ? 'bg-accent/15 text-accent' : 'bg-well text-text-secondary',
            )
          "
        >
          {{ item.scope === 'global' ? '全局' : (item.sessionName ?? '当前身份') }}
        </span>
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import type { PasswordAutofillPromptProps, SurfaceSpec } from '@ginko/desktop-contracts'
import { cn } from '../../cn'
import { useShellStore } from '../../store'

const props = defineProps<{ surface: SurfaceSpec }>()
const store = useShellStore()
const applying = ref(false)
let closed = false

const autofillProps = computed<PasswordAutofillPromptProps>(() => {
  if (props.surface.content.key === 'password-autofill') return props.surface.content.props
  return { requestId: '', origin: '', items: [] }
})

const hostLabel = computed(() => {
  try {
    return new URL(autofillProps.value.origin).host
  } catch {
    return autofillProps.value.origin
  }
})

async function apply(credentialId: string): Promise<void> {
  if (applying.value || closed || autofillProps.value.requestId === '') return
  applying.value = true
  try {
    await store.invoke('password_applyAutofill', {
      requestId: autofillProps.value.requestId,
      credentialId,
    })
  } finally {
    applying.value = false
  }
}

function close(): void {
  if (closed) return
  closed = true
  void store.closeSurface(props.surface.surfaceId)
}
</script>
