<!-- 内嵌一站式 MCP 接入向导卡（0025：生成凭据 → 一键复制给 AI → 实时握手自检 → 可选快速授权 → 折叠手动/stdio）。 -->
<template>
  <section class="shell-settings-card border-accent/40" data-testid="pairing-onboarding-card">
    <div class="shell-settings-card-header">
      <div class="flex items-center gap-2">
        <h2 class="text-sm font-semibold text-text-primary">接入新 Agent</h2>
        <span class="rounded-full bg-accent/15 px-2 py-0.5 text-2xs font-medium text-accent">
          复制指令发给你的 AI
        </span>
      </div>
      <button type="button" class="shell-btn-ghost !h-[26px] !px-2 text-xs" @click="finishAndClose">
        {{ createdPairing !== null ? '完成并隐藏令牌' : '取消' }}
      </button>
    </div>

    <div class="space-y-4 p-4.5">
      <!-- 未生成态：第 1 步 生成凭据 -->
      <template v-if="createdPairing === null">
        <p class="text-xs text-text-secondary">
          生成本机专属令牌后，直接把生成的指令复制发给 Claude Code、Codex、Cursor、Antigravity 或任意支持 MCP 的
          AI，让它自行完成配置与连通自检。
        </p>
        <div class="flex flex-wrap items-end gap-2">
          <div class="min-w-[220px] flex-1">
            <label class="mb-1 block text-2xs font-medium text-text-secondary">凭据名称（可选）</label>
            <input
              v-model="pairingForm.displayName"
              class="shell-field !mb-0 !h-[32px] !text-xs"
              data-testid="pairing-display-name"
              maxlength="64"
              placeholder="如：主力 Agent / Claude Code / Codex"
            />
          </div>
          <button
            type="button"
            class="shell-btn-primary !h-[32px] shrink-0"
            data-testid="create-pairing"
            @click="onGenerate"
          >
            生成接入指令
          </button>
        </div>
        <p class="text-2xs text-text-muted">
          通常一个凭据即可供多个客户端并发共用；如需按 Agent 独立分权或单独吊销，再建新凭据即可。
        </p>
      </template>

      <!-- 已生成态：第 2~4 步 复制给 AI + 实时自检 + 可选快速授权 + 折叠兜底 -->
      <template v-else>
        <!-- 第 2 步：独立复制一次性令牌 + 一键复制无令牌验证指令 -->
        <div>
          <div class="mb-2 flex flex-wrap items-center justify-between gap-2">
            <div>
              <div class="text-xs font-semibold text-text-primary">
                第 1 步：复制一次性令牌并在本机接入，再发验证指令给 AI
              </div>
              <p class="mt-0.5 text-2xs text-text-muted">
                为防凭据泄漏，下方指令不含明文令牌：先复制一次性令牌执行 <code>ginko mcp setup</code>，再把验证指令发给
                AI（令牌仅显示一次，仅作用于本机 127.0.0.1，可随时吊销）。
              </p>
            </div>
            <div class="flex shrink-0 items-center gap-2">
              <button
                type="button"
                class="shell-btn !h-[30px] shrink-0"
                data-testid="copy-onboarding-token"
                @click="copyPairingToken"
              >
                复制一次性令牌
              </button>
              <button
                type="button"
                class="shell-btn-primary !h-[30px] shrink-0"
                :disabled="!mcpHttpEnabled"
                data-testid="copy-ai-setup-prompt"
                @click="copyAiSetupPrompt"
              >
                一键复制验证指令
              </button>
            </div>
          </div>
          <pre
            v-if="mcpHttpEnabled"
            class="max-h-[168px] overflow-auto whitespace-pre-wrap rounded-lg border border-border-subtle bg-well p-3 font-mono text-2xs leading-5 text-text-secondary select-all"
            data-testid="ai-setup-prompt"
            >{{ aiSetupPrompt }}</pre>
          <div v-else class="rounded-lg bg-warning/10 p-3 text-xs text-text-secondary">
            本机 Streamable HTTP 已通过环境变量禁用（GINKO_MCP_HTTP_PORT=off），请展开下方「手动与旧版客户端」使用 stdio
            兼容桥。
          </div>
        </div>

        <!-- 第 3 步：实时握手自检 -->
        <div
          :class="
            cn(
              'flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2.5',
              isCreatedClientConnected ? 'border-success/40 bg-success/10' : 'border-border-subtle bg-well/65',
            )
          "
          data-testid="onboarding-connection-status"
        >
          <div class="flex min-w-0 items-center gap-2">
            <span
              :class="
                cn(
                  'h-2 w-2 shrink-0 rounded-full',
                  isCreatedClientConnected ? 'bg-success' : 'animate-pulse bg-warning',
                )
              "
            />
            <div class="min-w-0">
              <div class="text-xs font-medium text-text-primary">
                {{
                  isCreatedClientConnected
                    ? `已接通！「${createdPairing.displayName}」已成功连上本机 Ginko MCP`
                    : '等待 AI 连接… 把上方指令发给你的 AI，接通后这里会自动变绿'
                }}
              </div>
              <div class="text-2xs text-text-muted">
                {{
                  isCreatedClientConnected
                    ? '提示词里的自检已完成，现在可以在下方按需配置权限，或直接关掉此卡片。'
                    : '若你的 AI 修改配置后提示需要重启客户端，重启后再让它执行一次「列出我的 Ginko 身份」即可。'
                }}
              </div>
            </div>
          </div>
        </div>

        <!-- 第 4 步：起步权限（未连接默认折叠；绿灯接通后自动展开三选一，默认推荐只看不动 + plugin:*:read） -->
        <div class="rounded-lg border border-border-subtle">
          <button
            type="button"
            class="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs font-medium text-text-primary hover:bg-well/50"
            data-testid="toggle-quick-grant"
            @click="quickGrantOpen = !quickGrantOpen"
          >
            <div class="flex items-center gap-2">
              <span>起步权限（三选一）</span>
              <span class="rounded bg-well px-1.5 py-0.5 text-2xs font-normal text-text-muted">
                {{
                  quickGrantDone
                    ? '已配置起步权限'
                    : strictModeChosen
                      ? '已选择严格模式（0 预授）'
                      : '当前默认 0 预授（连接绿灯后自动展开）'
                }}
              </span>
            </div>
            <span class="text-2xs text-text-muted">{{ quickGrantOpen ? '收起' : '展开' }}</span>
          </button>

          <div v-if="quickGrantOpen" class="space-y-3 border-t border-border-subtle bg-well/35 p-3">
            <div class="grid gap-2 sm:grid-cols-3" data-testid="starter-grant-choices">
              <button
                type="button"
                :class="
                  cn(
                    'rounded-lg border p-2.5 text-left transition',
                    quickPreset === 'readonly'
                      ? 'border-accent bg-accent/10'
                      : 'border-border-subtle bg-surface hover:bg-well/60',
                  )
                "
                data-testid="starter-choice-readonly"
                @click="quickPreset = 'readonly'"
              >
                <div class="flex items-center justify-between gap-1">
                  <span class="text-xs font-semibold text-text-primary">只看不动</span>
                  <span class="rounded bg-accent/15 px-1.5 py-0.5 text-2xs font-medium text-accent">推荐</span>
                </div>
                <p class="mt-1 text-2xs leading-4 text-text-muted">
                  授予所选 1 身份只读浏览 + 已启用插件数据只读，零阻塞体验查询与阅读。
                </p>
              </button>

              <button
                type="button"
                :class="
                  cn(
                    'rounded-lg border p-2.5 text-left transition',
                    quickPreset === 'operate'
                      ? 'border-accent bg-accent/10'
                      : 'border-border-subtle bg-surface hover:bg-well/60',
                  )
                "
                data-testid="starter-choice-operate"
                @click="quickPreset = 'operate'"
              >
                <div class="text-xs font-semibold text-text-primary">允许操作网页</div>
                <p class="mt-1 text-2xs leading-4 text-text-muted">
                  所选身份只读 + 自有标签交互 + 插件只读（借用人标签与高危写仍走收件箱确认）。
                </p>
              </button>

              <button
                type="button"
                :class="
                  cn(
                    'rounded-lg border p-2.5 text-left transition',
                    quickPreset === 'strict'
                      ? 'border-accent bg-accent/10'
                      : 'border-border-subtle bg-surface hover:bg-well/60',
                  )
                "
                data-testid="starter-choice-strict"
                @click="quickPreset = 'strict'"
              >
                <div class="text-xs font-semibold text-text-primary">严格模式（0 预授）</div>
                <p class="mt-1 text-2xs leading-4 text-text-muted">
                  保持 0 预授基线，仅可发现身份与技能，所有读写按需逐次经收件箱确认。
                </p>
              </button>
            </div>

            <div class="flex flex-wrap items-end gap-2">
              <div v-if="quickPreset !== 'strict'" class="min-w-[160px] flex-1">
                <label class="mb-1 block text-2xs text-text-secondary">授权身份</label>
                <select v-model="quickSessionId" class="shell-field !mb-0 !h-[30px] !text-xs">
                  <option value="" disabled>选择身份</option>
                  <option v-for="session in sessions" :key="session.id" :value="session.id">
                    {{ session.name }}
                  </option>
                </select>
              </div>
              <div v-if="quickPreset !== 'strict'" class="w-[120px]">
                <label class="mb-1 block text-2xs text-text-secondary">有效期</label>
                <select v-model="quickTtl" class="shell-field !mb-0 !h-[30px] !text-xs">
                  <option value="today">仅今天</option>
                  <option value="30d">30 天</option>
                  <option value="forever">长期</option>
                </select>
              </div>
              <button
                type="button"
                class="shell-btn-primary !h-[30px] shrink-0"
                :disabled="(quickPreset !== 'strict' && quickSessionId === '') || quickSubmitting"
                data-testid="quick-grant-submit"
                @click="applyQuickGrant"
              >
                {{
                  quickSubmitting
                    ? '授权中…'
                    : quickPreset === 'strict'
                      ? '保持 0 预授'
                      : quickPreset === 'readonly'
                        ? '开启只读起步'
                        : '授予操作权限'
                }}
              </button>
            </div>
          </div>
        </div>

        <!-- 底部折叠区：手动参数与旧版 stdio 兼容 -->
        <div class="rounded-lg border border-border-subtle">
          <button
            type="button"
            class="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs font-medium text-text-secondary hover:bg-well/50"
            data-testid="toggle-manual-fallback"
            @click="manualOpen = !manualOpen"
          >
            <span>手动配置参数与旧版客户端（stdio 兼容）</span>
            <span class="text-2xs text-text-muted">{{ manualOpen ? '收起' : '展开' }}</span>
          </button>

          <div v-if="manualOpen" class="space-y-2.5 border-t border-border-subtle bg-well/35 p-3">
            <div class="space-y-1.5 rounded bg-well p-2.5 text-2xs">
              <div class="flex items-center justify-between gap-2">
                <span class="shrink-0 text-text-muted">URL</span>
                <code class="min-w-0 flex-1 truncate font-mono text-text-primary">
                  {{ mcpHttpEnabled ? mcpHttpUrl : '已禁用（GINKO_MCP_HTTP_PORT=off）' }}
                </code>
                <button
                  type="button"
                  class="shell-btn !h-[22px] shrink-0 !px-2 text-2xs"
                  :disabled="!mcpHttpEnabled"
                  @click="copyMcpUrl"
                >
                  复制
                </button>
              </div>
              <div class="flex items-center justify-between gap-2">
                <span class="shrink-0 text-text-muted">Token</span>
                <code class="min-w-0 flex-1 truncate font-mono text-text-primary">{{ createdPairing.token }}</code>
                <button type="button" class="shell-btn !h-[22px] shrink-0 !px-2 text-2xs" @click="copyPairingToken">
                  复制
                </button>
              </div>
            </div>

            <div v-if="mcpHttpEnabled">
              <div class="mb-1 flex items-center justify-between">
                <span class="text-2xs font-medium text-text-secondary">通用 Streamable HTTP JSON</span>
                <button
                  type="button"
                  class="shell-btn !h-[22px] !px-2 text-2xs"
                  data-testid="copy-pairing-token"
                  @click="copyPairingConfig"
                >
                  复制 JSON
                </button>
              </div>
              <pre
                class="max-h-[120px] overflow-auto rounded bg-well p-2 font-mono text-2xs leading-4 text-text-secondary"
                data-testid="pairing-token"
                >{{ pairingConfigJson }}</pre>
            </div>

            <div>
              <div class="mb-1 flex items-center justify-between">
                <span class="text-2xs font-medium text-text-secondary">
                  {{
                    cliStatus?.installed && cliStatus?.inPath
                      ? '仅支持 stdio 的旧版客户端（经 ginko mcp，零 Node 依赖）'
                      : '仅支持 stdio 的旧版客户端（需本机 Node，或安装上方 ginko CLI）'
                  }}
                </span>
                <button type="button" class="shell-btn !h-[22px] !px-2 text-2xs" @click="copyStdioConfig">
                  复制 stdio 配置
                </button>
              </div>
              <pre
                class="max-h-[120px] overflow-auto rounded bg-well p-2 font-mono text-2xs leading-4 text-text-secondary"
                >{{ stdioConfigJson }}</pre>
            </div>
          </div>
        </div>
      </template>
    </div>
  </section>
