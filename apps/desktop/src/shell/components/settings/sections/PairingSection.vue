<!--
  分栏：Agent 配对与授权（轻量二级切换「凭据与权限 / 可用技能」+ 紧凑 MCP 服务条 + 独立凭据卡 + 定轨单行权限 + 已吊销折叠清理）。
-->
<template>
  <!-- 顶部轻量二级切换栏 -->
  <div class="flex flex-wrap items-center justify-between gap-3">
    <div class="shell-segmented" role="tablist" aria-label="Agent 配对与授权子视图">
      <button
        type="button"
        role="tab"
        data-testid="pairing-subtab-credentials"
        :aria-selected="activeSubTab === 'credentials'"
        :class="cn('shell-segmented-item', activeSubTab === 'credentials' && 'active')"
        @click="activeSubTab = 'credentials'"
      >
        凭据与权限
        <span v-if="activePairings.length > 0" class="ml-1 font-mono text-2xs opacity-75">
          {{ activePairings.length }}
        </span>
      </button>
      <button
        type="button"
        role="tab"
        data-testid="pairing-subtab-skills"
        :aria-selected="activeSubTab === 'skills'"
        :class="cn('shell-segmented-item', activeSubTab === 'skills' && 'active')"
        @click="activeSubTab = 'skills'"
      >
        可用技能
        <span class="ml-1 font-mono text-2xs opacity-75">{{ skillsCount }}</span>
      </button>
    </div>

    <button
      v-if="activeSubTab === 'credentials' && activePairings.length > 0 && !onboardingOpen"
      type="button"
      class="shell-btn-primary shell-btn-sm shrink-0"
      data-testid="open-pairing-wizard"
      @click="openOnboarding"
    >
      + 接入新 Agent
    </button>
  </div>

  <!-- ══ 子视图 1：凭据与权限 ══════════════════════════════════════════════ -->
  <template v-if="activeSubTab === 'credentials'">
    <!-- 1. 条件告警横幅：仅在有待确认事项时置顶浮现 -->
    <section v-if="inboxCount > 0" class="shell-settings-banner shell-settings-banner-warning">
      <div class="flex min-w-0 items-center gap-2.5">
        <span
          class="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-warning/20 text-warning-ink"
          aria-hidden="true"
        >
          <svg
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2.2"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <path d="M12 9v4" />
            <path d="M12 17h.01" />
            <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
          </svg>
        </span>
        <div class="flex min-w-0 items-center gap-2">
          <span class="text-sm font-semibold text-text-primary">待确认事项</span>
          <span class="shell-badge shell-badge-solid-warning">{{ inboxCount }}</span>
        </div>
      </div>
      <button type="button" class="shell-btn shell-btn-sm shrink-0" @click="openInbox">打开收件箱</button>
    </section>

    <!-- 2. 紧凑本机 MCP 服务状态条（低频端口与 CLI 配置折叠收口） -->
    <section class="shell-settings-card" data-testid="mcp-service-card">
      <div class="flex items-center gap-3 px-4 py-3">
        <span
          :class="
            cn(
              'shell-badge shrink-0',
              mcpHttpEnabled
                ? mcpHttp.portFallback
                  ? 'shell-badge-warning'
                  : 'shell-badge-success'
                : 'shell-badge-muted',
            )
          "
        >
          <span class="shell-badge-dot" />
          {{ mcpHttpEnabled ? (mcpHttp.portFallback ? '端口冲突' : '本机 MCP') : '已关闭' }}
        </span>

        <div class="shell-code-well min-w-0 flex-1 !py-1.5">
          <code
            :class="
              cn(
                'min-w-0 flex-1 truncate font-mono text-xs select-all',
                mcpHttpEnabled ? 'text-text-primary' : 'text-text-muted',
              )
            "
          >
            {{ mcpHttpEnabled ? mcpHttpUrl : '已禁用（GINKO_MCP_HTTP_PORT=off）' }}
          </code>
          <button type="button" class="shell-btn shell-btn-xs shrink-0" :disabled="!mcpHttpEnabled" @click="copyMcpUrl">
            复制地址
          </button>
        </div>

        <button
          type="button"
          class="shell-btn-ghost shell-btn-sm shrink-0"
          data-testid="toggle-mcp-service-config"
          :aria-expanded="servicePanelExpanded"
          @click="serviceConfigOpen = !serviceConfigOpen"
        >
          <span>端口与 CLI</span>
          <span
            v-if="cliStatus !== null"
            :class="
              cn(
                'ml-1 inline-block h-1.5 w-1.5 rounded-full',
                cliStatus.installed && cliStatus.inPath
                  ? 'bg-success'
                  : cliStatus.conflict
                    ? 'bg-warning'
                    : 'bg-text-muted/50',
              )
            "
            aria-hidden="true"
          />
          <span class="ml-0.5 text-2xs text-text-muted">{{ servicePanelExpanded ? '▴' : '▾' }}</span>
        </button>
      </div>

      <!-- 端口冲突回退告警条 -->
      <div
        v-if="mcpHttp.portFallback"
        class="shell-settings-notice shell-settings-notice-warning"
        data-testid="mcp-port-fallback-warning"
      >
        端口 <code class="font-mono font-semibold">{{ mcpHttp.configuredPort }}</code> 被占用，当前临时使用
        <code class="font-mono font-semibold">{{ mcpHttp.actualPort }}</code>，请改用其他端口。
      </div>

      <!-- 可展开的低频配置：监听端口 + ginko CLI -->
      <div v-if="servicePanelExpanded" class="border-t border-border-subtle/75 bg-well/30">
        <div class="shell-settings-row">
          <div class="min-w-0">
            <div class="shell-settings-label">监听端口</div>
            <p class="shell-settings-hint">
              {{ mcpHttp.overriddenByEnv ? '由环境变量 GINKO_MCP_HTTP_PORT 指定' : '默认 47821，仅本机可用' }}
            </p>
          </div>
          <div class="flex shrink-0 items-center gap-2">
            <input
              v-model="portDraft"
              type="number"
              min="1024"
              max="65535"
              class="shell-field shell-field-sm w-[96px] font-mono"
              :disabled="mcpHttp.overriddenByEnv || savingPort"
              data-testid="mcp-http-port-input"
            />
            <button
              type="button"
              class="shell-btn shell-btn-sm shrink-0"
              :disabled="mcpHttp.overriddenByEnv || savingPort || !portChanged"
              data-testid="mcp-http-port-save"
              @click="savePort"
            >
              {{ savingPort ? '切换中…' : '保存端口' }}
            </button>
          </div>
        </div>

        <div
          v-if="cliStatus !== null"
          class="shell-settings-row shell-settings-row-stack"
          data-testid="cli-path-section"
        >
          <div class="flex flex-wrap items-center justify-between gap-3">
            <div class="min-w-0 flex-1">
              <div class="flex flex-wrap items-center gap-2">
                <span class="shell-settings-label">命令行工具 <code class="font-mono">ginko</code></span>
                <span
                  :class="
                    cn(
                      'shell-badge',
                      cliStatus.installed
                        ? 'shell-badge-success'
                        : cliStatus.conflict
                          ? 'shell-badge-warning'
                          : 'shell-badge-muted',
                    )
                  "
                >
                  {{
                    cliStatus.installed
                      ? cliStatus.inPath
                        ? '已就绪'
                        : '待加入 PATH'
                      : cliStatus.conflict
                        ? '路径被占用'
                        : cliStatus.supported
                          ? '未安装'
                          : '由安装包管理'
                  }}
                </span>
              </div>
              <p class="shell-settings-hint">在终端启动应用或运行 <code class="font-mono">ginko mcp</code></p>
            </div>
            <div v-if="cliStatus.supported" class="flex shrink-0 items-center gap-2">
              <button
                v-if="!cliStatus.installed"
                type="button"
                class="shell-btn shell-btn-sm shrink-0"
                :disabled="!cliStatus.cliReady || cliStatus.conflict || updatingCli"
                data-testid="cli-install-path"
                @click="onInstallCli"
              >
                {{ updatingCli ? '安装中…' : '安装到 ~/.local/bin' }}
              </button>
              <button
                v-else
                type="button"
                class="shell-btn shell-btn-sm shrink-0"
                :disabled="updatingCli"
                data-testid="cli-uninstall-path"
                @click="onUninstallCli"
              >
                {{ updatingCli ? '处理中…' : '卸载命令' }}
              </button>
            </div>
          </div>

          <div
            v-if="cliStatus.conflict"
            class="shell-settings-banner shell-settings-banner-warning justify-start text-2xs"
          >
            <span><code class="font-mono">{{ cliStatus.targetPath }}</code> 已被占用，已跳过安装</span>
          </div>

          <div v-else-if="cliStatus.installed && !cliStatus.inPath && cliStatus.pathHint" class="shell-code-well">
            <div class="min-w-0 flex-1 truncate text-2xs text-text-secondary">
              <span>请将目录加入 <code class="font-mono">$PATH</code>：</span>
              <code class="ml-1 font-mono text-text-primary select-all">{{ cliStatus.pathHint }}</code>
            </div>
            <button
              v-if="cliStatus.supported"
              type="button"
              class="shell-btn shell-btn-xs shrink-0"
              @click="copyCliPathHint"
            >
              复制
            </button>
          </div>
        </div>
      </div>
    </section>

    <!-- 3. 内嵌一站式接入向导卡 -->
    <PairingOnboardingCard
      v-if="onboardingOpen"
      :sessions="sessions"
      :default-session-id="activeSessionId"
      @close="closeOnboarding"
    />

    <!-- 4. 有效凭据与权限（一凭据一独立卡片，彻底消除归属模糊与斑马纹） -->
    <section class="shell-settings-group" data-testid="pairing-credentials-card">
      <div v-if="activePairings.length > 0" class="flex flex-col gap-3">
        <article
          v-for="pairing in activePairings"
          :key="pairing.clientId"
          class="shell-settings-card"
          data-testid="pairing-credential-item"
        >
          <!-- 凭据主行 -->
          <div class="shell-settings-row">
            <div class="flex min-w-0 flex-1 items-center gap-3">
              <span class="shell-item-badge border border-border-subtle bg-well text-2xs text-accent">
                {{ harnessShortBadge(pairing.harnessKind) }}
              </span>
              <div class="min-w-0 flex-1">
                <div class="flex items-center gap-2">
                  <span class="shell-settings-label truncate">{{ pairing.displayName }}</span>
                  <span v-if="isClientConnected(pairing.clientId)" class="shell-badge shell-badge-success shrink-0">
                    <span class="shell-badge-dot" />
                    已连接
                  </span>
                  <span v-else class="shell-badge shell-badge-neutral shrink-0">有效</span>
                </div>
                <p class="shell-settings-hint truncate">
                  创建于 {{ formatTime(pairing.createdAt) }}
                  <template v-if="pairing.lastSeenAt !== null">
                    · 最近活跃 {{ formatTime(pairing.lastSeenAt) }}
                  </template>
                </p>
              </div>
            </div>

            <div class="flex shrink-0 items-center gap-2">
              <button
                type="button"
                class="shell-btn shell-btn-sm shrink-0"
                data-testid="open-grant-editor"
                @click="toggleGrantEditor(pairing.clientId)"
              >
                {{ editingGrantClientId === pairing.clientId ? '收起权限' : '+ 添加权限' }}
              </button>
              <button
                type="button"
                class="shell-btn-danger shell-btn-sm shrink-0"
                @click="revokePairing(pairing.clientId)"
              >
                吊销
              </button>
            </div>
          </div>

          <!-- 凭据已授权限列表：定轨单行，不换行错位；超过 3 条默认折叠 -->
          <div class="border-t border-border-subtle/70 bg-well/30 px-4 py-2">
            <template v-if="grantsForClient(pairing.clientId).length > 0">
              <div class="divide-y divide-border-subtle/60">
                <div
                  v-for="grant in visibleGrantsForClient(pairing.clientId)"
                  :key="grant.grantId"
                  class="flex items-center gap-2.5 py-1.5 first:pt-0 last:pb-0"
                  data-testid="client-grant-item"
                >
                  <span
                    :class="
                      cn('shell-badge shrink-0', scopeMeta(grant).danger ? 'shell-badge-danger' : 'shell-badge-accent')
                    "
                  >
                    {{ scopeMeta(grant).kindLabel }}
                  </span>
                  <span
                    class="min-w-0 flex-1 truncate text-xs font-medium text-text-primary"
                    :title="scopeMeta(grant).fullDetail"
                  >
                    {{ scopeMeta(grant).detail }}
                  </span>
                  <span class="shell-badge shell-badge-neutral shrink-0">
                    {{ describeGrantDepth(grant) }}
                  </span>
                  <span class="shrink-0 text-2xs tabular-nums text-text-muted">
                    {{ describeGrantExpiry(grant.expiresAt) }}
                  </span>
                  <button
                    type="button"
                    class="shrink-0 text-2xs font-medium text-danger hover:underline"
                    data-testid="revoke-client-grant"
                    @click="revokeGrant(grant.grantId)"
                  >
                    撤销
                  </button>
                </div>
              </div>

              <button
                v-if="grantsForClient(pairing.clientId).length > GRANT_PREVIEW_LIMIT"
                type="button"
                class="mt-1.5 text-2xs font-medium text-accent hover:underline"
                data-testid="toggle-client-grants-expand"
                @click="toggleGrantsExpand(pairing.clientId)"
              >
                {{
                  isGrantsExpanded(pairing.clientId)
                    ? '收起权限列表'
                    : `展开其余 ${grantsForClient(pairing.clientId).length - GRANT_PREVIEW_LIMIT} 条权限`
                }}
              </button>
            </template>
            <div v-else class="text-2xs text-text-muted">暂无预设权限（仅按次确认）</div>
          </div>

          <!-- 内联添加权限面板 -->
          <GrantEditorPanel
            v-if="editingGrantClientId === pairing.clientId"
            :client-id="pairing.clientId"
            :client-name="pairing.displayName"
            :sessions="sessions"
            :default-session-id="activeSessionId"
            @close="editingGrantClientId = null"
          />
        </article>
      </div>

      <!-- 有效凭据空态：即便下方有已吊销记录也保持清晰引导 -->
      <div v-else-if="!onboardingOpen" class="shell-settings-card">
        <div class="shell-settings-empty">
          <div
            class="mb-1 flex h-10 w-10 items-center justify-center rounded-full border border-border-subtle bg-well text-text-muted"
            aria-hidden="true"
          >
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="1.9"
              stroke-linecap="round"
              stroke-linejoin="round"
            >
              <circle cx="7.5" cy="15.5" r="5.5" />
              <path d="m21 2-9.6 9.6" />
              <path d="m15.5 7.5 3 3L22 7l-3-3" />
            </svg>
          </div>
          <div class="text-sm font-medium text-text-primary">尚未接入有效 Agent</div>
          <p class="max-w-[380px] text-xs text-text-muted">
            生成令牌后即可在 Claude Code、Codex、Cursor 等客户端接入。
          </p>
          <button
            type="button"
            class="shell-btn-primary shell-btn-sm mt-2"
            data-testid="open-pairing-wizard"
            @click="openOnboarding"
          >
            + 接入新 Agent
          </button>
        </div>
      </div>
    </section>

    <!-- 5. 已吊销凭据独立折叠区（默认收起 + 一键批量清空） -->
    <section v-if="revokedPairings.length > 0" class="shell-settings-card" data-testid="revoked-pairings-section">
      <div class="flex items-center justify-between gap-3 px-4 py-2.5">
        <button
          type="button"
          class="flex min-w-0 flex-1 items-center gap-2 text-left text-xs font-medium text-text-secondary hover:text-text-primary"
          data-testid="toggle-revoked-pairings"
          :aria-expanded="revokedOpen"
          @click="revokedOpen = !revokedOpen"
        >
          <span class="text-2xs text-text-muted">{{ revokedOpen ? '▾' : '▸' }}</span>
          <span>已吊销凭据</span>
          <span class="shell-badge shell-badge-muted">{{ revokedPairings.length }}</span>
        </button>

        <button
          type="button"
          class="shell-btn-danger shell-btn-xs shrink-0"
          data-testid="clear-revoked-pairings"
          :disabled="clearingRevoked"
          @click="requestClearRevoked"
        >
          {{ clearingRevoked ? '清空中…' : armedClearRevoked ? '确认清空全部？' : '清空已吊销' }}
        </button>
      </div>

      <div v-if="revokedOpen" class="border-t border-border-subtle/75">
        <div
          v-for="pairing in revokedPairings"
          :key="pairing.clientId"
          class="shell-settings-row opacity-70"
          data-testid="revoked-pairing-item"
        >
          <div class="flex min-w-0 flex-1 items-center gap-3">
            <span class="shell-item-badge border border-border-subtle bg-well text-2xs text-text-muted">
              {{ harnessShortBadge(pairing.harnessKind) }}
            </span>
            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-2">
                <span class="shell-settings-label truncate">{{ pairing.displayName }}</span>
                <span class="shell-badge shell-badge-danger shrink-0">已吊销</span>
              </div>
              <p class="shell-settings-hint truncate">
                创建于 {{ formatTime(pairing.createdAt) }}
                <template v-if="pairing.revokedAt !== null"> · 吊销于 {{ formatTime(pairing.revokedAt) }} </template>
              </p>
            </div>
          </div>

          <button
            type="button"
            class="shell-btn-danger shell-btn-sm shrink-0"
            data-testid="delete-pairing"
            @click="requestDeletePairing(pairing.clientId)"
          >
            {{ armedDeleteClientId === pairing.clientId ? '确认删除？' : '彻底删除' }}
          </button>
        </div>
      </div>
    </section>
  </template>

  <!-- ══ 子视图 2：可用技能与本机引导技能同步 ══════════════════════════════ -->
  <SkillsOverviewCard v-else />
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { AdminGrantView } from '@ginko/desktop-contracts'
import { cn } from '../../../cn'
import { formatTime } from '../../../format'
import { describeGrantDepth, describeGrantExpiry, describeGrantScope, useGrants } from '../../../composables/useGrants'
import { useInbox } from '../../../composables/useInbox'
import { usePairing } from '../../../composables/usePairing'
import { useShellStore } from '../../../store'
import GrantEditorPanel from './GrantEditorPanel.vue'
import PairingOnboardingCard from './PairingOnboardingCard.vue'
import SkillsOverviewCard from './SkillsOverviewCard.vue'

