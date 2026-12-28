<!--
  Agent 受控标签锚定气泡（Layer 4 `popover:agent-tabs`，`decisions/0056`）：
  - 由地址栏右侧 `[Agent N]` 虚线胶囊触发，取代旧版 AgentTabRow 独立布局次行（0 视口抖动）；
  - 按 `clientId` 分组宽敞展示全部受控标签与「只读查看 / 镜像 / 接管 / ×」，无 +N 截断挤压。
-->
<template>
  <PopoverSurface
    :surface-id="surface.surfaceId"
    :anchor="anchor"
    :width="380"
    :preferred-max-height="420"
    @close="closePopover"
  >
    <div data-testid="agent-tabs-popover" class="flex min-h-0 flex-1 flex-col">
      <div class="mb-2 flex items-center justify-between">
        <span class="text-sm font-semibold text-text-primary">Agent 受控标签 · {{ agentTabs.length }}</span>
        <button class="shell-nav-btn" title="关闭（Esc）" aria-label="关闭" @click="closePopover">×</button>
      </div>

      <div class="min-h-0 flex-1 space-y-3 overflow-y-auto">
        <section v-for="group in allAgentGroups" :key="group.clientId" data-testid="agent-group" class="space-y-1">
          <div class="flex items-center justify-between px-2 py-0.5 text-2xs font-semibold text-text-muted">
            <span class="truncate">{{ group.clientName }}</span>
            <span class="tabular-nums">{{ group.tabs.length }}</span>
          </div>

          <div
            v-for="agentTab in group.tabs"
            :key="agentTab.tabId"
            data-testid="agent-tab"
            :class="
              cn(
                'flex items-center justify-between gap-2 rounded-[8px] border px-2.5 py-2 text-xs transition-colors',
                agentTab.active || mirroringTabId === agentTab.tabId
                  ? 'border-accent bg-well text-text-primary'
                  : 'border-transparent hover:bg-well',
              )
            "
          >
            <button
              type="button"
              data-testid="agent-tab-inspect"
              class="min-w-0 flex-1 text-left"
              :title="`${agentTab.url}\n点击查看${agentTab.render === 'background' ? '只读镜像' : '实时页面'}`"
              @click="onInspect(agentTab)"
            >
              <div class="flex items-center gap-1.5">
                <span
                  v-if="agentTab.render === 'background'"
                  class="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center text-text-muted"
                  title="后台标签（只读镜像）"
                  data-testid="agent-tab-icon-background"
                >
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <rect x="3" y="4" width="18" height="16" rx="2" />
                    <line x1="3" y1="9" x2="21" y2="9" />
                  </svg>
                </span>
                <span
                  v-else
                  class="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center text-text-muted"
                  title="可见标签"
                  data-testid="agent-tab-icon-visible"
                >
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z" />
                    <circle cx="12" cy="12" r="3" />
                  </svg>
                </span>
                <span
                  v-if="agentTab.needsHuman"
                  class="shrink-0 font-bold text-warning-ink"
                  :title="agentTab.needsHuman ?? ''"
                >
                  !
                </span>
                <span class="min-w-0 flex-1 truncate font-medium text-text-primary">{{ agentTab.title }}</span>
              </div>

              <div class="mt-0.5 flex items-center gap-1.5 truncate text-2xs text-text-muted">
                <span class="truncate">{{ agentTab.url }}</span>
                <span v-if="agentTab.agentAction" data-testid="agent-tab-action" class="shrink-0 text-text-secondary">
                  · {{ agentTab.agentAction }}
                </span>
              </div>
            </button>

            <div class="flex shrink-0 items-center gap-1">
              <button
                v-if="agentTab.render === 'background'"
                type="button"
                data-testid="mirror-open"
                class="h-6 rounded-[6px] border border-border-subtle bg-card px-2 text-2xs font-medium text-text-primary hover:bg-well-hover"
                title="查看只读镜像"
                @click.stop="onMirror(agentTab.tabId)"
              >
                镜像
              </button>

              <button
                type="button"
                data-testid="agent-tab-takeover"
                class="h-6 rounded-[6px] border border-accent/40 bg-card px-2 text-2xs font-medium text-accent hover:bg-well-hover"
                title="由人接管该标签"
                @click.stop="onTakeOver(agentTab.tabId)"
              >
                接管
              </button>

              <button
                type="button"
                class="flex h-6 w-6 items-center justify-center rounded-[6px] text-text-muted hover:bg-well-hover hover:text-text-primary"
                title="关闭该客户端标签"
                aria-label="关闭该客户端标签"
                @click.stop="closeTab(agentTab.tabId)"
              >
                ×
              </button>
            </div>
          </div>
        </section>

        <p v-if="allAgentGroups.length === 0" class="py-8 text-center text-xs text-text-muted">当前无 Agent 受控标签</p>
      </div>

      <div class="mt-2 flex items-center justify-between border-t border-border-subtle pt-2 text-2xs">
        <span class="text-text-muted">
          {{ agentTabs.length > 0 ? `${agentTabs.length} 个受控标签` : '空闲' }}
        </span>
        <button
          type="button"
          data-testid="agent-tabs-open-pairing"
          class="text-accent hover:underline"
          @click="openPairingSettings"
        >
          连接与配对 →
        </button>
      </div>
    </div>
  </PopoverSurface>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { OverlayAnchorRect, SurfaceSpec } from '@ginko/desktop-contracts'
import { cn } from '../../cn'
import { useTabs } from '../../composables/useTabs'
import { useShellStore } from '../../store'
import PopoverSurface from '../overlay/PopoverSurface.vue'

const props = defineProps<{ surface: SurfaceSpec }>()
const anchor = computed<OverlayAnchorRect>(() =>
  props.surface.geometry.kind === 'anchored' ? props.surface.geometry.anchor : { x: 0, y: 0, width: 0, height: 0 },
)

const store = useShellStore()
const { agentTabs, agentGroups, mirroringTabId, inspectAgentTab, takeOverAgentTab, startMirrorFor, closeTab } =
  useTabs()

const allAgentGroups = computed(() =>
  agentGroups.value.map((group) => ({
    clientId: group.clientId,
    clientName: group.clientName,
    tabs: group.tabs,
  })),
)

async function closePopover(): Promise<void> {
  await store.closeSurface(props.surface.surfaceId)
}

async function onInspect(agentTab: { tabId: string; render: 'visible' | 'background' }): Promise<void> {
  await closePopover()
  await inspectAgentTab(agentTab)
}

async function onMirror(tabId: string): Promise<void> {
  await closePopover()
  await startMirrorFor(tabId)
}

async function onTakeOver(tabId: string): Promise<void> {
  await closePopover()
  await takeOverAgentTab(tabId)
}

async function openPairingSettings(): Promise<void> {
  await closePopover()
  await store.selectSettingsView('pairing')
}
</script>
