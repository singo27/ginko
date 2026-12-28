<!-- 密码管理（设置 › 个人数据）：全局与当前身份加密凭据的搜索、导入、新增、编辑、按需查看、复制与删除。 -->
<template>
  <div data-testid="passwords-workspace" class="flex min-h-0 flex-1 flex-col bg-card">
    <!-- 顶部操作栏 -->
    <div class="flex shrink-0 flex-wrap items-center gap-2 border-b border-border-subtle bg-card px-4 py-2 text-xs">
      <div class="inline-flex items-center rounded-[7px] border border-border-subtle bg-well p-0.5">
        <button
          v-for="tab in scopeTabs"
          :key="tab.value"
          type="button"
          :data-testid="`passwords-scope-${tab.value}`"
          :class="
            cn(
              'h-6 rounded-[5px] px-2.5 text-2xs font-medium transition-colors',
              scopeFilter === tab.value
                ? 'bg-card text-text-primary shadow-sm'
                : 'text-text-secondary hover:text-text-primary',
            )
          "
          @click="setScopeFilter(tab.value)"
        >
          {{ tab.label }}
        </button>
      </div>

      <span class="text-2xs text-text-muted tabular-nums">共 {{ items.length }} 条</span>
      <span class="flex-1" />

      <input
        v-model="query"
        data-testid="passwords-search-input"
        class="shell-field !mb-0 !h-7 !w-48"
        placeholder="搜索网站或账号"
        @input="onQueryInput"
      />
      <button
        type="button"
        data-testid="passwords-import-direct"
        class="shell-btn !h-7"
        :disabled="importing || !available"
        @click="importFromChrome('direct')"
      >
        从 Chrome 导入
      </button>
      <button
        type="button"
        data-testid="passwords-import-csv"
        class="shell-btn !h-7"
        :disabled="importing || !available"
        @click="importFromChrome('csv')"
      >
        CSV 导入
      </button>
      <button
        type="button"
        data-testid="passwords-add-button"
        class="shell-btn-primary !h-7"
        :disabled="!available"
        @click="openCreateForm"
      >
        新增密码
      </button>
    </div>

    <!-- 钥匙串不可用告警 / 导入结果条 -->
    <div
      v-if="!available && !loading"
      data-testid="passwords-unavailable-banner"
      class="shrink-0 border-b border-border-subtle bg-danger/10 px-4 py-2 text-xs text-danger"
    >
      系统钥匙串当前不可用（safeStorage 不可用），已禁用明文读写与保存密码。
    </div>

    <div
      v-if="statusBanner !== null"
      data-testid="passwords-status-banner"
      class="flex shrink-0 items-start justify-between gap-3 border-b border-border-subtle bg-well px-4 py-2 text-xs"
    >
      <div class="space-y-0.5">
        <div :class="statusBanner.ok ? 'font-medium text-text-primary' : 'font-medium text-danger'">
          {{ statusBanner.title }}
        </div>
        <div v-for="(msg, idx) in statusBanner.messages" :key="idx" class="text-2xs text-text-secondary">
          {{ msg }}
        </div>
      </div>
      <button type="button" class="shell-nav-btn !h-6 !w-6 shrink-0" aria-label="关闭提示" @click="statusBanner = null">
        ×
      </button>
    </div>

    <!-- 新增 / 编辑表单抽屉 -->
    <div
      v-if="editorOpen"
      data-testid="passwords-editor"
      class="shrink-0 border-b border-border-subtle bg-well px-4 py-3 text-xs"
    >
      <div class="mb-2 flex items-center justify-between">
        <span class="font-semibold text-text-primary">{{ editingId === null ? '新增站点密码' : '编辑站点密码' }}</span>
        <button type="button" class="shell-nav-btn !h-6 !w-6" aria-label="关闭表单" @click="closeEditor">×</button>
      </div>
      <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
        <label class="flex flex-col gap-1">
          <span class="text-2xs text-text-muted">网站地址</span>
          <input
            v-model="draftOrigin"
            data-testid="passwords-editor-origin"
            class="shell-field !mb-0 !h-7 !text-xs"
            placeholder="https://example.com"
          />
        </label>
        <label class="flex flex-col gap-1">
          <span class="text-2xs text-text-muted">账号</span>
          <input
            v-model="draftUsername"
            data-testid="passwords-editor-username"
            class="shell-field !mb-0 !h-7 !text-xs"
            placeholder="用户名 / 邮箱 / 手机号"
          />
        </label>
        <label class="flex flex-col gap-1">
          <span class="text-2xs text-text-muted">{{ editingId === null ? '密码' : '新密码（留空则保持原密码）' }}</span>
          <div class="flex items-center gap-1">
            <input
              v-model="draftPassword"
              :type="showDraftPassword ? 'text' : 'password'"
              data-testid="passwords-editor-password"
              class="shell-field !mb-0 !h-7 flex-1 !text-xs"
              :placeholder="editingId === null ? '输入密码' : '留空不变'"
            />
            <button
              type="button"
              class="shell-btn !h-7 shrink-0 px-2 text-2xs"
              @click="showDraftPassword = !showDraftPassword"
            >
              {{ showDraftPassword ? '隐藏' : '显示' }}
            </button>
          </div>
        </label>
        <div class="flex flex-col gap-1">
          <span class="text-2xs text-text-muted">作用域</span>
          <div class="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              data-testid="passwords-editor-scope-global"
              :class="
                cn(
                  'h-7 rounded-[6px] border px-2 text-xs font-medium transition-colors',
                  draftScope === 'global'
                    ? 'border-accent bg-accent/15 text-accent'
                    : 'border-border-subtle bg-card text-text-secondary hover:bg-well',
                )
              "
              @click="draftScope = 'global'"
            >
              全局（全身份）
            </button>
            <button
              type="button"
              data-testid="passwords-editor-scope-session"
              :disabled="activeSession === null"
              :class="
                cn(
                  'flex h-7 items-center justify-center gap-1.5 rounded-[6px] border px-2 text-xs font-medium transition-colors disabled:opacity-40',
                  draftScope === 'session'
                    ? 'border-accent bg-accent/15 text-accent'
                    : 'border-border-subtle bg-card text-text-secondary hover:bg-well',
                )
              "
              @click="draftScope = 'session'"
            >
              <span
                v-if="activeSession !== null"
                :class="cn('shell-identity-dot h-1.5 w-1.5 shrink-0 rounded-full', identityClass(activeSession.color))"
              />
              <span class="truncate">{{ activeSession?.name ?? '当前身份' }}</span>
            </button>
          </div>
        </div>
      </div>

      <div class="mt-2.5 flex items-center justify-between gap-2">
        <span v-if="editorError !== ''" class="text-2xs text-danger">{{ editorError }}</span>
        <span v-else class="text-2xs text-text-muted">密码将使用系统钥匙串加密保存</span>
        <div class="flex items-center gap-2">
          <button type="button" class="shell-btn !h-7" :disabled="saving" @click="closeEditor">取消</button>
          <button
            type="button"
            data-testid="passwords-editor-submit"
            class="shell-btn-primary !h-7"
            :disabled="saving"
            @click="submitEditor"
          >
            {{ editingId === null ? '保存' : '保存修改' }}
          </button>
        </div>
      </div>
    </div>

    <!-- 凭据列表主体 -->
    <div class="min-h-0 flex-1 overflow-y-auto px-4 py-3">
      <div v-if="loading && items.length === 0" class="py-12 text-center text-xs text-text-muted">
        正在加载已保存密码…
      </div>

      <div v-else-if="items.length === 0" class="flex flex-col items-center justify-center gap-3 py-14 text-center">
        <div class="text-sm font-medium text-text-primary">
          {{ query.trim() !== '' ? '没有匹配的密码记录' : '还没有保存任何密码' }}
        </div>
        <p class="max-w-sm text-xs text-text-muted">
          {{
            query.trim() !== ''
              ? '换个域名或账号关键词试试。'
              : '可直接从 Chrome 一键导入（全身份可用），或在网页首次登录时自动提示保存。'
          }}
        </p>
        <div v-if="query.trim() === '' && available" class="flex items-center gap-2">
          <button
            type="button"
            class="shell-btn-primary !h-8"
            :disabled="importing"
            @click="importFromChrome('direct')"
          >
            从 Chrome 直接导入
          </button>
          <button type="button" class="shell-btn !h-8" :disabled="importing" @click="importFromChrome('csv')">
            选择 CSV 文件导入
          </button>
        </div>
      </div>

      <div v-else class="divide-y divide-border-subtle rounded-[10px] border border-border-subtle bg-card">
        <div
          v-for="item in items"
          :key="item.credentialId"
          data-testid="password-row"
          class="flex flex-wrap items-center gap-3 px-3.5 py-2.5 text-xs hover:bg-well/60"
          @contextmenu.prevent.stop="openPasswordRowMenu(item)"
        >
          <div class="min-w-[180px] flex-1">
            <div class="flex items-center gap-2">
              <span class="truncate font-medium text-text-primary">{{ hostOf(item.origin) }}</span>
              <span
                :class="
                  cn(
                    'shrink-0 rounded px-1.5 py-0.5 text-2xs leading-none',
                    item.scope === 'global' ? 'bg-accent/15 text-accent' : 'bg-well text-text-secondary',
                  )
                "
              >
                {{ item.scope === 'global' ? '全局' : sessionLabel(item.sessionId) }}
              </span>
            </div>
            <div class="mt-0.5 flex flex-wrap items-center gap-2 text-2xs text-text-muted">
              <span class="truncate font-mono">{{ item.origin }}</span>
              <span>·</span>
              <span class="truncate text-text-secondary">{{ item.username || '（无账号）' }}</span>
            </div>
          </div>

          <div class="flex items-center gap-1.5 font-mono text-xs text-text-secondary">
            <span data-testid="password-row-secret" class="max-w-[180px] truncate rounded bg-well px-2 py-0.5">
              {{ revealedMap[item.credentialId] ?? '••••••••' }}
            </span>
          </div>

          <div class="flex shrink-0 items-center gap-1">
            <button
              type="button"
              data-testid="password-row-reveal"
              class="shell-btn !h-7 px-2 text-2xs"
              :disabled="!available"
              @click="toggleReveal(item.credentialId)"
            >
              {{ revealedMap[item.credentialId] !== undefined ? '隐藏' : '查看' }}
            </button>
            <button
              type="button"
              data-testid="password-row-copy"
              class="shell-btn !h-7 px-2 text-2xs"
              :disabled="!available"
              @click="copyPassword(item.credentialId)"
            >
              {{ copiedId === item.credentialId ? '已复制' : '复制' }}
            </button>
            <button
              type="button"
              data-testid="password-row-edit"
              class="shell-btn !h-7 px-2 text-2xs"
              :disabled="!available"
              @click="openEditForm(item)"
            >
              编辑
            </button>
            <button
              type="button"
              data-testid="password-row-delete"
              class="shell-btn-danger !h-7 px-2 text-2xs"
              @click="requestDelete(item.credentialId)"
            >
              {{ confirmDeleteId === item.credentialId ? '确认删除' : '删除' }}
            </button>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import type { PasswordScope, SavedPasswordSummary } from '@ginko/desktop-contracts'