const GRANT_PREVIEW_LIMIT = 3

const store = useShellStore()
const {
  pairings,
  cliStatus,
  mcpHttp,
  mcpHttpEnabled,
  mcpHttpUrl,
  activeMcpClientIds,
  isClientConnected,
  loadPairings,
  loadCliStatus,
  installCliToPath,
  uninstallCliFromPath,
  clearCreatedPairing,
  revokePairing,
  deletePairing,
  deleteRevokedPairings,
  updateMcpHttpPort,
  copyMcpUrl,
  copyCliPathHint,
} = usePairing()
const { loadGrants, grantsForClient, revokeGrant } = useGrants()
const { inboxCount, openInbox } = useInbox()

const activeSubTab = ref<'credentials' | 'skills'>('credentials')
const serviceConfigOpen = ref(false)
const onboardingOpen = ref(false)
const editingGrantClientId = ref<string | null>(null)
const expandedGrantClients = ref<Set<string>>(new Set())
const revokedOpen = ref(false)
const portDraft = ref(String(mcpHttp.value.configuredPort))
const savingPort = ref(false)
const updatingCli = ref(false)
const clearingRevoked = ref(false)
const armedDeleteClientId = ref<string | null>(null)
const armedClearRevoked = ref(false)
let deleteArmTimer: ReturnType<typeof setTimeout> | null = null
let clearRevokedArmTimer: ReturnType<typeof setTimeout> | null = null

