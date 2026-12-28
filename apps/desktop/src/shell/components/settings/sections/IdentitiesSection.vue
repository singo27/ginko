<!-- 分栏：身份与网络（网络与代理 / 浏览器标识 / 身份管理 / 当前身份隐私与权限 / 系统默认浏览器）。 -->
<template>
  <!-- 1. 网络与标识 -->
  <div>
    <div class="shell-settings-section-title">
      <h2 class="text-xs font-semibold text-text-secondary">网络与标识</h2>
    </div>

    <section class="shell-settings-card" data-testid="proxy-pool">
      <div class="shell-settings-row flex-wrap">
        <div class="min-w-[160px] flex-1">
          <div class="text-sm font-medium text-text-primary">默认出口</div>
          <p class="mt-0.5 text-2xs text-text-muted">未单独指定代理的身份将默认使用此网络出口</p>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <select
            v-model="softwareMode"
            data-testid="software-proxy-mode"
            class="shell-field !mb-0 !h-[32px] w-[152px] !text-xs"
            @change="saveSoftware"
          >
            <option value="system">跟随系统</option>
            <option value="direct">直连</option>
            <option value="profile">选择已有配置</option>
          </select>
          <select
            v-if="softwareMode === 'profile'"
            v-model="softwareProfileId"
            data-testid="software-proxy-profile"
            class="shell-field !mb-0 !h-[32px] min-w-[180px] !text-xs"
            @change="saveSoftware"
          >
            <option value="" disabled>选择配置</option>
            <option v-for="profile in profiles" :key="profile.id" :value="profile.id">
              {{ profile.name }}（{{ profile.protocol }}://{{ profile.host }}:{{ profile.port }}）
            </option>
          </select>
        </div>
      </div>

      <div class="shell-settings-row" data-testid="browser-identity-card">
        <div class="min-w-0 max-w-[540px] flex-1 pr-3">
          <div class="text-sm font-medium text-text-primary">隐藏 Ginko 浏览器标识</div>
          <p class="mt-0.5 text-2xs text-text-muted">
            移除默认 User-Agent 中的 Ginko 客户端标识，仅保留标准 Chromium（不影响单身份自定义 UA）
          </p>
        </div>
        <label class="shell-switch" title="隐藏默认 User-Agent 中的 Ginko 客户端标识">
          <input
            type="checkbox"
            class="sr-only"
            data-testid="toggle-hide-client-user-agent"
            :checked="hideClientUserAgent"
            @change="toggleHideClientUserAgent"
          />
          <span :class="cn('shell-switch-track', hideClientUserAgent && 'checked')">
            <span class="shell-switch-thumb" />
          </span>
        </label>
      </div>

      <div class="shell-settings-row">
        <div class="flex min-w-0 flex-1 items-center gap-2">
          <span class="text-sm font-medium text-text-primary">代理配置池</span>
          <span
            v-if="profiles.length > 0"
            class="rounded-full bg-well px-2 py-0.5 text-2xs tabular-nums text-text-muted"
          >
            {{ profiles.length }}
          </span>
          <span v-else class="text-2xs text-text-muted">暂无已保存配置</span>
        </div>
        <button
          type="button"
          class="shell-btn !h-[28px] shrink-0 !px-2.5 text-2xs"
          data-testid="proxy-profile-toggle-form"
          @click="showProxyForm = !showProxyForm"
        >
          {{ showProxyForm ? '收起' : '+ 添加代理' }}
        </button>
      </div>

      <div v-for="profile in profiles" :key="profile.id" class="shell-settings-row flex-wrap">
        <template v-if="editingId === profile.id">
          <div class="grid w-full grid-cols-1 gap-2 sm:grid-cols-12">
            <input
              v-model="editName"
              class="shell-field !mb-0 !h-[30px] !text-xs sm:col-span-4"
              maxlength="64"
              placeholder="配置名"
            />
            <input
              v-model="editEndpoint"
              class="shell-field !mb-0 !h-[30px] !text-xs sm:col-span-4"
              placeholder="host:port"
            />
            <input
              v-model="editUsername"
              class="shell-field !mb-0 !h-[30px] !text-xs sm:col-span-2"
              autocomplete="off"
              placeholder="用户名"
            />
            <input
              v-model="editPassword"
              class="shell-field !mb-0 !h-[30px] !text-xs sm:col-span-2"
              type="password"
              autocomplete="new-password"
              placeholder="新密码"
            />
          </div>
          <div class="flex w-full items-center justify-end gap-2">
            <button
              type="button"
              class="shell-btn !h-[28px] !px-2.5 text-2xs"
              @click="editClearCredential = !editClearCredential"
            >
              {{ editClearCredential ? '将清除账密' : '清除账密' }}
            </button>
            <button type="button" class="shell-btn !h-[28px] !px-2.5 text-2xs" @click="cancelEdit">取消</button>
            <button type="button" class="shell-btn-primary !h-[28px] !px-3 text-2xs" @click="saveEdit">保存</button>
          </div>
        </template>
        <template v-else>
          <div class="min-w-0 flex-1">
            <div class="truncate text-sm font-medium text-text-primary">{{ profile.name }}</div>
            <div class="mt-0.5 flex flex-wrap items-center gap-1.5 font-mono text-2xs text-text-muted">
              <span>{{ profile.protocol }}://{{ profile.host }}:{{ profile.port }}</span>
              <span
                v-if="profile.hasCredential"
                class="rounded bg-well px-1.5 py-0.5 font-sans font-medium text-text-secondary"
              >
                已存账密
              </span>
            </div>
          </div>
          <div class="flex shrink-0 items-center gap-1.5">
            <button type="button" class="shell-btn !h-[28px] !px-2.5 text-2xs" @click="beginEdit(profile)">编辑</button>
            <button
              type="button"
              class="shell-btn-danger !h-[28px] !px-2.5 text-2xs"
              @click="removeProfile(profile.id)"
            >
              删除
            </button>
          </div>
        </template>
      </div>

      <div v-if="showProxyForm" class="border-t border-border-subtle/75 bg-well/35 px-4.5 py-3.5">
        <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-12">
          <input
            v-model="draft.name"
            class="shell-field !mb-0 !h-[32px] !text-xs sm:col-span-4"
            maxlength="64"
            placeholder="配置名（如 香港节点）"
          />
          <select v-model="draft.protocol" class="shell-field !mb-0 !h-[32px] !text-xs sm:col-span-2">
            <option value="http">HTTP</option>
            <option value="https">HTTPS</option>
            <option value="socks5">SOCKS5</option>
          </select>
          <input
            v-model="draft.host"
            class="shell-field !mb-0 !h-[32px] !text-xs sm:col-span-4"
            placeholder="主机地址"
          />
          <input v-model="draft.port" class="shell-field !mb-0 !h-[32px] !text-xs sm:col-span-2" placeholder="端口" />
          <input
            v-model="draft.username"
            class="shell-field !mb-0 !h-[32px] !text-xs sm:col-span-4"
            autocomplete="off"
            placeholder="用户名（可选）"
          />
          <input
            v-model="draft.password"
            class="shell-field !mb-0 !h-[32px] !text-xs sm:col-span-4"
            type="password"
            autocomplete="new-password"
            placeholder="密码（可选）"
          />
          <div class="flex items-center justify-end gap-2 sm:col-span-4">
            <button type="button" class="shell-btn !h-[32px] !px-3 text-xs" @click="showProxyForm = false">取消</button>
            <button
              type="button"
              class="shell-btn-primary !h-[32px] shrink-0 !px-3.5 text-xs"
              data-testid="proxy-profile-create"
              @click="submitNewProxy"
            >
              添加配置
            </button>
          </div>
        </div>
      </div>
    </section>
  </div>

  <!-- 2. 身份 -->
  <div>
    <div class="shell-settings-section-title">
      <div class="flex items-center gap-2">
        <h2 class="text-xs font-semibold text-text-secondary">身份</h2>
        <span class="rounded-full bg-well px-2 py-0.5 text-2xs tabular-nums text-text-muted">
          {{ sessions.length }}
        </span>
      </div>
      <button type="button" class="shell-btn-primary !h-[30px] shrink-0" @click="openIdentityEditor('create')">
        + 新建身份
      </button>
    </div>

    <section class="shell-settings-card">
      <div
        v-for="session in sessions"
        :key="session.id"
        draggable="true"
        :class="
          cn(
            'shell-settings-row relative flex-wrap',
            dragSessionId === session.id && 'shell-session-dragging',
            dropTarget?.sessionId === session.id && dropTarget.edge === 'before' && 'shell-session-drop-before',
            dropTarget?.sessionId === session.id && dropTarget.edge === 'after' && 'shell-session-drop-after',
          )
        "
        @dragstart="onSessionDragStart($event, session.id)"
        @dragover="onSessionDragOver($event, session)"
        @dragleave="onSessionDragLeave($event, session.id)"
        @drop="onSessionDrop($event, session.id)"
        @dragend="onSessionDragEnd"
        @contextmenu.prevent="openSessionMenu(session.id)"
      >
        <div class="flex min-w-0 flex-1 items-center gap-3">
          <span :class="cn('shell-identity-dot h-2.5 w-2.5 shrink-0 rounded-full', identityClass(session.color))" />
          <div class="min-w-0 flex-1">
            <div class="flex flex-wrap items-center gap-2">
              <span class="truncate text-sm font-medium text-text-primary">{{ session.name }}</span>
              <span
                v-if="session.pinned"
                class="rounded bg-well px-1.5 py-0.5 text-2xs font-medium text-text-secondary"
              >
                已固定
              </span>
              <span
                v-if="session.id === activeSession?.id"
                :class="cn('shell-scope-badge shell-scope-badge-identity !h-[20px]', identityClass(session.color))"
              >
                当前
              </span>
              <span
                v-if="session.health === 'expired' || session.health === 'challenge'"
                :class="
                  cn(
                    'rounded px-1.5 py-0.5 text-2xs font-medium',
                    healthClass(session.health),
                    session.health === 'challenge' ? 'bg-danger/15' : 'bg-warning/15',
                  )
                "
              >
                {{ healthLabel(session.health) }}
              </span>
              <span
                v-if="session.proxyBlocked"
                class="rounded bg-danger/15 px-1.5 py-0.5 text-2xs font-medium text-danger"
              >
                代理阻断
              </span>
              <span
                v-if="session.pendingCount > 0"
                class="rounded-full bg-warning px-1.5 py-0.5 text-2xs leading-none font-semibold tabular-nums text-card"
              >
                {{ session.pendingCount }}
              </span>
            </div>
            <div class="mt-0.5 flex flex-wrap items-center gap-1.5 text-2xs text-text-muted">
              <template
                v-if="identitySubtitle(session.accountHint, session.platform, store.installedPackages) !== '未标注'"
              >
                <span>{{ identitySubtitle(session.accountHint, session.platform, store.installedPackages) }}</span>
                <span>·</span>
              </template>
              <span>{{ proxyModeLabel(session.proxy?.mode, session.proxyLabel) }}</span>
              <template v-if="(session.userAgent ?? '').trim() !== ''">
                <span>·</span>
                <span>自定义 UA</span>
              </template>
            </div>
          </div>
        </div>

        <div class="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            :class="cn('shell-btn !h-[28px] !w-[28px] !px-0', session.pinned && '!border-accent/50 !text-accent')"
            data-testid="identity-pin-toggle"
            :title="session.pinned ? '取消固定' : '固定到顶部'"
            :aria-label="session.pinned ? '取消固定' : '固定到顶部'"
            @click="togglePinSession(session.id)"
          >
            <svg
              width="13"
              height="13"
              viewBox="0 0 24 24"
              :fill="session.pinned ? 'currentColor' : 'none'"
              stroke="currentColor"
              stroke-width="1.85"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <g transform="rotate(45 12 12)">
                <path d="M12 17v5" />
                <path
                  d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"
                />
              </g>
            </svg>
          </button>
          <button
            type="button"
            class="shell-btn !h-[28px] !px-2.5 text-2xs"
            data-testid="identity-inspect-exposure"
            @click="openIdentityExposure(session.id)"
          >
            暴露面
          </button>
          <button type="button" class="shell-btn !h-[28px] !px-2.5 text-2xs" @click="openSessionEditor(session)">
            编辑
          </button>
          <button
            v-if="session.id !== activeSession?.id"
            type="button"
            class="shell-btn !h-[28px] !border-accent/50 !px-2.5 text-2xs !text-accent"
            @click="selectSession(session.id)"
          >
            切换
          </button>
          <button
            type="button"
            class="shell-btn !h-[28px] !w-[28px] !px-0"
            data-testid="identity-more-menu"
            title="更多操作（上移 / 下移 / 新窗口 / 删除）"
            aria-label="更多操作"
            @click="openSessionMenu(session.id)"
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <circle cx="5" cy="12" r="1.65" />
              <circle cx="12" cy="12" r="1.65" />
              <circle cx="19" cy="12" r="1.65" />
            </svg>
          </button>
        </div>
      </div>
    </section>
  </div>

  <!-- 3. 当前身份数据与权限 -->
  <div>
    <div class="shell-settings-section-title">
      <h2 class="text-xs font-semibold text-text-secondary">当前身份数据与权限</h2>
      <span
        v-if="activeSession !== null"
        :class="cn('shell-scope-badge shell-scope-badge-identity', identityClass(activeSession.color))"
      >
        <span :class="cn('shell-identity-dot h-2 w-2 rounded-full', identityClass(activeSession.color))" />
        <span>{{ activeSession.name }}</span>
      </span>
    </div>

    <section class="shell-settings-card">
      <div class="shell-settings-row flex-wrap">
        <div class="min-w-[160px] flex-1">
          <div class="text-sm font-medium text-text-primary">清除站点数据</div>
          <p class="mt-0.5 text-2xs text-text-muted">按站点地址清理当前身份的 Cookie 与本地缓存</p>
        </div>
        <div class="flex w-full items-center gap-2 sm:w-auto sm:min-w-[320px]">
          <input
            v-model="siteDataOrigin"
            data-testid="site-data-origin"
            class="shell-field !mb-0 !h-[32px] flex-1 !text-xs"
            placeholder="https://app.example.com"
            spellcheck="false"
            @input="resetClearConfirm"
            @keydown.enter="onImeSafeEnter($event, () => void clearSiteData())"
          />
          <button
            type="button"
            class="shell-btn-danger !h-[32px] shrink-0"
            data-testid="clear-site-data"
            @click="clearSiteData"
          >
            {{ confirmClearOrigin !== null ? '再点确认' : '清除' }}
          </button>
        </div>
      </div>

      <div class="shell-settings-row flex-col !items-stretch gap-2.5" data-testid="site-permissions">
        <div class="flex items-center justify-between gap-2">
          <div class="text-sm font-medium text-text-primary">站点设备权限</div>
          <span v-if="grants.length === 0" class="text-2xs text-text-muted">暂无已允许的站点权限</span>
        </div>

        <div v-if="grants.length > 0" class="flex flex-col divide-y divide-border-subtle/75">
          <div
            v-for="grant in grants"
            :key="grant.origin"
            class="flex flex-wrap items-center justify-between gap-2 py-2 first:pt-0 last:pb-0"
          >
            <span class="min-w-[180px] flex-1 truncate font-mono text-xs text-text-primary" :title="grant.origin">
              {{ grant.origin }}
            </span>
            <div class="flex flex-wrap items-center gap-1.5">
              <span
                v-for="permission in grant.permissions"
                :key="permission"
                class="inline-flex items-center gap-1.5 rounded-md border border-border-subtle bg-well px-2 py-0.5 text-2xs text-text-primary"
              >
                <span>{{ devicePermissionLabel(permission) }}</span>
                <button
                  type="button"
                  class="text-danger hover:underline"
                  title="撤销此项权限"
                  @click="revoke(grant.origin, permission)"
                >
                  撤销
                </button>
              </span>
              <button
                type="button"
                class="ml-1 text-2xs text-text-muted hover:text-danger"
                @click="revoke(grant.origin)"
              >
                全部撤销
              </button>
            </div>
          </div>
        </div>
      </div>
    </section>
  </div>

  <!-- 4. 系统集成 -->
  <div>
    <div class="shell-settings-section-title">
      <h2 class="text-xs font-semibold text-text-secondary">系统集成</h2>
    </div>

    <section class="shell-settings-card">
      <div class="shell-settings-row">
        <div class="min-w-0 flex-1 pr-3">
          <div class="flex items-center gap-2">
            <span class="text-sm font-medium text-text-primary">默认浏览器</span>
            <span
              :class="
                cn(
                  'rounded-full px-2 py-0.5 text-2xs font-medium',
                  isDefaultBrowser ? 'bg-success/15 text-success' : 'bg-well text-text-muted',
                )
              "
            >
              {{ isDefaultBrowser ? '已设为默认' : '未设为默认' }}
            </span>
          </div>
          <p class="mt-0.5 text-2xs text-text-muted">使用 Ginko 打开外部应用中的网页链接</p>
        </div>
        <button type="button" class="shell-btn !h-[30px] shrink-0" @click="setDefaultBrowser(!isDefaultBrowser)">
          {{ isDefaultBrowser ? '取消默认' : '设为默认' }}
        </button>
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { devicePermissionLabel, type SessionSummary } from '@ginko/desktop-contracts'
import { cn } from '../../../cn'
import { computeSessionDropPlan, healthClass, healthLabel, identityClass } from '../../../identity'
import { onImeSafeEnter } from '../../../ime'
import { identitySubtitle, proxyModeLabel } from '../../../labels'
import { useIdentities } from '../../../composables/useIdentities'
import { useMigration } from '../../../composables/useMigration'
import { usePermissions } from '../../../composables/usePermissions'
import { useProxyPool } from '../../../composables/useProxyPool'
import { useShellStore } from '../../../store'

