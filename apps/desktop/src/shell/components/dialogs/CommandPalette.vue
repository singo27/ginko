<!-- 全局快速跳转 / 命令面板（Cmd/Ctrl+K）：跨身份切换、当前身份标签页、已启动插件工作台与设置分栏一键检索跳转。 -->
<template>
  <div class="shell-overlay" data-testid="command-palette-backdrop" @mousedown.self="closePalette">
    <div class="shell-modal flex w-[540px] max-w-[92vw] flex-col" data-testid="identity-switcher-modal">
      <div class="shell-modal-title">
        <div class="flex items-center gap-2">
          <span>快速跳转 · 切换身份</span>
          <span class="shell-kbd" data-testid="command-palette-shortcut">{{ shortcutLabel }}</span>
        </div>
        <button type="button" class="shell-nav-btn" title="关闭（Esc）" aria-label="关闭命令面板" @click="closePalette">
          ×
        </button>
      </div>

      <input
        ref="filterInput"
        v-model="query"
        data-testid="identity-switcher-filter"
        class="shell-field !mb-2.5 !h-8"
        placeholder="搜索身份、当前身份标签页、已启动工作台或设置…"
        spellcheck="false"
        aria-label="搜索命令、身份或标签页"
        @keydown="handleKeydown"
      />

      <div class="max-h-[360px] min-h-0 flex-1 space-y-2 overflow-y-auto pr-0.5" role="listbox">
        <div v-for="section in groupedSections" :key="section.group" class="space-y-0.5">
          <div class="px-2 pt-1 pb-0.5 text-2xs font-medium text-text-muted">
            {{ section.label }}
          </div>

          <div
            v-for="{ item, flatIndex } in section.entries"
            :key="item.id"
            role="option"
            :aria-selected="flatIndex === highlight"
            data-testid="command-palette-item"
            :data-palette-group="item.group"
            :class="
              cn(
                'flex w-full items-center gap-2 rounded-[var(--radius-item)] px-2.5 py-1.5 transition-colors',
                flatIndex === highlight ? 'bg-well text-text-primary' : 'hover:bg-well/60',
              )
            "
            @mousemove="highlight = flatIndex"
          >
            <!-- 1. 身份条目 -->
            <template v-if="item.group === 'identity'">
              <button
                type="button"
                class="flex min-w-0 flex-1 items-center gap-2.5 text-left text-sm"
                @click="executeItem(item, { newWindow: $event.shiftKey })"
              >
                <span :class="cn('shell-identity-dot h-3 w-3 shrink-0 rounded-full', identityClass(item.color))" />
                <span class="min-w-0 flex-1 truncate font-medium">{{ item.title }}</span>
                <span v-if="item.pinned" class="shrink-0 text-2xs text-text-muted">已固定</span>
                <span v-if="item.isCurrent" class="shrink-0 rounded bg-accent/15 px-1.5 py-0.5 text-2xs text-accent">
                  当前
                </span>
                <span v-if="item.subtitle !== ''" class="max-w-[140px] shrink-0 truncate text-2xs text-text-muted">
                  {{ item.subtitle }}
                </span>
                <span :class="cn('shrink-0 text-2xs', healthClass(item.health))">{{ healthLabel(item.health) }}</span>
              </button>
              <button
                type="button"
                class="shell-btn !h-6 !px-2 text-2xs"
                title="在新窗口打开（Shift+Enter）"
                @click.stop="openSessionInNewWindow(item.sessionId)"
              >
                新窗口
              </button>
            </template>

            <!-- 2. 当前身份打开标签 -->
            <template v-else-if="item.group === 'tab'">
              <button
                type="button"
                class="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                @click="executeItem(item)"
              >
                <span class="flex h-4 w-4 shrink-0 items-center justify-center text-text-muted" aria-hidden="true">
                  <SiteFavicon :src="item.faviconUrl ?? null" fallback="globe" />
                </span>
                <div class="min-w-0 flex-1">
                  <div class="truncate text-xs font-medium text-text-primary">{{ item.title }}</div>
                  <div v-if="item.subtitle !== ''" class="truncate text-2xs text-text-muted">{{ item.subtitle }}</div>
                </div>
                <span
                  :class="
                    cn(
                      'shrink-0 rounded px-1.5 py-0.5 text-2xs',
                      item.isActive ? 'bg-accent/15 text-accent' : 'bg-card text-text-muted',
                    )
                  "
                >
                  {{ item.isActive ? '当前标签' : '跳转标签' }}
                </span>
              </button>
            </template>

            <!-- 3. 已启动插件工作台 -->
            <template v-else-if="item.group === 'workbench'">
              <button
                type="button"
                class="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                @click="executeItem(item)"
              >
                <span class="flex h-4 w-4 shrink-0 items-center justify-center text-accent" aria-hidden="true">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <rect x="3" y="3" width="7" height="7" rx="1.5" />
                    <rect x="14" y="3" width="7" height="7" rx="1.5" />
                    <rect x="3" y="14" width="7" height="7" rx="1.5" />
                    <rect x="14" y="14" width="7" height="7" rx="1.5" />
                  </svg>
                </span>
                <div class="min-w-0 flex-1">
                  <div class="truncate text-xs font-medium text-text-primary">{{ item.title }}</div>
                  <div class="truncate text-2xs text-text-muted">{{ item.subtitle }}</div>
                </div>
                <span
                  :class="
                    cn(
                      'shrink-0 rounded px-1.5 py-0.5 text-2xs',
                      item.isActive ? 'bg-accent/15 text-accent' : 'bg-card text-text-secondary',
                    )
                  "
                >
                  {{ item.isActive ? '当前工作台' : '工作台' }}
                </span>
              </button>
            </template>

            <!-- 4. 设置分栏 -->
            <template v-else>
              <button
                type="button"
                class="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                @click="executeItem(item)"
              >
                <span class="flex h-4 w-4 shrink-0 items-center justify-center text-text-muted" aria-hidden="true">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                    <circle cx="12" cy="12" r="3" />
                    <path
                      d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.604.852.997 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"
                    />
                  </svg>
                </span>
                <div class="min-w-0 flex-1">
                  <div class="truncate text-xs font-medium text-text-primary">{{ item.title }}</div>
                  <div class="truncate text-2xs text-text-muted">{{ item.subtitle }}</div>
                </div>
                <span class="shrink-0 rounded bg-card px-1.5 py-0.5 text-2xs text-text-muted">设置</span>
              </button>
            </template>
          </div>
        </div>
      </div>

      <p v-if="items.length === 0" class="py-6 text-center text-xs text-text-muted" data-testid="command-palette-empty">
        无匹配身份、标签页、工作台或设置项
      </p>

      <div class="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-border-subtle pt-2.5">
        <div class="flex gap-2">
          <button type="button" class="shell-btn-primary !h-7 !text-xs" @click="openIdentityEditor('create')">
            + 新建身份
          </button>
          <button
            type="button"
            class="shell-btn !h-7 !text-xs"
            :disabled="activeSession === null"
            @click="openIdentityEditor('edit')"
          >
            编辑
          </button>
          <button
            type="button"
            class="shell-btn-danger !h-7 !text-xs"
            :disabled="activeSession === null"
            @click="requestDeleteIdentity"
          >
            删除
          </button>
        </div>
        <span class="text-2xs text-text-muted">↑↓ 选择 · Enter 跳转 · Esc 关闭</span>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import type { SurfaceSpec } from '@ginko/desktop-contracts'
import { cn } from '../../cn'
import { useCommandPalette } from '../../composables/useCommandPalette'
import { healthClass, healthLabel, identityClass } from '../../identity'
import { useShellStore } from '../../store'
import SiteFavicon from '../browser/SiteFavicon.vue'

defineProps<{ surface?: SurfaceSpec }>()

const store = useShellStore()
const shortcutLabel = computed(() => (store.platform === 'macos' ? '⌘K' : 'Ctrl+K'))

const filterInput = ref<HTMLInputElement | null>(null)
const {
  query,
  highlight,
  items,
  groupedSections,
  activeSession,
  executeItem,
  handleKeydown,
  openSessionInNewWindow,
  openIdentityEditor,
  requestDeleteIdentity,
  closePalette,
} = useCommandPalette()

onMounted(() => {
  void nextTick(() => filterInput.value?.focus())
})
</script>