const sessions = computed(() => store.sessions)
const activeSessionId = computed(() => store.activeSession?.id ?? sessions.value[0]?.id ?? '')
const sessionNameById = computed(() => new Map(sessions.value.map((item) => [item.id, item.name])))
const skillsCount = computed(() => store.snapshot?.app.skills?.length ?? 0)
const servicePanelExpanded = computed(
  () => serviceConfigOpen.value || mcpHttp.value.portFallback || cliStatus.value?.conflict === true,
)

const activePairings = computed(() =>
  pairings.value.filter((item) => item.revokedAt === null).toSorted((a, b) => b.createdAt - a.createdAt),
)
const revokedPairings = computed(() =>
  pairings.value
    .filter((item) => item.revokedAt !== null)
    .toSorted((a, b) => (b.revokedAt ?? b.createdAt) - (a.revokedAt ?? a.createdAt)),
)

watch(
  () => mcpHttp.value.configuredPort,
  (nextPort) => {
    portDraft.value = String(nextPort)
  },
)

watch(
  () => activeMcpClientIds.value.join(','),
  () => {
    void loadPairings()
  },
)

function parseValidPort(raw: string | number): number | null {
  const text = String(raw).trim()
  if (!/^\d+$/.test(text)) return null
  const parsed = Number.parseInt(text, 10)
  return Number.isInteger(parsed) && parsed >= 1024 && parsed <= 65_535 ? parsed : null
}

