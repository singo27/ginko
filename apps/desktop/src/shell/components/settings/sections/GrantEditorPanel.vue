<!-- 凭据内联权限添加面板（0025：单身份 / 单站点 / 全浏览器 × 只读 / 操作 × 有效期）。 -->
<template>
  <div class="shell-settings-subpanel space-y-3" data-testid="grant-editor-panel">
    <div class="flex items-center justify-between gap-2">
      <div class="text-xs font-semibold text-text-primary">为「{{ clientName }}」添加权限</div>
      <button type="button" class="shell-btn-ghost shell-btn-xs" @click="$emit('close')">收起</button>
    </div>

    <!-- 1. 范围选择 -->
    <div class="space-y-2">
      <div class="text-2xs font-medium text-text-secondary">授权范围</div>
      <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <button
          type="button"
          :class="cn('shell-choice-card', scopeKind === 'session' && 'active')"
          data-testid="grant-scope-session"
          @click="selectStandardScope('session')"
        >
          <div class="flex items-center gap-1.5 text-xs font-medium text-text-primary">
            <span>单身份</span>
            <span class="shell-badge shell-badge-accent">推荐</span>
          </div>
          <div class="shell-settings-hint">仅限此身份内的网页</div>
        </button>

        <button
          type="button"
          :class="cn('shell-choice-card', scopeKind === 'site' && 'active')"
          data-testid="grant-scope-site"
          @click="selectStandardScope('site')"
        >
          <div class="text-xs font-medium text-text-primary">单站点</div>
          <div class="shell-settings-hint">仅限此身份下的指定站点</div>
        </button>
      </div>

      <!-- 高危全浏览器范围折叠入口（须二次确认） -->
      <div class="shell-settings-accordion">
        <button
          type="button"
          class="shell-settings-accordion-trigger"
          data-testid="grant-toggle-advanced-scope"
          @click="toggleAdvancedScope"
        >
          <span class="flex items-center gap-1.5 text-2xs text-text-secondary">
            <span>全浏览器（跨全部身份）</span>
            <span class="shell-badge shell-badge-danger">高危</span>
          </span>
          <span class="text-2xs text-text-muted">{{ advancedScopeOpen ? '收起' : '展开' }}</span>
        </button>
        <div v-if="advancedScopeOpen" class="shell-settings-accordion-body">
          <button
            type="button"
            :class="cn('shell-choice-card shell-choice-card-danger w-full', scopeKind === 'all_sessions' && 'active')"
            data-testid="grant-scope-all"
            @click="scopeKind = 'all_sessions'"
          >
            <div class="flex items-center gap-1.5 text-xs font-medium text-text-primary">
              <span>全浏览器</span>
              <span class="shell-badge shell-badge-danger">高危</span>
            </div>
            <div class="shell-settings-hint">跨全部身份，可排除指定身份</div>
          </button>
        </div>
      </div>
    </div>

    <!-- 范围具体参数 -->
    <div v-if="scopeKind === 'session' || scopeKind === 'site'" class="space-y-2">
      <div class="flex flex-wrap items-center gap-2">
        <div class="min-w-[180px] flex-1">
          <label class="mb-1 block text-2xs font-medium text-text-secondary">目标身份</label>
          <select v-model="sessionId" class="shell-field shell-field-sm" data-testid="grant-session-select">
            <option value="" disabled>选择身份</option>
            <option v-for="session in sessions" :key="session.id" :value="session.id">
              {{ session.name }}
            </option>
          </select>
        </div>
        <div v-if="scopeKind === 'site'" class="min-w-[220px] flex-1">
          <label class="mb-1 block text-2xs font-medium text-text-secondary">站点地址</label>
          <input
            v-model="origin"
            class="shell-field shell-field-sm"
            data-testid="grant-origin-input"
            placeholder="https://app.example.com"
          />
        </div>
      </div>
      <label v-if="scopeKind === 'site'" class="flex cursor-pointer items-center gap-2 text-2xs text-text-secondary">
        <input v-model="allowSubdomains" type="checkbox" data-testid="grant-allow-subdomains" />
        <span>包含子域名（不含公共托管域）</span>
      </label>
    </div>

    <div v-else class="shell-settings-banner shell-settings-banner-danger flex-col items-stretch gap-2">
      <div>
        <div class="text-xs font-medium text-danger">跨全部身份授权</div>
        <p class="mt-0.5 text-2xs text-text-secondary">允许访问所有未排除身份的登录态，敏感操作仍需确认。</p>
      </div>
      <div v-if="sessions.length > 0">
        <div class="mb-1 text-2xs font-medium text-text-secondary">排除身份（可选）</div>
        <div class="flex flex-wrap gap-1.5">
          <label
            v-for="session in sessions"
            :key="session.id"
            class="inline-flex cursor-pointer items-center gap-1 rounded border border-border-subtle bg-card px-2 py-1 text-2xs text-text-primary"
          >
            <input
              type="checkbox"
              :checked="excludeSessions.includes(session.id)"
              @change="toggleExclude(session.id)"
            />
            <span>{{ session.name }}</span>
          </label>
        </div>
      </div>
      <label class="flex cursor-pointer items-start gap-2 text-2xs text-text-primary">
        <input v-model="confirmAllSessions" type="checkbox" class="mt-0.5" data-testid="grant-confirm-all" />
        <span>确认开启跨身份授权</span>
      </label>
    </div>

    <!-- 2. 深度 & 3. 有效期 -->
    <div class="flex flex-wrap items-end gap-3">
      <div class="min-w-[180px] flex-1">
        <div class="mb-1 text-2xs font-medium text-text-secondary">权限深度</div>
        <div class="shell-segmented w-full">
          <button
            type="button"
            :class="cn('shell-segmented-item flex-1', depth === 'readonly' && 'active')"
            data-testid="grant-depth-readonly"
            @click="depth = 'readonly'"
          >
            只读
          </button>
          <button
            type="button"
            :class="cn('shell-segmented-item flex-1', depth === 'operate' && 'active')"
            data-testid="grant-depth-operate"
            @click="depth = 'operate'"
          >
            操作
          </button>
        </div>
      </div>

      <div class="w-[150px]">
        <label class="mb-1 block text-2xs font-medium text-text-secondary">有效期</label>
        <select v-model="ttl" class="shell-field shell-field-sm" data-testid="grant-ttl-select">
          <option value="today">仅今天</option>
          <option value="30d">30 天</option>
          <option value="forever">长期有效</option>
        </select>
      </div>
    </div>

    <div class="flex flex-wrap items-center justify-between gap-2">
      <span class="text-2xs text-text-muted">
        {{ depth === 'operate' ? '可浏览与点击填表，高危操作仍需确认' : '仅可查看页面与数据，无法操作' }}
      </span>
      <button
        type="button"
        class="shell-btn-primary shell-btn-sm shrink-0"
        :disabled="!canSubmit || submitting"
        data-testid="grant-submit"
        @click="submit"
      >
        {{ submitting ? '保存中…' : '添加权限' }}
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { GrantAdminDepth, GrantAdminScopeKind, GrantAdminTtl, SessionSummary } from '@ginko/desktop-contracts'
import { cn } from '../../../cn'
import { useGrants } from '../../../composables/useGrants'

