<!-- 分栏：Agent 配对与授权（0025 一站式工作区：待确认横幅 + 本机 MCP 服务/端口 + 内嵌接入向导 + 凭据与权限管理）。 -->
<template>
  <!-- 1. 条件告警横幅：仅在有待确认事项时置顶浮现 -->
  <section v-if="inboxCount > 0" class="shell-settings-banner-warning">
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
      <div class="min-w-0">
        <div class="flex items-center gap-2">
          <span class="text-sm font-semibold text-text-primary">待确认事项</span>
          <span class="rounded-full bg-warning px-2 py-0.5 text-2xs font-semibold tabular-nums text-card">
            {{ inboxCount }}
          </span>
        </div>
      </div>
    </div>
    <button type="button" class="shell-btn !h-[30px] shrink-0" @click="openInbox">打开收件箱</button>
  </section>

  <!-- 2. 本机 MCP 服务与端口设置 -->
  <section class="shell-settings-card" data-testid="mcp-service-card">
    <div class="shell-settings-card-header">
      <div class="flex min-w-0 flex-wrap items-center gap-2">
        <h2 class="text-sm font-semibold text-text-primary">本机 MCP 服务</h2>
        <span
          :class="
            cn(
              'inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-2xs font-medium',
              mcpHttpEnabled
                ? mcpHttp.portFallback
                  ? 'bg-warning/15 text-warning-ink'
                  : 'bg-success/15 text-success'
                : 'bg-well text-text-muted',
            )
          "
        >
          <span
            :class="
              cn(
                'h-1.5 w-1.5 rounded-full',
                mcpHttpEnabled ? (mcpHttp.portFallback ? 'bg-warning' : 'bg-success') : 'bg-text-muted',
              )
            "
          />
          {{ mcpHttpEnabled ? (mcpHttp.portFallback ? '端口冲突（临时回退）' : 'Streamable HTTP') : '已关闭' }}
        </span>
      </div>
      <button v-if="inboxCount === 0" type="button" class="shell-btn-ghost shrink-0" @click="openInbox">
        打开收件箱
      </button>
    </div>

    <div class="space-y-3 p-4.5">
      <!-- 端口冲突回退告警条 -->
      <div
        v-if="mcpHttp.portFallback"
        class="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-xs text-text-primary"
        data-testid="mcp-port-fallback-warning"
      >
        配置端口 <code class="font-mono font-semibold">{{ mcpHttp.configuredPort }}</code> 已被占用，当前临时回退监听
        <code class="font-mono font-semibold">{{ mcpHttp.actualPort }}</code>
        。请在下方改用其他固定端口，避免重启后 Agent 配置失效。
      </div>

      <div class="shell-code-well">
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
        <button type="button" class="shell-btn !h-[30px] shrink-0" :disabled="!mcpHttpEnabled" @click="copyMcpUrl">
          复制地址
        </button>
      </div>

      <div class="flex flex-wrap items-center justify-between gap-2 border-t border-border-subtle pt-3">
        <div class="min-w-0">
          <div class="text-xs font-medium text-text-primary">监听端口</div>
          <p class="mt-0.5 text-2xs text-text-muted">
            {{
              mcpHttp.overriddenByEnv
                ? '当前由环境变量 GINKO_MCP_HTTP_PORT 覆写，无法在界面修改。'
                : '默认 47821；仅监听 127.0.0.1 本机回环，改端口即时热重绑并持久保存。'
            }}
          </p>
        </div>
        <div class="flex shrink-0 items-center gap-2">
          <input
            v-model="portDraft"
            type="number"
            min="1024"
            max="65535"
            class="shell-field !mb-0 !h-[30px] w-[96px] font-mono !text-xs"
            :disabled="mcpHttp.overriddenByEnv || savingPort"
            data-testid="mcp-http-port-input"
          />
          <button
            type="button"
            class="shell-btn !h-[30px] shrink-0"
            :disabled="mcpHttp.overriddenByEnv || savingPort || !portChanged"
            data-testid="mcp-http-port-save"
            @click="savePort"
          >
            {{ savingPort ? '切换中…' : '保存端口' }}
          </button>
        </div>
      </div>

      <!-- 轻量 ginko CLI 与 PATH 安装 -->
      <div
        v-if="cliStatus !== null"
        class="space-y-2 border-t border-border-subtle pt-3"
        data-testid="cli-path-section"
      >
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="min-w-0 flex-1">
            <div class="flex flex-wrap items-center gap-2">
              <span class="text-xs font-medium text-text-primary">命令行工具 <code class="font-mono">ginko</code></span>
              <span
                :class="
                  cn(
                    'rounded px-1.5 py-0.5 text-2xs font-medium',
                    cliStatus.installed
                      ? 'bg-success/15 text-success'
                      : cliStatus.conflict
                        ? 'bg-warning/15 text-warning-ink'
                        : 'bg-well text-text-muted',
                  )
                "
              >
                {{
                  cliStatus.installed
                    ? cliStatus.inPath
                      ? '已安装并就绪'
                      : '已安装（待加入 PATH）'
                    : cliStatus.conflict
                      ? '目标路径被占用'
                      : cliStatus.supported
                        ? '未安装'
                        : '由安装包管理'
                }}
              </span>
            </div>
            <p class="mt-0.5 text-2xs text-text-muted">
              用于终端唤醒应用（<code class="font-mono">ginko</code>）、查状态（<code class="font-mono"
                >ginko mcp status</code
              >）或作为旧客户端零 Node 依赖 stdio 桥（<code class="font-mono">ginko mcp</code>）。
            </p>
          </div>
          <div v-if="cliStatus.supported" class="flex shrink-0 items-center gap-2">
            <button
              v-if="!cliStatus.installed"
              type="button"
              class="shell-btn !h-[30px] shrink-0"
              :disabled="!cliStatus.cliReady || cliStatus.conflict || updatingCli"
              data-testid="cli-install-path"
              @click="onInstallCli"
            >
              {{ updatingCli ? '安装中…' : '安装到 ~/.local/bin' }}
            </button>
            <button
              v-else
              type="button"
              class="shell-btn !h-[30px] shrink-0"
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
          class="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-2xs text-text-secondary"
        >
          <code class="font-mono">{{ cliStatus.targetPath }}</code> 已被其他程序占用，为防误覆盖已跳过自动安装。
        </div>

        <div
          v-else-if="cliStatus.installed && !cliStatus.inPath && cliStatus.pathHint"
          class="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-well px-3 py-2 text-2xs text-text-secondary"
        >
          <div class="min-w-0 flex-1">
            <span>目录尚未在当前 <code class="font-mono">$PATH</code> 中，可将下面一行加入 shell 配置：</span>
            <code class="ml-1 font-mono text-text-primary select-all">{{ cliStatus.pathHint }}</code>
          </div>
          <button
            v-if="cliStatus.supported"
            type="button"
            class="shell-btn !h-[22px] shrink-0 !px-2 text-2xs"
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

  <!-- 4. 接入凭据与权限管理 -->
  <section class="shell-settings-card" data-testid="pairing-credentials-card">
    <div class="shell-settings-card-header">
      <div class="flex items-center gap-2">
        <h2 class="text-sm font-semibold text-text-primary">接入凭据与权限</h2>
        <span class="rounded-full bg-well px-2 py-0.5 text-2xs tabular-nums text-text-muted">
          {{ activeCount }}<template v-if="revokedCount > 0"> · {{ revokedCount }} 已吊销</template>
        </span>
      </div>
      <button
        v-if="pairings.length > 0 && !onboardingOpen"
        type="button"
        class="shell-btn-primary !h-[30px] shrink-0"
        data-testid="open-pairing-wizard"
        @click="openOnboarding"
      >
        + 接入新 Agent
      </button>
    </div>

    <div v-if="pairings.length > 0">
      <div
        v-for="pairing in sortedPairings"
        :key="pairing.clientId"
        :class="cn('border-t border-border-subtle first:border-t-0', pairing.revokedAt !== null && 'opacity-65')"
      >
        <!-- 凭据主行 -->
        <div class="flex items-center justify-between gap-3 px-4.5 py-3.5">
          <div class="flex min-w-0 flex-1 items-center gap-3">
            <span
              :class="
                cn(
                  'flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border text-2xs font-bold',
                  pairing.revokedAt === null
                    ? 'border-border-subtle bg-well text-accent'
                    : 'border-border-subtle bg-well text-text-muted',
                )
              "
            >
              {{ harnessShortBadge(pairing.harnessKind) }}
            </span>
            <div class="min-w-0 flex-1">
              <div class="flex flex-wrap items-center gap-2">
                <span class="truncate text-sm font-medium text-text-primary">{{ pairing.displayName }}</span>
                <span
                  v-if="pairing.revokedAt === null && isClientConnected(pairing.clientId)"
                  class="inline-flex items-center gap-1 rounded bg-success/15 px-1.5 py-0.5 text-2xs font-medium text-success"
                >
                  <span class="h-1.5 w-1.5 rounded-full bg-success" />
                  已连接
                </span>
                <span
                  v-else
                  :class="
                    cn(
                      'rounded px-1.5 py-0.5 text-2xs font-medium',
                      pairing.revokedAt === null ? 'bg-well text-text-secondary' : 'bg-danger/15 text-danger',
                    )
                  "
                >
                  {{ pairing.revokedAt === null ? '有效' : '已吊销' }}
                </span>
              </div>
              <p class="mt-0.5 truncate text-2xs text-text-muted">
                创建于 {{ formatTime(pairing.createdAt) }}
                <template v-if="pairing.lastSeenAt !== null">
                  · 最近活跃 {{ formatTime(pairing.lastSeenAt) }}
                </template>
              </p>
            </div>
          </div>

          <div class="flex shrink-0 items-center gap-2">
            <button
              v-if="pairing.revokedAt === null"
              type="button"
              class="shell-btn !h-[30px] !px-2.5 text-xs"
              data-testid="open-grant-editor"
              @click="toggleGrantEditor(pairing.clientId)"
            >
              {{ editingGrantClientId === pairing.clientId ? '收起权限' : '+ 添加权限' }}
            </button>
            <button
              v-if="pairing.revokedAt === null"
              type="button"
              class="shell-btn-danger !h-[30px] !px-3 text-xs"
              @click="revokePairing(pairing.clientId)"
            >
              吊销
            </button>
            <button
              v-else
              type="button"
              class="shell-btn-danger !h-[30px] !px-3 text-xs"
              data-testid="delete-pairing"
              @click="requestDeletePairing(pairing.clientId)"
            >
              {{ armedDeleteClientId === pairing.clientId ? '确认删除？' : '彻底删除' }}
            </button>
          </div>
        </div>

        <!-- 凭据已授权限列表（仅有效凭据显示） -->
        <div v-if="pairing.revokedAt === null" class="px-4.5 pb-3.5">
          <div v-if="grantsForClient(pairing.clientId).length > 0" class="space-y-1.5">
            <div
              v-for="grant in grantsForClient(pairing.clientId)"
              :key="grant.grantId"
              class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border-subtle bg-well/50 px-3 py-2"
              data-testid="client-grant-item"
            >
              <div class="flex min-w-0 flex-wrap items-center gap-2">
                <span
                  :class="
                    cn(
                      'rounded px-1.5 py-0.5 text-2xs font-medium',
                      scopeMeta(grant).danger ? 'bg-danger/15 text-danger' : 'bg-accent/15 text-accent',
                    )
                  "
                >
                  {{ scopeMeta(grant).kindLabel }}
                </span>
                <span class="truncate text-xs font-medium text-text-primary">{{ scopeMeta(grant).detail }}</span>
                <span class="rounded bg-card px-1.5 py-0.5 text-2xs text-text-secondary">
                  {{ describeGrantDepth(grant) }}
                </span>
                <span class="text-2xs text-text-muted">{{ describeGrantExpiry(grant.expiresAt) }}</span>
              </div>
              <button
                type="button"
                class="shrink-0 text-2xs text-danger hover:underline"
                data-testid="revoke-client-grant"
                @click="revokeGrant(grant.grantId)"
              >
                撤销
              </button>
            </div>
          </div>
          <div v-else class="rounded-lg bg-well/40 px-3 py-2 text-2xs text-text-muted">
            当前为 0 预授（仅可列出身份）；点击右上角「+ 添加权限」按身份/站点授权，或由 Agent
            按需申请借出单个标签并在收件箱批准。
          </div>
        </div>

        <!-- 内联添加权限面板 -->
        <GrantEditorPanel
          v-if="pairing.revokedAt === null && editingGrantClientId === pairing.clientId"
          :client-id="pairing.clientId"
          :client-name="pairing.displayName"
          :sessions="sessions"
          :default-session-id="activeSessionId"
          @close="editingGrantClientId = null"
        />
      </div>
    </div>

    <div v-else-if="!onboardingOpen" class="flex flex-col items-center justify-center px-6 py-9 text-center">
      <div
        class="mb-3 flex h-10 w-10 items-center justify-center rounded-full border border-border-subtle bg-well text-text-muted"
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
      <div class="text-sm font-medium text-text-primary">尚未接入任何 Agent</div>
      <p class="mt-1 max-w-[400px] text-xs text-text-muted">
        生成本机令牌并复制一段指令发给你的 AI（Claude Code、Codex、Cursor、Antigravity 等），即可让它自动接入 Ginko。
      </p>
      <button
        type="button"
        class="shell-btn-primary mt-4 !h-[30px]"
        data-testid="open-pairing-wizard"
        @click="openOnboarding"
      >
        + 接入新 Agent
      </button>
    </div>
  </section>

  <!-- 5. AI 已掌握的技能与双轨本机 Router Skill 同步 -->
  <SkillsOverviewCard />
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
  updateMcpHttpPort,
  copyMcpUrl,
  copyCliPathHint,
} = usePairing()
const { loadGrants, grantsForClient, revokeGrant } = useGrants()
const { inboxCount, openInbox } = useInbox()

