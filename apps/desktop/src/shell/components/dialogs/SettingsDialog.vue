<!--
  Layer 4 固定宽高设置中心模态弹窗（1200 × 820，小窗口自动 94vw × 90vh 贴边）：
  - 直接浮于当前浏览/工作台视图之上，半透明遮罩承载；点遮罩 / 按 Esc / 点右上角 × 即关闭；
  - 内部承载统一宽度的 13 栏设置与个人数据管理，二级弹窗（身份编辑 / 插件安装 / 安全确认）同属 modal 平面自动压栈。
-->
<template>
  <div class="shell-settings-overlay" data-testid="settings-dialog" @mousedown.self="onBackdrop">
    <div class="shell-settings-modal" role="dialog" aria-modal="true" aria-label="设置中心" tabindex="-1">
      <SettingsWorkspace :section-override="activeSection" @close="close" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { SurfaceSpec } from '@ginko/desktop-contracts'
import type { SettingsSection } from '../../store'
import { useShellStore } from '../../store'
import SettingsWorkspace from '../settings/SettingsWorkspace.vue'

const props = defineProps<{ surface: SurfaceSpec }>()

const store = useShellStore()

const activeSection = computed<SettingsSection>(() => {
  if (props.surface.content.key === 'settings') {
    return props.surface.content.props.section
  }
  return store.ui.settingsSection
})

function close(): void {
  void store.closeSurface(props.surface.surfaceId)
}

function onBackdrop(): void {
  if (props.surface.dismissal.outside === 'close') {
    close()
  }
}
</script>
