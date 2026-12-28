<!-- 内嵌一站式 MCP 接入向导卡（0025：生成凭据 → 一键复制给 AI → 实时握手自检 → 可选快速授权 → 折叠手动/stdio）。 -->
<template>
  <section class="shell-settings-card shell-settings-card-accent" data-testid="pairing-onboarding-card">
    <div class="shell-settings-card-header">
      <h2 class="text-sm font-semibold text-text-primary">接入新 Agent</h2>
      <button type="button" class="shell-btn-ghost shell-btn-xs" @click="finishAndClose">
        {{ createdPairing !== null ? '完成' : '取消' }}
      </button>
    </div>

    <div class="shell-settings-card-body space-y-4">
      <!-- 未生成态：生成凭据 -->
      <template v-if="createdPairing === null">
        <div class="flex flex-wrap items-end gap-2">
          <div class="min-w-[220px] flex-1">
            <label class="mb-1 block text-2xs font-medium text-text-secondary">凭据名称（可选）</label>
            <input
              v-model="pairingForm.displayName"
              class="shell-field shell-field-sm"
              data-testid="pairing-display-name"
              maxlength="64"
              placeholder="如：Claude Code"
            />
          </div>
          <button
            type="button"
            class="shell-btn-primary shell-btn-sm shrink-0"
            data-testid="create-pairing"
            @click="onGenerate"
          >
            生成接入指令
          </button>
        </div>
      </template>

      <!-- 已生成态：复制令牌与指令 + 实时自检 + 初始权限 + 手动配置 -->
      <template v-else>
        <!-- 复制一次性令牌 + 复制无令牌验证指令 -->
        <div class="space-y-2">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="min-w-0">
              <div class="text-xs font-semibold text-text-primary">复制令牌并发送验证指令</div>
              <p class="shell-settings-hint">令牌仅显示一次且不含在下方指令中。先复制令牌配置本机，再发送指令。</p>
            </div>
            <div class="flex shrink-0 items-center gap-2">
              <button
                type="button"
                class="shell-btn shell-btn-sm shrink-0"
                data-testid="copy-onboarding-token"
                @click="copyPairingToken"
              >
                复制令牌
              </button>
              <button
                type="button"
                class="shell-btn-primary shell-btn-sm shrink-0"
                :disabled="!mcpHttpEnabled"
                data-testid="copy-ai-setup-prompt"
                @click="copyAiSetupPrompt"
              >
                复制指令
              </button>
            </div>
          </div>
          <pre
            v-if="mcpHttpEnabled"
            class="max-h-[168px] overflow-auto whitespace-pre-wrap rounded-lg border border-border-subtle bg-well p-3 font-mono text-2xs leading-5 text-text-secondary select-all"
            data-testid="ai-setup-prompt"
            >{{ aiSetupPrompt }}</pre>
          <div v-else class="shell-settings-banner shell-settings-banner-warning">
            HTTP 已禁用（GINKO_MCP_HTTP_PORT=off），请使用下方 stdio 配置。
          </div>
        </div>

        <!-- 实时连接状态 -->
        <div
          :class="
            cn(
              'shell-settings-banner justify-start gap-2.5',
              isCreatedClientConnected ? 'shell-settings-banner-success' : 'shell-settings-banner-info',
            )
          "
          data-testid="onboarding-connection-status"
        >
          <span
            :class="
              cn('h-2 w-2 shrink-0 rounded-full', isCreatedClientConnected ? 'bg-success' : 'animate-pulse bg-warning')
            "
          />
          <div class="min-w-0">
            <div class="text-xs font-medium text-text-primary">
              {{ isCreatedClientConnected ? `已连接「${createdPairing.displayName}」` : '等待连接…' }}
            </div>
            <div v-if="!isCreatedClientConnected" class="shell-settings-hint">如未自动连接，重启客户端后重试</div>
          </div>
        </div>

        <!-- 初始权限（未连接默认折叠；连接后自动展开） -->
        <div class="shell-settings-accordion">
          <button
            type="button"
            class="shell-settings-accordion-trigger"
            data-testid="toggle-quick-grant"
            @click="quickGrantOpen = !quickGrantOpen"
          >
            <div class="flex items-center gap-2">
              <span class="text-xs font-medium text-text-primary">初始权限</span>
              <span :class="cn('shell-badge', quickGrantDone ? 'shell-badge-success' : 'shell-badge-muted')">
                {{ quickGrantDone ? '已配置' : strictModeChosen ? '不预授' : '默认不预授' }}
              </span>
            </div>
            <span class="text-2xs text-text-muted">{{ quickGrantOpen ? '收起' : '展开' }}</span>
          </button>

          <div v-if="quickGrantOpen" class="shell-settings-accordion-body space-y-3">
            <div class="grid gap-2 sm:grid-cols-3" data-testid="starter-grant-choices">
              <button
                type="button"
                :class="cn('shell-choice-card', quickPreset === 'readonly' && 'active')"
                data-testid="starter-choice-readonly"
                @click="quickPreset = 'readonly'"
              >
                <div class="flex items-center justify-between gap-1">
                  <span class="text-xs font-semibold text-text-primary">只读</span>
                  <span class="shell-badge shell-badge-accent">推荐</span>
                </div>
                <p class="shell-settings-hint">查看所选身份网页与插件数据</p>
              </button>

              <button
                type="button"
                :class="cn('shell-choice-card', quickPreset === 'operate' && 'active')"
                data-testid="starter-choice-operate"
                @click="quickPreset = 'operate'"
              >
                <div class="text-xs font-semibold text-text-primary">操作网页</div>
                <p class="shell-settings-hint">交互所选身份网页，高危动作需确认</p>
              </button>

              <button
                type="button"
                :class="cn('shell-choice-card', quickPreset === 'strict' && 'active')"
                data-testid="starter-choice-strict"
                @click="quickPreset = 'strict'"
              >
                <div class="text-xs font-semibold text-text-primary">不预授</div>
                <p class="shell-settings-hint">每次读写均需确认</p>
              </button>
            </div>

            <div class="flex flex-wrap items-end gap-2">
              <div v-if="quickPreset !== 'strict'" class="min-w-[160px] flex-1">
                <label class="mb-1 block text-2xs text-text-secondary">授权身份</label>
                <select v-model="quickSessionId" class="shell-field shell-field-sm">
                  <option value="" disabled>选择身份</option>
                  <option v-for="session in sessions" :key="session.id" :value="session.id">
                    {{ session.name }}
                  </option>
                </select>
              </div>
              <div v-if="quickPreset !== 'strict'" class="w-[120px]">
                <label class="mb-1 block text-2xs text-text-secondary">有效期</label>
                <select v-model="quickTtl" class="shell-field shell-field-sm">
                  <option value="today">仅今天</option>
                  <option value="30d">30 天</option>
                  <option value="forever">长期</option>
                </select>
              </div>
              <button
                type="button"
                class="shell-btn-primary shell-btn-sm shrink-0"
                :disabled="(quickPreset !== 'strict' && quickSessionId === '') || quickSubmitting"
                data-testid="quick-grant-submit"
                @click="applyQuickGrant"
              >
                {{
                  quickSubmitting
                    ? '授权中…'
                    : quickPreset === 'strict'
                      ? '保持不预授'
                      : quickPreset === 'readonly'
                        ? '授予只读'
                        : '授予操作'
                }}
              </button>
            </div>
          </div>
        </div>

        <!-- 底部折叠区：手动参数与旧版 stdio 兼容 -->
        <div class="shell-settings-accordion">
          <button
            type="button"
            class="shell-settings-accordion-trigger"
            data-testid="toggle-manual-fallback"
            @click="manualOpen = !manualOpen"
          >
            <span class="text-xs font-medium text-text-secondary">手动配置 / stdio</span>
            <span class="text-2xs text-text-muted">{{ manualOpen ? '收起' : '展开' }}</span>
          </button>

          <div v-if="manualOpen" class="shell-settings-accordion-body space-y-2.5">
            <div class="space-y-1.5 rounded bg-well p-2.5 text-2xs">
              <div class="flex items-center justify-between gap-2">
                <span class="shrink-0 text-text-muted">URL</span>
                <code class="min-w-0 flex-1 truncate font-mono text-text-primary">
                  {{ mcpHttpEnabled ? mcpHttpUrl : '已禁用（GINKO_MCP_HTTP_PORT=off）' }}
                </code>
                <button
                  type="button"
                  class="shell-btn shell-btn-xs shrink-0"
                  :disabled="!mcpHttpEnabled"
                  @click="copyMcpUrl"
                >
                  复制
                </button>
              </div>
              <div class="flex items-center justify-between gap-2">
                <span class="shrink-0 text-text-muted">Token</span>
                <code class="min-w-0 flex-1 truncate font-mono text-text-primary">{{ createdPairing.token }}</code>
                <button type="button" class="shell-btn shell-btn-xs shrink-0" @click="copyPairingToken">复制</button>
              </div>
            </div>

            <div v-if="mcpHttpEnabled">
              <div class="mb-1 flex items-center justify-between">
                <span class="text-2xs font-medium text-text-secondary">Streamable HTTP JSON</span>
                <button
                  type="button"
                  class="shell-btn shell-btn-xs"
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
                      ? 'stdio 配置（ginko mcp）'
                      : 'stdio 配置（需 Node 或安装 ginko CLI）'
                  }}
                </span>
                <button type="button" class="shell-btn shell-btn-xs" @click="copyStdioConfig">复制 stdio 配置</button>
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
