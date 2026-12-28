<!-- 分栏：系统与托盘（关闭行为与托盘可用性回退）。 -->
<template>
  <section class="shell-settings-card">
    <div class="shell-settings-card-header">
      <h2 class="text-sm font-semibold text-text-primary">关闭窗口时</h2>
    </div>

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
          <div class="text-sm font-medium text-text-primary">{{ option.label }}</div>
          <p class="mt-0.5 text-xs text-text-muted">{{ option.hint }}</p>
        </div>
      </label>
    </div>

    <div
      v-if="!trayAvailable"
      class="border-t border-border-subtle bg-warning/10 px-4.5 py-2.5 text-xs text-text-secondary"
      data-testid="tray-unavailable-hint"
    >
      当前环境不支持系统托盘，关闭窗口将直接退出。
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { type CloseBehavior } from '@ginko/desktop-contracts'
import { cn } from '../../../cn'
import { useNavigation } from '../../../composables/useNavigation'
import { useShellStore } from '../../../store'

const store = useShellStore()
const { preferences } = useNavigation()
const trayAvailable = computed(() => store.snapshot?.app.trayAvailable === true)

const closeOptions: Array<{ id: CloseBehavior; label: string; hint: string }> = [
  {
    id: 'tray',
    label: '最小化到系统托盘',
    hint: '后台保持运行，可从托盘或 Dock 恢复',
  },
  {
    id: 'quit',
    label: '退出应用',
    hint: '关闭最后一个窗口时退出',
  },
]

function chooseCloseBehavior(behavior: CloseBehavior): void {
  if (behavior === 'tray' && !trayAvailable.value) return
  void store.setCloseBehavior(behavior)
}
</script>
