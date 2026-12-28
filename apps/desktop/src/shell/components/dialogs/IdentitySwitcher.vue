<!-- Layer 4 `identity-switcher` 浮层入口：承载 Cmd/Ctrl+K 全局快速跳转 / 命令面板（兼容身份切换与管理）。 -->
<template>
  <CommandPalette :surface="surface" />
</template>

<script setup lang="ts">
import type { SurfaceSpec } from '@ginko/desktop-contracts'
import CommandPalette from './CommandPalette.vue'

defineProps<{ surface: SurfaceSpec }>()
</script>