const portChanged = computed(() => {
  const parsed = parseValidPort(portDraft.value)
  if (parsed === null) return false
  return parsed !== mcpHttp.value.configuredPort || mcpHttp.value.portFallback
})

async function savePort(): Promise<void> {
  const parsed = parseValidPort(portDraft.value)
  if (parsed === null) {
    store.pushNotice('error', '端口必须是 1024–65535 之间的整数')
    return
  }
  savingPort.value = true
  try {
    await updateMcpHttpPort(parsed)
  } finally {
    savingPort.value = false
  }
}

async function onInstallCli(): Promise<void> {
  if (updatingCli.value) return
  updatingCli.value = true
  try {
    await installCliToPath()
  } finally {
    updatingCli.value = false
  }
}

async function onUninstallCli(): Promise<void> {
  if (updatingCli.value) return
  updatingCli.value = true
  try {
    await uninstallCliFromPath()
  } finally {
    updatingCli.value = false
  }
}

function openOnboarding(): void {
  clearCreatedPairing()
  onboardingOpen.value = true
}

function closeOnboarding(): void {
  clearCreatedPairing()
  onboardingOpen.value = false
  void loadPairings()
  void loadGrants()
}

function toggleGrantEditor(clientId: string): void {
  editingGrantClientId.value = editingGrantClientId.value === clientId ? null : clientId
}