</template>

<script setup lang="ts">
import { ref, watch } from 'vue'
import type { GrantAdminDepth, GrantAdminTtl, SessionSummary } from '@ginko/desktop-contracts'
import { cn } from '../../../cn'
import { useGrants } from '../../../composables/useGrants'
import { usePairing } from '../../../composables/usePairing'

const props = defineProps<{
  sessions: readonly SessionSummary[]
  defaultSessionId?: string
}>()

const emit = defineEmits<{
  (e: 'close'): void
}>()

const {
  pairingForm,
  createdPairing,
  cliStatus,
  mcpHttpEnabled,
  mcpHttpUrl,
  aiSetupPrompt,
  pairingConfigJson,
  stdioConfigJson,
  isCreatedClientConnected,
  createPairing,
  clearCreatedPairing,
  copyAiSetupPrompt,
  copyPairingConfig,
  copyStdioConfig,
  copyMcpUrl,
  copyPairingToken,
} = usePairing()
const { createGrant } = useGrants()

const quickGrantOpen = ref(false)
const quickGrantDone = ref(false)
const strictModeChosen = ref(false)
const quickSessionId = ref(props.defaultSessionId || props.sessions[0]?.id || '')
const quickPreset = ref<'readonly' | 'operate' | 'strict'>('readonly')
const quickTtl = ref<GrantAdminTtl>('30d')
const quickSubmitting = ref(false)
const manualOpen = ref(false)