const props = defineProps<{
  clientId: string
  clientName: string
  sessions: readonly SessionSummary[]
  defaultSessionId?: string
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'created'): void
}>()

const { createGrant } = useGrants()

const scopeKind = ref<GrantAdminScopeKind>('session')
const advancedScopeOpen = ref(false)
const depth = ref<GrantAdminDepth>('operate')
const ttl = ref<GrantAdminTtl>('30d')
const sessionId = ref(props.defaultSessionId || props.sessions[0]?.id || '')
const origin = ref('')
const allowSubdomains = ref(false)
const excludeSessions = ref<string[]>([])
const confirmAllSessions = ref(false)
const submitting = ref(false)

function selectStandardScope(kind: 'session' | 'site'): void {
  scopeKind.value = kind
  if (kind !== 'site') allowSubdomains.value = false
}

function toggleAdvancedScope(): void {
  advancedScopeOpen.value = !advancedScopeOpen.value
  if (!advancedScopeOpen.value && scopeKind.value === 'all_sessions') {
    scopeKind.value = 'session'
    confirmAllSessions.value = false
  }
}

watch(
  () => props.sessions,
  (list) => {
    if (sessionId.value === '' && list.length > 0) {
      sessionId.value = props.defaultSessionId || list[0]?.id || ''
    }
  },
  { immediate: true },
)

function toggleExclude(id: string): void {
  if (excludeSessions.value.includes(id)) {
    excludeSessions.value = excludeSessions.value.filter((item) => item !== id)
  } else {
    excludeSessions.value = [...excludeSessions.value, id]
  }
}

const canSubmit = computed(() => {
  if (scopeKind.value === 'session') return sessionId.value !== ''
  if (scopeKind.value === 'site') return sessionId.value !== '' && origin.value.trim() !== ''
  return confirmAllSessions.value
})

async function submit(): Promise<void> {
  if (!canSubmit.value || submitting.value) return
  submitting.value = true
  try {
    const created = await createGrant({
      clientId: props.clientId,
      scopeKind: scopeKind.value,
      depth: depth.value,
      ...(scopeKind.value !== 'all_sessions' ? { sessionId: sessionId.value } : {}),
      ...(scopeKind.value === 'site' ? { origin: origin.value.trim() } : {}),
      ...(scopeKind.value === 'site' && allowSubdomains.value ? { allowSubdomains: true } : {}),
      ...(scopeKind.value === 'all_sessions' && excludeSessions.value.length > 0
        ? { excludeSessions: excludeSessions.value }
        : {}),
      ttl: ttl.value,
    })
    if (created !== null) {
      emit('created')
      emit('close')
    }
  } finally {
    submitting.value = false
  }
}
</script>