import { cn } from '../../cn'
import { identityClass } from '../../identity'
import { useShellStore } from '../../store'

const store = useShellStore()
const activeSession = computed(() => store.activeSession)

const scopeTabs = [
  { value: 'all' as const, label: '全部' },
  { value: 'global' as const, label: '全局' },
  { value: 'session' as const, label: '当前身份' },
]

const scopeFilter = ref<'all' | PasswordScope>('all')
const query = ref('')
const items = ref<SavedPasswordSummary[]>([])
const available = ref(true)
const loading = ref(false)
const importing = ref(false)

const revealedMap = reactive<Record<string, string | undefined>>({})
const copiedId = ref<string | null>(null)
const confirmDeleteId = ref<string | null>(null)
const statusBanner = ref<{ ok: boolean; title: string; messages: string[] } | null>(null)

const editorOpen = ref(false)
const editingId = ref<string | null>(null)
const editingSessionId = ref<string | null>(null)
const draftOrigin = ref('')
const draftUsername = ref('')
const draftPassword = ref('')
const draftScope = ref<PasswordScope>('global')
const showDraftPassword = ref(false)
const editorError = ref('')
const saving = ref(false)

let searchTimer: ReturnType<typeof setTimeout> | null = null
let copyTimer: ReturnType<typeof setTimeout> | null = null
let deleteTimer: ReturnType<typeof setTimeout> | null = null