const store = useShellStore()
const {
  profiles,
  softwareMode,
  softwareProfileId,
  draft,
  editingId,
  editName,
  editEndpoint,
  editUsername,
  editPassword,
  editClearCredential,
  saveSoftware,
  createProfile,
  beginEdit,
  cancelEdit,
  saveEdit,
  removeProfile,
} = useProxyPool()
const sessions = computed(() => store.sessions)
const activeSession = computed(() => store.activeSession)
const isDefaultBrowser = computed(() => store.isDefaultBrowser)
const hideClientUserAgent = computed(() => store.snapshot?.app.preferences.hideClientUserAgent === true)
const showProxyForm = ref(false)

async function toggleHideClientUserAgent(): Promise<void> {
  await store.invoke('settings_update', {
    patch: { hideClientUserAgent: !hideClientUserAgent.value },
  })
}

async function submitNewProxy(): Promise<void> {
  const beforeCount = profiles.value.length
  await createProfile()
  if (profiles.value.length > beforeCount) {
    showProxyForm.value = false
  }
}

const {
  openIdentityEditor,
  openIdentityExposure,
  openSessionEditor,
  selectSession,
  togglePinSession,
  dropSessionOn,
  openSessionMenu,
} = useIdentities()

const dragSessionId = ref<string | null>(null)
const dropTarget = ref<{ sessionId: string; edge: 'before' | 'after' } | null>(null)

