<!-- 凭据内联权限添加面板（0025：单身份 / 单站点 / 全浏览器 × 只读 / 操作 × 有效期）。 -->
<template>
  <div class="border-t border-border-subtle bg-well/45 px-4.5 py-3.5" data-testid="grant-editor-panel">
    <div class="mb-2.5 flex items-center justify-between gap-2">
      <div class="text-xs font-semibold text-text-primary">为「{{ clientName }}」添加权限</div>
      <button type="button" class="shell-btn-ghost !h-[24px] !px-2 text-2xs" @click="$emit('close')">收起</button>
    </div>

    <p class="mb-3 rounded bg-well px-2.5 py-1.5 text-2xs text-text-muted">
      单页借出无需在此预配：由 Agent 按需向指定标签发起借出申请后，在收件箱批准即可生效，同源内畅行、顶层跨域自动收回。
    </p>

    <!-- 1. 范围选择 -->
    <div class="mb-3 space-y-2">
      <div class="text-2xs font-medium text-text-secondary">授权范围</div>
      <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <button
          type="button"
          :class="
            cn(
              'rounded-lg border px-2.5 py-2 text-left transition-colors',
              scopeKind === 'session'
                ? 'border-accent bg-card text-text-primary'
                : 'border-border-subtle bg-card/60 text-text-secondary hover:bg-card',
            )
          "
          data-testid="grant-scope-session"
          @click="selectStandardScope('session')"
        >
          <div class="flex items-center gap-1.5 text-xs font-medium text-text-primary">
            <span>单身份</span>
            <span class="rounded bg-accent/15 px-1.5 py-0.5 text-2xs text-accent">推荐</span>
          </div>
          <div class="mt-0.5 text-2xs text-text-muted">该身份内全站畅行，与其他身份物理隔离</div>
        </button>

        <button
          type="button"
          :class="
            cn(
              'rounded-lg border px-2.5 py-2 text-left transition-colors',
              scopeKind === 'site'
                ? 'border-accent bg-card text-text-primary'
                : 'border-border-subtle bg-card/60 text-text-secondary hover:bg-card',
            )
          "
          data-testid="grant-scope-site"
          @click="selectStandardScope('site')"
        >
          <div class="text-xs font-medium text-text-primary">单站点</div>
          <div class="mt-0.5 text-2xs text-text-muted">默认精确到 Origin，仅限指定身份下的该站点</div>
        </button>
      </div>

      <!-- 高危全浏览器范围折叠入口（0025 §1.3：高危折叠，须二次确认） -->
      <div class="rounded-lg border border-border-subtle bg-card/40">
        <button
          type="button"
          class="flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-left text-2xs text-text-secondary hover:bg-well/50"
          data-testid="grant-toggle-advanced-scope"
          @click="toggleAdvancedScope"
        >
          <span class="flex items-center gap-1.5">
            <span>高级高危范围：全浏览器（跨全部身份）</span>
            <span class="rounded bg-danger/15 px-1.5 py-0.5 text-2xs font-medium text-danger">高危</span>
          </span>
          <span class="text-text-muted">{{ advancedScopeOpen ? '收起' : '展开' }}</span>
        </button>
        <div v-if="advancedScopeOpen" class="border-t border-border-subtle p-2">
          <button
            type="button"
            :class="
              cn(
                'w-full rounded-lg border px-2.5 py-2 text-left transition-colors',
                scopeKind === 'all_sessions'
                  ? 'border-danger bg-danger/5 text-text-primary'
                  : 'border-border-subtle bg-card/60 text-text-secondary hover:bg-card',
              )
            "
            data-testid="grant-scope-all"
            @click="scopeKind = 'all_sessions'"
          >
            <div class="flex items-center gap-1.5 text-xs font-medium text-text-primary">
              <span>全浏览器</span>
              <span class="rounded bg-danger/15 px-1.5 py-0.5 text-2xs text-danger">高危 · 须二次确认</span>
            </div>
            <div class="mt-0.5 text-2xs text-text-muted">跨全部身份通用，可选排除隐私身份（如银行 / 邮箱）</div>
          </button>
        </div>
      </div>
    </div>

    <!-- 范围具体参数 -->
    <div v-if="scopeKind === 'session' || scopeKind === 'site'" class="mb-3 space-y-2">
      <div class="flex flex-wrap items-center gap-2">
        <div class="min-w-[180px] flex-1">
          <label class="mb-1 block text-2xs font-medium text-text-secondary">目标身份</label>
          <select v-model="sessionId" class="shell-field !mb-0 !h-[30px] !text-xs" data-testid="grant-session-select">
            <option value="" disabled>选择身份</option>
            <option v-for="session in sessions" :key="session.id" :value="session.id">
              {{ session.name }}
            </option>
          </select>
        </div>
        <div v-if="scopeKind === 'site'" class="min-w-[220px] flex-1">
          <label class="mb-1 block text-2xs font-medium text-text-secondary">精确站点（Origin）</label>
          <input
            v-model="origin"
            class="shell-field !mb-0 !h-[30px] !text-xs"
            data-testid="grant-origin-input"
            placeholder="如：https://app.example.com"
          />
        </div>
      </div>
      <label v-if="scopeKind === 'site'" class="flex cursor-pointer items-center gap-2 text-2xs text-text-secondary">
        <input v-model="allowSubdomains" type="checkbox" data-testid="grant-allow-subdomains" />
        <span>允许匹配该域名下所有子域名（仅限自有/非公共托管域，禁用 *.github.io 等共享域）</span>
      </label>
    </div>

    <div v-else class="mb-3 rounded-lg border border-danger/30 bg-danger/5 p-2.5">
      <div class="text-xs font-medium text-danger">高危范围：跨全部身份授权</div>
      <p class="mt-0.5 text-2xs text-text-secondary">
        将允许该 Agent 访问所有未被排除身份的登录态。系统仍会自动拦截文件上传、任意 JS 执行、资金写闸门与人工专属能力。
      </p>
      <div v-if="sessions.length > 0" class="mt-2">
        <div class="mb-1 text-2xs font-medium text-text-secondary">可选：排除隐私身份（如个人银行 / 邮箱）</div>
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
      <label class="mt-2.5 flex cursor-pointer items-start gap-2 text-2xs text-text-primary">
        <input v-model="confirmAllSessions" type="checkbox" class="mt-0.5" data-testid="grant-confirm-all" />
        <span>我确认要为该凭据开启跨全部未排除身份的授权</span>
      </label>
    </div>

    <!-- 2. 深度 & 3. 有效期 -->
    <div class="mb-3 flex flex-wrap items-end gap-3">
      <div class="min-w-[200px] flex-1">
        <div class="mb-1 text-2xs font-medium text-text-secondary">权限深度</div>
        <div class="flex gap-2">
          <button
            type="button"
            :class="
              cn(
                'flex-1 rounded border px-2.5 py-1.5 text-xs font-medium transition-colors',
                depth === 'readonly'
                  ? 'border-accent bg-card text-text-primary'
                  : 'border-border-subtle bg-card/60 text-text-secondary hover:bg-card',
              )
            "
            data-testid="grant-depth-readonly"
            @click="depth = 'readonly'"
          >
            只读（看）
          </button>
          <button
            type="button"
            :class="
              cn(
                'flex-1 rounded border px-2.5 py-1.5 text-xs font-medium transition-colors',
                depth === 'operate'
                  ? 'border-accent bg-card text-text-primary'
                  : 'border-border-subtle bg-card/60 text-text-secondary hover:bg-card',
              )
            "
            data-testid="grant-depth-operate"
            @click="depth = 'operate'"
          >
            操作（看 + 动）
          </button>
        </div>
      </div>

      <div class="w-[150px]">
        <label class="mb-1 block text-2xs font-medium text-text-secondary">有效期</label>
        <select v-model="ttl" class="shell-field !mb-0 !h-[30px] !text-xs" data-testid="grant-ttl-select">
          <option value="today">仅今天</option>
          <option value="30d">30 天</option>
          <option value="forever">长期有效</option>
        </select>
      </div>
    </div>

    <div class="flex flex-wrap items-center justify-between gap-2">
      <span class="text-2xs text-text-muted">
        {{
          depth === 'operate'
            ? '普通浏览与点击填表零弹窗；不抢人当前页、不含任意 JS/文件上传，资金写仍弹确认卡。'
            : '读页、截图、查数据与历史全程零弹窗，无法执行点击、输入或新建标签。'
        }}
      </span>
      <button
        type="button"
        class="shell-btn-primary !h-[30px] shrink-0"
        :disabled="!canSubmit || submitting"
        data-testid="grant-submit"
        @click="submit"
      >
        {{ submitting ? '保存中…' : '确认添加权限' }}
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
