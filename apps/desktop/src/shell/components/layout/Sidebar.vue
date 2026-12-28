<!--
  左侧透明三段栏（browser-shell §1.1、`decisions/0056`）：
  - 宽 208px（展开）/ 52px（收齐），透出 canvas 底面、无右分割线，与顶栏起点 220ms 同步过渡；
  - 全左栏单白卡焦点：浏览态亮当前会话、平台工作台亮对应平台行、设置态亮底栏设置胶囊；
  - 固定轨原地交叉编排：收齐 chip 钉死左 52px 轨（绝不跳中），展开行固定 208px 轨由外层裁切（绝不挤扁），
    配合透明度错峰、底栏胶囊↔双圆平滑变形与折叠箭头 180° 旋转；
  - 展开↔收齐纵向中心严格同拍：平台行 36px / 会话行 40px；
  - 会话行右侧收敛为无框「··· 更多 + 原位图钉」（已固定常驻原位，hover 零位移；长名走 mask 渐隐），支持跨组拖拽；
  - 收齐态 28×28 会话 chip 取店铺名首字 + 左侧 3×14 身份竖条 + 右上 8px 状态圆点 + 右下已固定角标；
  - 底栏分隔细线 + 展开「设置」全圆角胶囊 + 30×30 正圆折叠钮（‹ / ›）；收齐双 30×30 正圆竖排。
