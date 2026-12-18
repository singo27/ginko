<!-- 聚焦登录框下方原生自动填充候选列表（Layer 4 `password-autofill`）：零明文、不抢网页键焦。 -->
<template>
  <div
    data-testid="password-autofill-dialog"
    class="shell-popover-card flex h-full w-full flex-col overflow-hidden text-xs text-text-primary"
    @pointerdown.prevent
  >
    <div class="flex shrink-0 items-center justify-between border-b border-border-subtle bg-well px-2.5 py-1.5">
      <span class="truncate text-2xs font-medium text-text-muted">自动填充 · {{ hostLabel }}</span>
      <button
        type="button"
        class="shell-nav-btn !h-5 !w-5 shrink-0 text-xs"
        title="关闭（Esc）"
        aria-label="关闭自动填充"
        @click="close"
      >
        ×
      </button>
    </div>

    <div class="min-h-0 flex-1 overflow-y-auto p-1">
      <button
        v-for="item in autofillProps.items"
        :key="item.credentialId"
        type="button"
        data-testid="password-autofill-item"
        class="flex w-full items-center gap-2 rounded-[6px] px-2 py-1.5 text-left transition-colors hover:bg-well"
        :disabled="applying"
        @click="apply(item.credentialId)"
      >
        <svg
          width="13"
          height="13"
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
        <div class="min-w-0 flex-1">
          <div class="truncate font-medium text-text-primary">{{ item.username || '（无账号）' }}</div>
          <div class="truncate text-2xs text-text-muted">••••••••</div>
        </div>
        <span
          :class="
            cn(
              'shrink-0 rounded px-1.5 py-0.5 text-2xs leading-none',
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
import type { PasswordAutofillPromptProps, SurfaceSpec } from '@ginko/contracts'
import { cn } from '../../cn'
import { useShellStore } from '../../store'

const props = defineProps<{ surface: SurfaceSpec }>()
const store = useShellStore()
const applying = ref(false)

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
  if (applying.value || autofillProps.value.requestId === '') return
  applying.value = true
  try {
    await store.invoke('password.applyAutofill', {
      requestId: autofillProps.value.requestId,
      credentialId,
    })
  } finally {
    applying.value = false
  }
}

function close(): void {
  void store.closeSurface(props.surface.surfaceId)
}
</script>