function clearRevealed(): void {
  for (const key of Object.keys(revealedMap)) {
    delete revealedMap[key]
  }
}

function hostOf(origin: string): string {
  try {
    return new URL(origin).host
  } catch {
    return origin
  }
}

function sessionLabel(sessionId: string | null): string {
  if (sessionId === null) return '当前身份'
  return store.sessions.find((s) => s.id === sessionId)?.name ?? '当前身份'
}

async function loadPasswords(): Promise<void> {
  loading.value = true
  try {
    const res = await store.invoke('password_list', {
      scope: scopeFilter.value,
      ...(query.value.trim() !== '' ? { query: query.value.trim() } : {}),
    })
    if (res !== null) {
      items.value = res.items
      available.value = res.available
    }
  } finally {
    loading.value = false
  }
}

function setScopeFilter(next: 'all' | PasswordScope): void {
  scopeFilter.value = next
  void loadPasswords()
}

function onQueryInput(): void {
  if (searchTimer !== null) clearTimeout(searchTimer)
  searchTimer = setTimeout(() => {
    searchTimer = null
    void loadPasswords()
  }, 150)
}

function openCreateForm(): void {
  editingId.value = null
  editingSessionId.value = null
  draftOrigin.value = ''
  draftUsername.value = ''
  draftPassword.value = ''
  draftScope.value = scopeFilter.value === 'session' && activeSession.value !== null ? 'session' : 'global'
  showDraftPassword.value = false
  editorError.value = ''
  editorOpen.value = true
}