-->
<template>
  <aside
    data-testid="sidebar"
    :class="
      cn(
        'shell-sidebar-transition flex shrink-0 flex-col overflow-hidden bg-transparent',
        ui.sidebarCollapsed ? 'is-collapsed w-[52px]' : 'w-[208px]',
      )
    "
    @transitionend="onSidebarTransitionEnd"
  >
    <!-- 可滚动主体（平台 + 会话） -->
    <div class="flex min-h-0 flex-1 flex-col overflow-x-hidden overflow-y-auto pt-2">
      <!-- 1. 已启动平台（零启动整段隐藏，0032） -->
      <template v-if="startedPackages.length > 0">
        <div
          data-testid="package-group-label"
          :aria-hidden="ui.sidebarCollapsed || undefined"
          :inert="ui.sidebarCollapsed || undefined"
          class="shell-sidebar-group-header flex h-[26px] shrink-0 items-center px-3 text-xs font-semibold text-text-muted"
        >
          平台
        </div>

        <div class="mt-1 flex shrink-0 flex-col gap-1" data-testid="package-list">
          <div v-for="pkg in startedPackages" :key="pkg.id" class="relative h-9 shrink-0">
            <!-- 收齐轨：固定贴左 52px，原地淡入淡出零跳中 -->
            <div
              class="shell-sidebar-layer-collapsed"
              :aria-hidden="!ui.sidebarCollapsed || undefined"
              :inert="!ui.sidebarCollapsed || undefined"
            >
              <button
                :data-testid="ui.sidebarCollapsed ? 'package-card' : undefined"
                :data-package-id="pkg.id"
                :class="
                  cn(
                    'package-badge flex h-7 w-7 items-center justify-center rounded-[8px] text-xs font-bold transition-shadow',
                    pkg.badgeClass,
                    ui.rightView === 'package' && ui.activePackageId === pkg.id && 'shell-platform-chip-active',
                  )
                "
                :title="pkg.name"
                :aria-label="pkg.name"
                @click="openPackagePage(pkg.id)"
              >
                {{ pkg.shortBadge }}
              </button>
            </div>

            <!-- 展开轨：保持 200–208px 完整宽度由外层裁切，零挤扁 -->
            <div
              class="shell-sidebar-layer-expanded"
              :aria-hidden="ui.sidebarCollapsed || undefined"
              :inert="ui.sidebarCollapsed || undefined"
            >
              <button
                :data-testid="ui.sidebarCollapsed ? undefined : 'package-card'"
                :data-package-id="pkg.id"
                :class="
                  cn(
                    'shell-platform-row package-card flex w-full items-center gap-2.5 pl-3 pr-2.5 text-left',
                    ui.rightView === 'package' && ui.activePackageId === pkg.id && 'active',
                  )
                "
                @click="openPackagePage(pkg.id)"
              >
                <span
                  :class="
                    cn(
                      'package-badge flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-[6px] text-2xs font-bold',
                      pkg.badgeClass,
                    )
                  "
                >
                  {{ pkg.shortBadge }}
                </span>
                <span
                  :class="
                    cn(
                      'min-w-0 flex-1 truncate text-sm text-text-primary',
                      ui.rightView === 'package' && ui.activePackageId === pkg.id ? 'font-semibold' : 'font-medium',
                    )
                  "
                >
                  {{ pkg.name }}
                </span>
                <span class="shrink-0 text-sm leading-none text-text-muted">›</span>
              </button>
            </div>
          </div>
        </div>
      </template>

      <!-- 2. 会话列表 -->
      <div
        :aria-hidden="ui.sidebarCollapsed || undefined"
        :inert="ui.sidebarCollapsed || undefined"
        :class="
          cn(
            'shell-sidebar-group-header flex h-[26px] shrink-0 items-center justify-between pl-3 pr-2 text-xs font-semibold text-text-muted',
            startedPackages.length > 0 && 'mt-4',
          )
        "
      >
        <span>会话</span>
        <button
          class="flex h-6 w-6 items-center justify-center rounded-[6px] text-sm leading-none text-text-muted transition-colors hover:bg-control-hover hover:text-text-primary"
          :data-testid="ui.sidebarCollapsed ? undefined : 'create-identity'"
          title="新建身份会话"
          aria-label="新建身份会话"
          @click="openIdentityEditor('create')"
        >
          +
        </button>
      </div>

      <div class="mt-1 flex flex-col gap-0.5 pb-2.5" data-testid="session-list">
        <template v-for="(session, index) in sessions" :key="session.id">
          <div
            v-if="firstUnpinnedIndex === index"
            data-testid="session-pin-divider"
            :class="cn('shell-session-pin-divider', dropTarget?.crossGroup && 'active')"
          />
          <div
            :class="
              cn(
                'relative h-10 shrink-0',
                dropTarget?.sessionId === session.id && dropTarget.edge === 'before' && 'shell-session-drop-before',
                dropTarget?.sessionId === session.id && dropTarget.edge === 'after' && 'shell-session-drop-after',
              )
            "
            draggable="true"
            @dragstart="onSessionDragStart($event, session.id)"
            @dragover="onSessionDragOver($event, session)"
            @dragleave="onSessionDragLeave($event, session.id)"
            @drop="onSessionDrop($event, session.id)"
            @dragend="onSessionDragEnd"
          >
            <!-- 收齐轨：固定贴左 52px，chip 原位淡入淡出 -->
            <div
              class="shell-sidebar-layer-collapsed"
              :aria-hidden="!ui.sidebarCollapsed || undefined"
              :inert="!ui.sidebarCollapsed || undefined"
            >
              <button
                :data-testid="ui.sidebarCollapsed ? 'session-row' : undefined"
                :class="
                  cn(
                    'shell-session-chip inline-flex items-center justify-center text-xs font-semibold',
                    identityClass(session.color),
                    ui.rightView === 'session' && session.id === activeSession?.id && 'active',
                    dragSessionId === session.id && 'shell-session-dragging',
                  )
                "
                :title="
                  session.pendingCount > 0
                    ? `${session.name}${session.pinned ? '（已固定）' : ''}（${session.pendingCount} 项待处理）`
                    : `${session.name}${session.pinned ? '（已固定）' : ''}`
                "
                :aria-label="`切换到身份 ${session.name}`"
                @click="selectSession(session.id)"
                @contextmenu.prevent="openSessionMenu(session.id)"
              >
                <span>{{ sessionShortGlyph(session.name) }}</span>
                <span
                  v-if="session.health === 'expired' || session.health === 'challenge' || session.pendingCount > 0"
                  :class="
                    cn(
                      'shell-chip-status-dot',
                      session.health === 'expired' || session.health === 'challenge' ? 'bg-danger' : 'bg-warning',
                    )
                  "
                />
                <span v-if="session.pinned" data-testid="session-chip-pin" class="shell-chip-pin-badge">
                  <svg
                    width="8"
                    height="8"
                    viewBox="0 0 24 24"
                    fill="currentColor"
                    stroke="currentColor"
                    stroke-width="2"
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
                </span>
              </button>
            </div>

            <!-- 展开轨：完整行宽不挤压，由外层 overflow-hidden 顺滑揭示/裁切 -->
            <div
              class="shell-sidebar-layer-expanded"
              :aria-hidden="ui.sidebarCollapsed || undefined"
              :inert="ui.sidebarCollapsed || undefined"
            >
              <div
                :data-testid="ui.sidebarCollapsed ? undefined : 'session-row'"
                :class="
                  cn(
                    'shell-session-row group flex h-10 w-full cursor-pointer items-center gap-2 rounded-[8px] pl-3 pr-2 text-sm',
                    identityClass(session.color),
                    session.pinned && 'pinned',
                    ui.rightView === 'session' && session.id === activeSession?.id && 'active',
                    dragSessionId === session.id && 'shell-session-dragging',
                  )
                "
                @click="selectSession(session.id)"
                @contextmenu.prevent="openSessionMenu(session.id)"
              >
                <span
                  :class="
                    cn(
                      'shell-identity-dot h-2 w-2 shrink-0 rounded-full',
                      identityClass(session.color),
                      ui.rightView === 'session' && session.id === activeSession?.id ? 'opacity-100' : 'opacity-85',
                    )
                  "
                />
                <div class="shell-session-content flex min-w-0 flex-1 items-center gap-1.5">
                  <span
                    :class="
                      cn(
                        'min-w-0 flex-1 truncate',
                        ui.rightView === 'session' && session.id === activeSession?.id
                          ? 'font-semibold'
                          : 'font-normal',
                      )
                    "
                    :data-testid="
                      !ui.sidebarCollapsed && session.id === activeSession?.id ? 'active-identity-name' : undefined
                    "
                  >
                    {{ session.name }}
                  </span>

                  <span class="shell-session-status flex shrink-0 items-center gap-1.5">
                    <span
                      v-if="session.pendingCount > 0"
                      data-testid="session-pending-badge"
                      class="shell-pending-pill"
                      :title="`${session.pendingCount} 项待处理`"
                    >
                      {{ session.pendingCount }}
                    </span>
                    <span
                      v-if="session.health === 'expired' || session.health === 'challenge'"
                      class="h-1.5 w-1.5 shrink-0 rounded-full bg-danger"
                      :title="healthLabel(session.health)"
                    />
                  </span>
                </div>

                <!-- 右侧无框操作槽：更多菜单（hover 淡入）+ 原位图钉（已固定常驻原位、hover 零位移） -->
                <div class="shell-session-actions">
                  <button
                    type="button"
                    class="shell-session-action-btn shell-session-more-btn"
                    data-testid="session-more-menu"
                    title="更多操作（新窗口 / 编辑 / 调序 / 删除）"
                    aria-label="更多操作"
                    @click.stop="openSessionMenu(session.id)"
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                      <circle cx="5" cy="12" r="1.65" />
                      <circle cx="12" cy="12" r="1.65" />
                      <circle cx="19" cy="12" r="1.65" />
                    </svg>
                  </button>
                  <button
                    type="button"
                    :class="cn('shell-session-action-btn shell-session-pin-btn', session.pinned && 'is-pinned')"
                    data-testid="session-pin-toggle"
                    :title="session.pinned ? '取消固定' : '固定到顶部'"
                    :aria-label="session.pinned ? '取消固定' : '固定到顶部'"
                    @click.stop="togglePinSession(session.id)"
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
                </div>
              </div>
            </div>
          </div>
        </template>

        <!-- 收齐态「+ 新建身份」固定在左 52px 轨内平滑显隐 -->
        <div
          class="shell-sidebar-collapsed-add"
          :aria-hidden="!ui.sidebarCollapsed || undefined"
          :inert="!ui.sidebarCollapsed || undefined"
        >
          <button
            class="flex h-7 w-7 items-center justify-center rounded-[8px] text-base leading-none text-text-muted transition-colors hover:bg-control-hover hover:text-text-primary"
            :data-testid="ui.sidebarCollapsed ? 'create-identity' : undefined"
            title="新建身份"
            aria-label="新建身份"
            @click="openIdentityEditor('create')"
          >
            +
          </button>
        </div>

        <p
          v-if="sessions.length === 0"
          :aria-hidden="ui.sidebarCollapsed || undefined"
          class="shell-sidebar-group-header px-2 py-4 text-center text-xs text-text-muted"
        >
          暂无身份，点右上 + 新建
        </p>
      </div>
    </div>

    <!-- 3. 底栏：展开态胶囊「设置」+ 30×30 正圆折叠钮；收齐态双 30×30 正圆竖排（连续平滑变形） -->
    <div class="shrink-0 border-t border-border-subtle pt-[11px]">
      <div class="shell-sidebar-footer-inner">
        <button
          data-testid="settings-button"
          :class="
            cn('shell-settings-pill flex items-center gap-2 rounded-full text-xs font-medium', settingsOpen && 'active')
          "
          title="设置（Cmd/Ctrl+,）"
          aria-label="设置"
          @click="toggleSettings"
        >
          <svg
            class="shrink-0 text-text-secondary"
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
          >
            <circle cx="12" cy="12" r="3" />
            <path
              d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.604.852.997 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"
            />
          </svg>
          <span class="shell-settings-pill-label truncate">设置</span>
        </button>

        <button
          class="shell-collapse-btn shrink-0 rounded-full"
          data-testid="sidebar-collapse"
          :aria-expanded="!ui.sidebarCollapsed"
          :aria-label="ui.sidebarCollapsed ? '展开侧边栏' : '折叠侧边栏'"
          :title="ui.sidebarCollapsed ? '展开侧边栏（Cmd/Ctrl+B）' : '折叠侧边栏（Cmd/Ctrl+B）'"
          @click="void store.toggleSidebarCollapsed()"
        >
          <svg
            class="shell-collapse-chevron"
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
          >
            <polyline points="15 18 9 12 15 6" />
          </svg>
        </button>
      </div>
    </div>
  </aside>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import type { SessionSummary } from '@ginko/desktop-contracts'
