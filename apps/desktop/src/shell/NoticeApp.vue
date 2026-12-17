<!--
  notice 平面根组件（`?layer=notice`，挂载在 WindowHost.noticeView 最顶层）：
  - 只渲染一次性提示（main 持有、事件投递、几何按条数收缩）；
  - 不处理 UI 指令、不夺焦点；主题从快照读取（与主壳层 / 浮层一致）。
-->
<template>
  <div class="shell-root h-full w-full text-text-primary" :class="themeClass" data-testid="notice-layer-root">
    <ToastStack />
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useShellStore } from './store'
import ToastStack from './components/layout/ToastStack.vue'

const store = useShellStore()
const themeClass = computed(() => (store.ui.theme === 'light' ? 'theme-light' : undefined))
</script>