function onSessionDragStart(event: DragEvent, sessionId: string): void {
  dragSessionId.value = sessionId
  dropTarget.value = null
  if (event.dataTransfer !== null) {
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData('text/plain', sessionId)
  }
}

function onSessionDragOver(event: DragEvent, target: SessionSummary): void {
  const draggingId = dragSessionId.value
  if (draggingId === null || draggingId === target.id) return
  const el = event.currentTarget
  if (!(el instanceof HTMLElement)) return
  const rect = el.getBoundingClientRect()
  const edge: 'before' | 'after' = event.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
  const plan = computeSessionDropPlan(sessions.value, draggingId, target.id, edge)
  if (plan === null) {
    if (dropTarget.value?.sessionId === target.id) dropTarget.value = null
    return
  }
  event.preventDefault()
  if (event.dataTransfer !== null) event.dataTransfer.dropEffect = 'move'
  dropTarget.value = { sessionId: target.id, edge }
}

function onSessionDragLeave(event: DragEvent, sessionId: string): void {
  const current = event.currentTarget
  const related = event.relatedTarget
  if (current instanceof HTMLElement && related instanceof Node && current.contains(related)) return
  if (dropTarget.value?.sessionId === sessionId) dropTarget.value = null
}

function onSessionDrop(event: DragEvent, targetSessionId: string): void {
  event.preventDefault()
  const draggingId = dragSessionId.value
  const currentDrop = dropTarget.value
  dragSessionId.value = null
  dropTarget.value = null
  if (draggingId === null) return
  const edge = currentDrop?.sessionId === targetSessionId ? currentDrop.edge : 'before'
  void dropSessionOn(draggingId, targetSessionId, edge)
}

