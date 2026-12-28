<!-- 新建 / 编辑身份弹层（名称 / 身份色 / 账号提示 / 四态代理 / 高级逃生舱）。 -->
<template>
  <div class="shell-overlay" @mousedown.self="closeIdentityEditor">
    <div class="shell-modal w-[420px]">
      <div class="shell-modal-title">
        <span>{{ editorMode === 'create' ? '新建身份' : '编辑身份' }}</span>
        <button class="shell-nav-btn" @click="closeIdentityEditor">×</button>
      </div>
      <label class="shell-field-label">名称</label>
      <input
        ref="nameInput"
        v-model="editor.name"
        data-testid="identity-name-input"
        class="shell-field"
        maxlength="64"
        placeholder="如：工作身份 · 主账号"
        @keydown.enter="onImeSafeEnter($event, onSave)"
      />
      <label class="shell-field-label">身份色</label>
      <div class="mb-3 flex flex-wrap gap-2">
        <button
          v-for="color in colorTokens"
          :key="color"
          class="shell-color-swatch h-6 w-6 rounded-full border-2"
          :class="cn(identityClass(color), editor.color === color ? 'active' : '')"
          :title="identityColorLabel(color)"
          :aria-label="identityColorLabel(color)"
          @click="editor.color = color"
        />
      </div>
      <label class="shell-field-label">备注（可选）</label>
      <input v-model="editor.accountHint" class="shell-field" maxlength="128" placeholder="如：工作号 / 团队账号" />
      <label class="shell-field-label">代理</label>
      <select v-model="editor.proxyMode" data-testid="identity-proxy-mode" class="shell-field">
        <option value="system">跟随系统</option>
        <option value="direct">直连</option>
        <option value="inherit">跟随软件默认</option>
        <option value="profile">选择已有配置</option>
        <option value="fixed_servers">固定代理</option>
      </select>
      <select
        v-if="editor.proxyMode === 'profile'"
        v-model="editor.proxyProfileId"
        data-testid="identity-proxy-profile"
        class="shell-field"
      >
        <option value="" disabled>选择配置</option>
        <option v-for="profile in editorProfiles" :key="profile.id" :value="profile.id">
          {{ profile.name }}（{{ profile.protocol }}://{{ profile.host }}:{{ profile.port }}）
        </option>
      </select>
      <p v-if="editor.proxyMode === 'profile' && editorProfiles.length === 0" class="mb-3 text-xs text-text-muted">
        暂无可用配置，请在「设置 › 身份与网络」中添加。
      </p>
      <details class="mb-3" :open="advancedOpen" @toggle="onAdvancedToggle">
        <summary class="cursor-pointer text-xs text-text-secondary">高级</summary>
        <p class="mt-2 text-2xs text-warning">固定代理规则不得包含账密。</p>
        <label class="shell-field-label mt-2">固定代理规则</label>
        <input
          v-model="editor.proxyRules"
          data-testid="identity-proxy-rules"
          class="shell-field"
          placeholder="http=127.0.0.1:7890;https=127.0.0.1:7890"
        />
        <input v-model="editor.proxyBypass" class="shell-field" placeholder="绕过列表，如 localhost,127.0.0.1" />
        <label class="shell-field-label">User-Agent（可选）</label>
        <input
          v-model="editor.userAgent"
          data-testid="identity-user-agent"
          class="shell-field"
          placeholder="默认 Chromium UA"
        />
      </details>
      <div class="mt-4 flex justify-end gap-2">
        <button class="shell-btn" @click="closeIdentityEditor">取消</button>
        <button class="shell-btn-primary" data-testid="identity-save" @click="onSave">保存</button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import type { SurfaceSpec } from '@ginko/desktop-contracts'
import { cn } from '../../cn'
import { identityClass, identityColorLabel } from '../../identity'
import { onImeSafeEnter } from '../../ime'
import { useIdentities } from '../../composables/useIdentities'
import { identityEditorOf } from '../../surfaces'
import { useShellStore } from '../../store'

const props = defineProps<{ surface: SurfaceSpec }>()
const store = useShellStore()
const {
  editor,
  editorProfiles,
  colorTokens,
  submitIdentityEditor,
  closeIdentityEditor,
  applySessionToEditor,
  resetCreateEditor,
  loadEditorProfiles,
} = useIdentities()
const editorState = computed(() => identityEditorOf([props.surface]))
const editorMode = computed(() => editorState.value?.mode ?? 'create')
const advancedOpen = ref(false)
const nameInput = ref<HTMLInputElement | null>(null)

function onAdvancedToggle(event: Event): void {
  const target = event.currentTarget
  if (target instanceof HTMLDetailsElement) advancedOpen.value = target.open
}

function onSave(): void {
  // executeJavaScript 改 value 后 v-model 可能尚未写入草稿；保存以输入框可见值为准。
  const typed = nameInput.value?.value
  if (typed !== undefined) editor.name = typed
  void submitIdentityEditor()
}

onMounted(() => {
  void loadEditorProfiles()
})

watch(
  () => editor.showAdvanced,
  (open) => {
    advancedOpen.value = open
  },
)

watch(
  () => editor.proxyMode,
  (mode) => {
    if (mode === 'fixed_servers') advancedOpen.value = true
  },
)

// 只观察 mode 字符串。数组依赖每次投影都是新引用，会把正在填的名称清掉。
watch(
  () => editorState.value?.mode ?? '',
  (mode, previous) => {
    if (mode === 'edit') {
      const sessionId = editorState.value?.sessionId
      if (sessionId !== undefined) {
        const target = store.sessions.find((session) => session.id === sessionId)
        if (target !== undefined) applySessionToEditor(target)
      }
      advancedOpen.value = editor.showAdvanced
      return
    }
    if (mode === 'create' && previous !== 'create') {
      resetCreateEditor(store.sessions.length)
      advancedOpen.value = false
    }
  },
  { immediate: true },
)
</script>