watch(
  () => props.sessions,
  (list) => {
    if (quickSessionId.value === '' && list.length > 0) {
      quickSessionId.value = props.defaultSessionId || list[0]?.id || ''
    }
  },
  { immediate: true },
)

watch(isCreatedClientConnected, (connected) => {
  if (connected && !quickGrantDone.value && !strictModeChosen.value) {
    quickGrantOpen.value = true
  }
})

async function onGenerate(): Promise<void> {
  quickGrantDone.value = false
  strictModeChosen.value = false
  quickPreset.value = 'readonly'
  quickGrantOpen.value = false
  manualOpen.value = false
  await createPairing()
}

async function applyQuickGrant(): Promise<void> {
  const pairing = createdPairing.value
  if (pairing === null || quickSubmitting.value) return
  if (quickPreset.value === 'strict') {
    strictModeChosen.value = true
    quickGrantOpen.value = false
    return
  }
  if (quickSessionId.value === '') return
  quickSubmitting.value = true
  try {
    const depth: GrantAdminDepth = quickPreset.value
    const grant = await createGrant({
      clientId: pairing.clientId,
      scopeKind: 'session',
      depth,
      sessionId: quickSessionId.value,
      ttl: quickTtl.value,
    })
    if (grant !== null) {
      quickGrantDone.value = true
      quickGrantOpen.value = false
    }
  } finally {
    quickSubmitting.value = false
  }
}

function finishAndClose(): void {
  clearCreatedPairing()
  emit('close')
}
</script>