const onboardingOpen = ref(false)
const editingGrantClientId = ref<string | null>(null)
const portDraft = ref(String(mcpHttp.value.configuredPort))
const savingPort = ref(false)
const updatingCli = ref(false)
const armedDeleteClientId = ref<string | null>(null)
let deleteArmTimer: ReturnType<typeof setTimeout> | null = null

const sessions = computed(() => store.snapshot?.sessions ?? [])
const activeSessionId = computed(() => store.activeSession?.id ?? sessions.value[0]?.id ?? '')
const sessionNameById = computed(() => new Map(sessions.value.map((item) => [item.id, item.name])))

watch(
  () => mcpHttp.value.configuredPort,
  (nextPort) => {
    portDraft.value = String(nextPort)
  },
)

// 收到活跃连接更新时顺带刷新凭据列表，确保 lastSeenAt 与实时握手状态同步。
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

const activeCount = computed(() => pairings.value.filter((item) => item.revokedAt === null).length)
const revokedCount = computed(() => pairings.value.filter((item) => item.revokedAt !== null).length)

const sortedPairings = computed(() =>
  pairings.value.toSorted((left, right) => {
    const leftRevoked = left.revokedAt !== null ? 1 : 0
    const rightRevoked = right.revokedAt !== null ? 1 : 0
    if (leftRevoked !== rightRevoked) return leftRevoked - rightRevoked
    return right.createdAt - left.createdAt
  }),
)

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
  clearCreatedPairing()
})
</script>