function openEditForm(item: SavedPasswordSummary): void {
  editingId.value = item.credentialId
  editingSessionId.value = item.sessionId
  draftOrigin.value = item.origin
  draftUsername.value = item.username
  draftPassword.value = ''
  draftScope.value = item.scope
  showDraftPassword.value = false
  editorError.value = ''
  editorOpen.value = true
}

function closeEditor(): void {
  editorOpen.value = false
  editingId.value = null
  editingSessionId.value = null
  draftPassword.value = ''
  editorError.value = ''
}

async function submitEditor(): Promise<void> {
  editorError.value = ''
  const origin = draftOrigin.value.trim()
  if (origin === '') {
    editorError.value = '请输入网站地址（如 https://example.com）'
    return
  }
  if (editingId.value === null && draftPassword.value === '') {
    editorError.value = '请输入密码'
    return
  }
  saving.value = true
  try {
    if (editingId.value === null) {
      const res = await store.invoke('password_save', {
        scope: draftScope.value,
        origin,
        username: draftUsername.value.trim(),
        password: draftPassword.value,
      })
      if (res !== null) {
        closeEditor()
        await loadPasswords()
      }
    } else {
      const targetSessionId =
        draftScope.value === 'session' ? (editingSessionId.value ?? activeSession.value?.id) : undefined
      const res = await store.invoke('password_update', {
        credentialId: editingId.value,
        origin,
        username: draftUsername.value.trim(),
        scope: draftScope.value,
        ...(targetSessionId !== undefined ? { sessionId: targetSessionId } : {}),
        ...(draftPassword.value !== '' ? { password: draftPassword.value } : {}),
      })
      if (res !== null) {
        delete revealedMap[editingId.value]
        closeEditor()
        await loadPasswords()
      }
    }
  } finally {
    saving.value = false
  }
}