function onSessionDragEnd(): void {
  dragSessionId.value = null
  dropTarget.value = null
}
const { setDefaultBrowser } = useMigration()
const { grants, load: loadPermissions, ensureLoaded: ensurePermissionsLoaded, revoke } = usePermissions()

onMounted(() => {
  void ensurePermissionsLoaded()
})

// 切换身份后权限列表跟着换人
watch(
  () => activeSession.value?.id,
  () => {
    void ensurePermissionsLoaded()
  },
)

// 决定卡放行「始终允许」后，设置页列表也要立即反映
watch(
  () => store.snapshot?.window.decisions.length ?? 0,
  (next, previous) => {
    if (next < previous) void loadPermissions()
  },
)

/** 按「身份 × 站点」清除数据的输入（表单瞬态，留组件本地）。 */
const siteDataOrigin = ref('')
const confirmClearOrigin = ref<string | null>(null)
let confirmClearTimer: ReturnType<typeof setTimeout> | null = null

function resetClearConfirm(): void {
  confirmClearOrigin.value = null
  if (confirmClearTimer !== null) {
    clearTimeout(confirmClearTimer)
    confirmClearTimer = null
  }
}

async function clearSiteData(): Promise<void> {
  const origin = siteDataOrigin.value.trim()
  if (origin === '') return
  if (confirmClearOrigin.value !== origin) {
    confirmClearOrigin.value = origin
    if (confirmClearTimer !== null) clearTimeout(confirmClearTimer)
    confirmClearTimer = setTimeout(() => {
      confirmClearOrigin.value = null
      confirmClearTimer = null
    }, 3000)
    return
  }
  resetClearConfirm()
  const result = await store.invoke('app_clearSiteData', { origin })
  if (result !== null) {
    siteDataOrigin.value = ''
    store.pushNotice('info', `已清除 ${origin} 的站点数据`)
  }
}

onBeforeUnmount(() => {
  resetClearConfirm()
})
</script>
