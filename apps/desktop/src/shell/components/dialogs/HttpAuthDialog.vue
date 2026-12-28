<!--
  HTTP Basic / Digest / Proxy 认证弹层（Layer 4 modal）：
  - 仅由 main 响应 Electron `login` 事件发起，壳层只读投影、经 `ui_submitHttpAuth` 回填；
  - 明确展示真实目标来源并隔离远端 `realm` 文案（W9 防欺骗），明文 HTTP 给出安全提示；
  - 提交或取消后立刻清空本地密码变量；IME 组合期间 Enter 不误提交。
-->
<template>
  <div class="shell-overlay" data-testid="http-auth-dialog">
    <div class="shell-modal w-[440px]" role="dialog" aria-modal="true" :aria-labelledby="titleId" tabindex="-1">
      <div class="shell-modal-title">
        <span :id="titleId">{{ prompt.isProxy ? '代理服务器要求登录' : '网站要求登录' }}</span>
        <button
          type="button"
          class="shell-nav-btn"
          data-testid="http-auth-close"
          :disabled="submitting"
          aria-label="取消登录"
          @click="onCancel"
        >
          ×
        </button>
      </div>

      <div class="mb-3 rounded border border-border-subtle bg-well px-3 py-2">
        <p class="break-all text-xs font-medium text-text-primary" data-testid="http-auth-origin">
          {{ prompt.origin }}
        </p>
        <p
          v-if="prompt.url !== '' && prompt.url !== prompt.origin"
          class="mt-0.5 break-all text-2xs text-text-muted"
          data-testid="http-auth-url"
        >
          {{ prompt.url }}
        </p>
        <p
          v-if="prompt.realm !== ''"
          class="mt-1.5 text-2xs leading-5 text-text-secondary"
          data-testid="http-auth-realm"
        >
          站点说明（来自远端）：{{ prompt.realm }}
        </p>
      </div>

      <p
        v-if="prompt.attempt > 0"
        class="mb-2.5 rounded border border-warning/50 px-2.5 py-1.5 text-2xs text-warning"
        data-testid="http-auth-retry-hint"
      >
        用户名或密码无效，请重新输入。
      </p>

      <p v-if="prompt.insecure" class="mb-3 text-2xs leading-5 text-text-muted" data-testid="http-auth-insecure-hint">
        此连接未使用 HTTPS 加密，账号密码将以明文发送。
      </p>

      <label class="shell-field-label" :for="usernameId">用户名</label>
      <input
        :id="usernameId"
        ref="usernameInput"
        v-model="username"
        type="text"
        class="shell-field"
        data-testid="http-auth-username"
        autocomplete="username"
        spellcheck="false"
        placeholder="输入用户名"
        :disabled="submitting"
        @keydown="onUsernameKeyDown"
      />

      <div class="flex items-center justify-between">
        <label class="shell-field-label" :for="passwordId">密码</label>
        <button
          type="button"
          class="mb-1 text-2xs text-text-secondary hover:text-text-primary"
          data-testid="http-auth-toggle-password"
          :disabled="submitting"
          @click="showPassword = !showPassword"
        >
          {{ showPassword ? '隐藏' : '显示' }}
        </button>
      </div>
      <input
        :id="passwordId"
        ref="passwordInput"
        v-model="password"
        :type="showPassword ? 'text' : 'password'"
        class="shell-field"
        data-testid="http-auth-password"
        autocomplete="current-password"
        placeholder="输入密码"
        :disabled="submitting"
        @keydown="onPasswordKeyDown"
      />

      <div class="mt-4 flex justify-end gap-2">
        <button type="button" class="shell-btn" data-testid="http-auth-cancel" :disabled="submitting" @click="onCancel">
          取消
        </button>
        <button
          type="button"
          class="shell-btn-primary"
          data-testid="http-auth-submit"
          :disabled="submitting"
          @click="onSubmit"
        >
          {{ submitting ? '登录中…' : '登录' }}
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import type { HttpAuthPromptProps, SurfaceSpec } from '@ginko/desktop-contracts'
import { useShellStore } from '../../store'

const props = defineProps<{ surface: SurfaceSpec }>()
const store = useShellStore()

const username = ref('')
const password = ref('')
const showPassword = ref(false)
const submitting = ref(false)
const usernameInput = ref<HTMLInputElement | null>(null)
const passwordInput = ref<HTMLInputElement | null>(null)

const titleId = computed(() => `http-auth-title-${props.surface.surfaceId}`)
const usernameId = computed(() => `http-auth-user-${props.surface.surfaceId}`)
const passwordId = computed(() => `http-auth-pass-${props.surface.surfaceId}`)

const prompt = computed<HttpAuthPromptProps>(() => {
  const raw = props.surface.content.key === 'http-auth' ? props.surface.content.props : undefined
  return {
    challengeId: typeof raw?.challengeId === 'string' ? raw.challengeId : '',
    url: typeof raw?.url === 'string' ? raw.url : '',
    origin: typeof raw?.origin === 'string' ? raw.origin : '',
    host: typeof raw?.host === 'string' ? raw.host : '',
    port: typeof raw?.port === 'number' ? raw.port : 0,
    scheme: typeof raw?.scheme === 'string' ? raw.scheme : 'basic',
    realm: typeof raw?.realm === 'string' ? raw.realm : '',
    isProxy: raw?.isProxy === true,
    attempt: typeof raw?.attempt === 'number' ? raw.attempt : 0,
    insecure: raw?.insecure === true,
  }
})

async function onSubmit(): Promise<void> {
  const challengeId = prompt.value.challengeId
  if (submitting.value || challengeId === '') return
  submitting.value = true
  const currentUser = usernameInput.value?.value ?? username.value
  const currentPass = passwordInput.value?.value ?? password.value
  password.value = ''
  try {
    await store.invoke('ui_submitHttpAuth', {
      challengeId,
      action: 'submit',
      username: currentUser,
      password: currentPass,
    })
  } finally {
    submitting.value = false
  }
}

async function onCancel(): Promise<void> {
  const challengeId = prompt.value.challengeId
  if (submitting.value) return
  submitting.value = true
  password.value = ''
  try {
    if (challengeId !== '') {
      await store.invoke('ui_submitHttpAuth', { challengeId, action: 'cancel' })
    } else {
      await store.closeSurface(props.surface.surfaceId)
    }
  } finally {
    submitting.value = false
  }
}

function onUsernameKeyDown(event: KeyboardEvent): void {
  if (event.isComposing || event.key !== 'Enter') return
  event.preventDefault()
  const currentPass = passwordInput.value?.value ?? password.value
  if (currentPass === '') {
    passwordInput.value?.focus()
    return
  }
  void onSubmit()
}

function onPasswordKeyDown(event: KeyboardEvent): void {
  if (event.isComposing || event.key !== 'Enter') return
  event.preventDefault()
  void onSubmit()
}

watch(
  () => prompt.value.challengeId,
  async (_nextId, prevId) => {
    submitting.value = false
    password.value = ''
    showPassword.value = false
    if (prevId !== undefined && prompt.value.attempt === 0) {
      username.value = ''
    }
    await nextTick()
    if (prompt.value.attempt > 0 && username.value !== '') {
      passwordInput.value?.focus()
    } else {
      usernameInput.value?.focus()
    }
  },
  { immediate: true },
)
</script>