async function toggleReveal(credentialId: string): Promise<void> {
  if (revealedMap[credentialId] !== undefined) {
    delete revealedMap[credentialId]
    return
  }
  const res = await store.invoke('password_reveal', { credentialId })
  if (res !== null) {
    revealedMap[credentialId] = res.password
  }
}

async function copyPassword(credentialId: string): Promise<void> {
  const res = await store.invoke('password_reveal', { credentialId })
  if (res === null) return
  try {
    await navigator.clipboard.writeText(res.password)
    copiedId.value = credentialId
    if (copyTimer !== null) clearTimeout(copyTimer)
    copyTimer = setTimeout(() => {
      copiedId.value = null
      copyTimer = null
    }, 2000)
  } catch {
    // 剪贴板不可用时静默忽略
  }
}

async function requestDelete(credentialId: string): Promise<void> {
  if (confirmDeleteId.value !== credentialId) {
    confirmDeleteId.value = credentialId
    if (deleteTimer !== null) clearTimeout(deleteTimer)
    deleteTimer = setTimeout(() => {
      confirmDeleteId.value = null
      deleteTimer = null
    }, 3000)
    return
  }
  if (deleteTimer !== null) clearTimeout(deleteTimer)
  deleteTimer = null
  confirmDeleteId.value = null
  const res = await store.invoke('password_remove', { credentialId })
  if (res !== null) {
    delete revealedMap[credentialId]
    await loadPasswords()
  }
}

async function importFromChrome(mode: 'direct' | 'csv'): Promise<void> {
  importing.value = true
  statusBanner.value = null
  try {
    const res = await store.invoke('migrate_chromePasswords', { mode, scope: 'global' })
    if (res !== null) {
      statusBanner.value = {
        ok: res.ok,
        title: `${res.ok ? 'Chrome 密码导入完成' : '未导入密码'}：导入 ${res.imported} 条，重复 ${res.duplicates} 条，跳过 ${res.skipped} 条（全身份可用）`,
        messages: res.messages,
      }
      await loadPasswords()
    }
  } finally {
    importing.value = false
  }
}

function openPasswordRowMenu(item: SavedPasswordSummary): void {
  void store.shellUi('password_showMenu', {
    credentialId: item.credentialId,
    revealed: revealedMap[item.credentialId] !== undefined,
  })
}

watch(
  () => store.ui.pendingPasswordManagerCommand?.seq ?? 0,
  () => {
    const pending = store.ui.pendingPasswordManagerCommand
    if (pending === null) return
    store.ui.pendingPasswordManagerCommand = null
    const cmd = pending.command
    if (cmd.action === 'reveal-toggle') {
      void toggleReveal(cmd.credentialId)
      return
    }
    if (cmd.action === 'edit') {
      const target = items.value.find((item) => item.credentialId === cmd.credentialId)
      if (target !== undefined) openEditForm(target)
      return
    }
    delete revealedMap[cmd.credentialId]
    void loadPasswords()
  },
)

watch(
  () => store.activeSession?.id ?? null,
  () => {
    closeEditor()
    clearRevealed()
    void loadPasswords()
  },
)

onMounted(() => {
  void loadPasswords()
})

onBeforeUnmount(() => {
  clearRevealed()
  if (searchTimer !== null) clearTimeout(searchTimer)
  if (copyTimer !== null) clearTimeout(copyTimer)
  if (deleteTimer !== null) clearTimeout(deleteTimer)
})
</script>
