<!-- 分栏：系统与托盘（关闭行为与托盘可用性回退）。 -->
<template>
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