import { cn } from '../../cn'
import { computeSessionDropPlan, healthLabel, identityClass, sessionShortGlyph } from '../../identity'
import { useIdentities } from '../../composables/useIdentities'
import { useNavigation } from '../../composables/useNavigation'
import { usePackages } from '../../composables/usePackages'
import { hasSurfaceKey } from '../../surfaces'
import { useShellStore } from '../../store'

const store = useShellStore()
const {
  ui,
  sessions,
  activeSession,
  openIdentityEditor,
  selectSession,
  togglePinSession,
  dropSessionOn,
  openSessionMenu,
} = useIdentities()
const { startedPackages, openPackagePage } = usePackages()
const { openSettings } = useNavigation()
const settingsOpen = computed(() => hasSurfaceKey(ui.value.surfaces, 'settings'))

function toggleSettings(): void {
  if (settingsOpen.value) {
    void store.closeSettings()
    return
  }
  void openSettings(ui.value.settingsSection)
}

const dragSessionId = ref<string | null>(null)
const dropTarget = ref<{ sessionId: string; edge: 'before' | 'after'; crossGroup: boolean } | null>(null)

const firstUnpinnedIndex = computed(() => {
  const hasPinned = sessions.value.some((session) => session.pinned)
  if (!hasPinned) return -1
  return sessions.value.findIndex((session) => !session.pinned)
})

function onSidebarTransitionEnd(event: TransitionEvent): void {
  if (event.target !== event.currentTarget || event.propertyName !== 'width') return
  void store.finishSidebarTransition()
}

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
  dropTarget.value = { sessionId: target.id, edge, crossGroup: plan.togglePin }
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
</script>
