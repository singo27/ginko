<!-- 首次登录或改密后右上角轻浮层（Layer 4 `password-save`）：不携带明文密码，确认后由 main 落密文库。 -->
<template>
  <div
    data-testid="password-save-dialog"
    class="shell-popover-card !bg-card flex h-full w-full flex-col gap-2.5 p-3.5 text-xs text-text-primary"
  >
    <div class="flex items-center justify-between gap-2">
      <div class="flex min-w-0 items-center gap-1.5">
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
        <span class="truncate font-semibold">{{ promptProps.mode === 'update' ? '更新密码' : '保存密码' }}</span>
      </div>
      <button
        type="button"
        data-testid="password-save-close"
        class="shell-nav-btn !h-6 !w-6 shrink-0"
        title="暂不保存（Esc）"
        aria-label="暂不保存"
        @click="dismiss"
      >
        ×
      </button>
    </div>

    <div
      class="truncate rounded-[6px] border border-border-subtle bg-well px-2.5 py-1.5 font-mono text-2xs text-text-secondary"
    >
      {{ promptProps.origin }}
    </div>

    <label class="flex flex-col gap-1">
      <span class="text-2xs text-text-muted">账号</span>
      <input
        v-model="usernameDraft"
        data-testid="password-save-username"
        class="shell-field !mb-0 !h-7 !text-xs"
        placeholder="用户名 / 邮箱 / 手机号"
        @keydown.enter="onImeSafeEnter($event, () => void confirmSave())"
      />
    </label>

    <div class="flex flex-col gap-1">
      <span class="text-2xs text-text-muted">作用域</span>
      <div class="grid grid-cols-2 gap-1.5">
        <button
          type="button"
          data-testid="password-save-scope-global"
          :class="
            cn(
              'h-7 rounded-[6px] border px-2 text-xs font-medium transition-colors',
              scope === 'global'
                ? 'border-accent bg-accent/15 text-accent'
                : 'border-border-subtle bg-card text-text-secondary hover:bg-well',
            )
          "
          @click="scope = 'global'"
        >
          全局（全身份）
        </button>
        <button
          type="button"
          data-testid="password-save-scope-session"
          :disabled="activeSession === null"
          :class="
            cn(
              'flex h-7 items-center justify-center gap-1.5 rounded-[6px] border px-2 text-xs font-medium transition-colors disabled:opacity-40',
              scope === 'session'
                ? 'border-accent bg-accent/15 text-accent'
                : 'border-border-subtle bg-card text-text-secondary hover:bg-well',
            )
          "
          @click="scope = 'session'"
        >
          <span
            v-if="activeSession !== null"
            :class="cn('shell-identity-dot h-1.5 w-1.5 shrink-0 rounded-full', identityClass(activeSession.color))"
          />
          <span class="truncate">{{ activeSession?.name ?? '当前身份' }}</span>
        </button>
      </div>
    </div>

    <div class="mt-auto flex items-center justify-end gap-2 pt-1">
      <button
        type="button"
        data-testid="password-save-dismiss"
        class="shell-btn !h-7"
        :disabled="submitting"
        @click="dismiss"
      >
        暂不
      </button>
      <button
        type="button"
        data-testid="password-save-confirm"
        class="shell-btn-primary !h-7"
        :disabled="submitting"
        @click="confirmSave"
      >
        {{ promptProps.mode === 'update' ? '更新' : '保存' }}
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { PasswordSavePromptProps, PasswordScope, SurfaceSpec } from '@ginko/desktop-contracts'
import { cn } from '../../cn'
import { identityClass } from '../../identity'
import { onImeSafeEnter } from '../../ime'
import { useShellStore } from '../../store'

const props = defineProps<{ surface: SurfaceSpec }>()
const store = useShellStore()
const activeSession = computed(() => store.activeSession)

const promptProps = computed<PasswordSavePromptProps>(() => {
  if (props.surface.content.key === 'password-save') return props.surface.content.props
  return { promptId: '', origin: '', username: '', mode: 'save', defaultScope: 'session' }
})

const usernameDraft = ref(promptProps.value.username)
const scope = ref<PasswordScope>(promptProps.value.defaultScope)
const submitting = ref(false)

watch(
  () => promptProps.value.promptId,
  () => {
    usernameDraft.value = promptProps.value.username
    scope.value = promptProps.value.defaultScope
  },
)

async function confirmSave(): Promise<void> {
  if (submitting.value || promptProps.value.promptId === '') return
  submitting.value = true
  try {
    await store.invoke('password_resolvePrompt', {
      promptId: promptProps.value.promptId,
      action: 'save',
      scope: scope.value,
      username: usernameDraft.value.trim(),
    })
  } finally {
    submitting.value = false
  }
}

async function dismiss(): Promise<void> {
  if (submitting.value || promptProps.value.promptId === '') return
  submitting.value = true
  try {
    await store.invoke('password_resolvePrompt', {
      promptId: promptProps.value.promptId,
      action: 'dismiss',
    })
  } finally {
    submitting.value = false
  }
}
</script>