function isGrantsExpanded(clientId: string): boolean {
  return expandedGrantClients.value.has(clientId)
}

function toggleGrantsExpand(clientId: string): void {
  const next = new Set(expandedGrantClients.value)
  if (next.has(clientId)) next.delete(clientId)
  else next.add(clientId)
  expandedGrantClients.value = next
}

function visibleGrantsForClient(clientId: string): AdminGrantView[] {
  const all = grantsForClient(clientId)
  if (all.length <= GRANT_PREVIEW_LIMIT || isGrantsExpanded(clientId)) return all
  return all.slice(0, GRANT_PREVIEW_LIMIT)
}

function scopeMeta(grant: AdminGrantView) {
  return describeGrantScope(grant, sessionNameById.value)
}

function clearDeleteArm(): void {
  if (deleteArmTimer !== null) {
    clearTimeout(deleteArmTimer)
    deleteArmTimer = null
  }
  armedDeleteClientId.value = null
}

function clearRevokedArm(): void {
  if (clearRevokedArmTimer !== null) {
    clearTimeout(clearRevokedArmTimer)
    clearRevokedArmTimer = null
  }
  armedClearRevoked.value = false
}

function requestDeletePairing(clientId: string): void {
  if (armedDeleteClientId.value === clientId) {
    clearDeleteArm()
    void deletePairing(clientId)
    return
  }
  clearDeleteArm()
  armedDeleteClientId.value = clientId
  deleteArmTimer = setTimeout(() => {
    armedDeleteClientId.value = null
    deleteArmTimer = null
  }, 3_000)
}

async function requestClearRevoked(): Promise<void> {
  if (clearingRevoked.value) return
  if (!armedClearRevoked.value) {
    clearRevokedArm()
    armedClearRevoked.value = true
    clearRevokedArmTimer = setTimeout(() => {
      armedClearRevoked.value = false
      clearRevokedArmTimer = null
    }, 3_000)
    return
  }
  clearRevokedArm()
  clearingRevoked.value = true
  try {
    await deleteRevokedPairings(revokedPairings.value.map((item) => item.clientId))
  } finally {
    clearingRevoked.value = false
  }
}

function harnessShortBadge(kind: string): string {
  if (kind === 'claude-code') return 'CC'
  if (kind === 'codex') return 'CX'
  if (kind === 'cursor') return 'CU'
  return 'MCP'
}

onMounted(() => {
  void loadPairings()
  void loadGrants()
  void loadCliStatus()
})

onBeforeUnmount(() => {
  clearDeleteArm()
  clearRevokedArm()
  clearCreatedPairing()
})
</script>
