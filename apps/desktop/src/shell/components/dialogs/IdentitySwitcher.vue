<!-- 快速会话切换面板（Cmd/Ctrl+K）：按身份切换 / 新窗口 / 新建 / 编辑 / 删除。 -->
<template>
  <div class="shell-overlay" @mousedown.self="closeIdentitySwitcher">
    <div class="shell-modal w-[460px]" data-testid="identity-switcher-modal">
      <div class="shell-modal-title">
        <span>切换身份</span>
        <button class="shell-nav-btn" @click="closeIdentitySwitcher">×</button>
      </div>
      <input
        ref="filterInput"
        v-model="filter"
        data-testid="identity-switcher-filter"
        class="shell-field !mb-2 !h-7"
        placeholder="搜索身份"
        spellcheck="false"
        @keydown="onFilterKeydown"
        @input="highlight = 0"
      />
      <div class="max-h-[320px] overflow-y-auto">
        <div
          v-for="(session, index) in filteredSessions"
          :key="session.id"
          class="flex w-full items-center gap-2 rounded-md px-2 py-1.5"
          :class="cn(index === highlight && 'bg-well')"
          @mousemove="highlight = index"
        >
          <button class="flex min-w-0 flex-1 items-center gap-3 text-left text-sm" @click="selectSession(session.id)">
            <span class="shell-identity-dot h-3 w-3 rounded-full" :class="identityClass(session.color)" />
            <span class="flex-1 truncate">{{ session.name }}</span>
            <span v-if="session.pinned" class="shrink-0 text-2xs text-text-muted">已固定</span>
            <span v-if="session.id === activeSession?.id" class="shrink-0 text-2xs text-accent">当前</span>
            <span
              v-if="identitySubtitle(session.accountHint, session.platform, store.installedPackages) !== '未标注'"
              class="text-2xs text-text-muted"
            >
              {{ identitySubtitle(session.accountHint, session.platform, store.installedPackages) }}
            </span>
            <span class="text-2xs" :class="healthClass(session.health)">{{ healthLabel(session.health) }}</span>
          </button>
          <button
            class="shell-btn !h-6"
            title="在新窗口打开（Shift+Enter）"
            @click="openSessionInNewWindow(session.id)"
          >
            新窗口
          </button>
        </div>
      </div>
      <p v-if="filteredSessions.length === 0" class="py-4 text-center text-xs text-text-muted">无匹配身份</p>
      <div class="mt-2 flex gap-2 border-t border-border-subtle pt-2">
        <button class="shell-btn-primary" @click="openIdentityEditor('create')">+ 新建</button>
        <button class="shell-btn" :disabled="activeSession === null" @click="openIdentityEditor('edit')">编辑</button>
        <button class="shell-btn-danger" :disabled="activeSession === null" @click="requestDeleteIdentity">删除</button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import type { SurfaceSpec } from '@ginko/contracts'
import { cn } from '../../cn'
import { healthClass, healthLabel, identityClass } from '../../identity'
import { isImeComposing } from '../../ime'
import { identitySubtitle } from '../../labels'
import { useIdentities } from '../../composables/useIdentities'
import { useShellStore } from '../../store'

defineProps<{ surface: SurfaceSpec }>()
const store = useShellStore()
const sessions = computed(() => store.sessions)
const activeSession = computed(() => store.activeSession)
const { selectSession, openSessionInNewWindow, openIdentityEditor, requestDeleteIdentity, closeIdentitySwitcher } =
  useIdentities()

const filter = ref('')
const filterInput = ref<HTMLInputElement | null>(null)
const highlight = ref(0)

const filteredSessions = computed(() => {
  const keyword = filter.value.trim().toLowerCase()
  if (keyword === '') return sessions.value
  return sessions.value.filter((session) => {
    const haystack = `${session.name} ${session.accountHint ?? ''} ${session.platform}`.toLowerCase()
    return haystack.includes(keyword)
  })
})

onMounted(() => {
  void nextTick(() => filterInput.value?.focus())
})

async function choose(sessionId: string, newWindow: boolean): Promise<void> {
  if (newWindow) await openSessionInNewWindow(sessionId)
  else await selectSession(sessionId)
}

function onFilterKeydown(event: KeyboardEvent): void {
  if (isImeComposing(event)) return
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault()
    const delta = event.key === 'ArrowDown' ? 1 : -1
    const size = filteredSessions.value.length
    if (size === 0) return
    highlight.value = (highlight.value + delta + size) % size
    return
  }
  if (event.key === 'Enter') {
    event.preventDefault()
    const target = filteredSessions.value[highlight.value]
    if (target !== undefined) void choose(target.id, event.shiftKey)
    return
  }
  if (event.key === 'Escape') {
    event.preventDefault()
    void closeIdentitySwitcher()
  }
}
</script>
