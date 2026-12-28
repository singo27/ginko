<!-- 分栏：常规与系统（关闭行为与托盘可用性回退 / 系统默认浏览器）。 -->
<template>
  <!-- 1. 关闭窗口时 -->
  <div class="shell-settings-group">
    <div class="shell-settings-section-title">
      <h2 class="shell-settings-group-title">关闭窗口时</h2>
    </div>

    <section class="shell-settings-card">
      <div role="radiogroup" aria-label="关闭窗口时">
        <label
          v-for="option in closeOptions"
          :key="option.id"
          :class="
            cn(
              'shell-radio-option',
              preferences.closeBehavior === option.id && 'active',
              option.id === 'tray' && !trayAvailable && 'is-disabled',
            )
          "
        >
          <input
            type="radio"
            class="sr-only"
            name="close-behavior"
            :value="option.id"
            :checked="preferences.closeBehavior === option.id"
            :disabled="option.id === 'tray' && !trayAvailable"
            :data-testid="`close-behavior-${option.id}`"
            @change="chooseCloseBehavior(option.id)"
          />
          <span class="shell-radio-dot" aria-hidden="true" />
          <div class="min-w-0 flex-1">
            <div class="shell-settings-label">{{ option.label }}</div>
            <p v-if="option.hint" class="shell-settings-hint">{{ option.hint }}</p>
          </div>
        </label>
      </div>

      <div
        v-if="!trayAvailable"
        class="shell-settings-notice shell-settings-notice-warning"
        data-testid="tray-unavailable-hint"
      >
        当前环境不支持系统托盘，关闭窗口将直接退出。
      </div>
    </section>
  </div>

  <!-- 2. 系统集成 -->
  <div class="shell-settings-group">
    <div class="shell-settings-section-title">
      <h2 class="shell-settings-group-title">系统集成</h2>
    </div>

    <section class="shell-settings-card" data-testid="default-browser-card">
      <div class="shell-settings-row">
        <div class="flex min-w-0 flex-1 items-center gap-2 pr-3">
          <span class="shell-settings-label">默认浏览器</span>
          <span :class="cn('shell-badge', isDefaultBrowser ? 'shell-badge-success' : 'shell-badge-muted')">
            {{ isDefaultBrowser ? '已设为默认' : '未设为默认' }}
          </span>
        </div>
        <button
          type="button"
          class="shell-btn shell-btn-sm shrink-0"
          data-testid="default-browser-toggle"
          @click="setDefaultBrowser(!isDefaultBrowser)"
        >
          {{ isDefaultBrowser ? '取消默认' : '设为默认' }}
        </button>
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { type CloseBehavior } from '@ginko/desktop-contracts'
import { cn } from '../../../cn'
import { useMigration } from '../../../composables/useMigration'
import { useNavigation } from '../../../composables/useNavigation'
import { useShellStore } from '../../../store'

const store = useShellStore()
const { preferences } = useNavigation()
const { setDefaultBrowser } = useMigration()
const trayAvailable = computed(() => store.snapshot?.app.trayAvailable === true)
const isDefaultBrowser = computed(() => store.isDefaultBrowser)

const closeOptions: Array<{ id: CloseBehavior; label: string; hint?: string }> = [
  {
    id: 'tray',
    label: '最小化到系统托盘',
    hint: '后台运行，可从托盘恢复',
  },
  {
    id: 'quit',
    label: '退出应用',
  },
]

function chooseCloseBehavior(behavior: CloseBehavior): void {
  if (behavior === 'tray' && !trayAvailable.value) return
  void store.setCloseBehavior(behavior)
}
</script>
