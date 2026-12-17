<!-- 安装 / 升级权限 Diff 确认弹层（`decisions/0064`：机械生成权限变更摘要，禁止静默安装与静默热更）。 -->
<template>
  <div
    v-if="preview !== null"
    data-testid="package-install-dialog"
    class="shell-modal-scrim fixed inset-0 z-50 flex items-center justify-center p-4"
    @click.self="emit('close')"
  >
    <div
      class="flex max-h-[85vh] w-full max-w-[540px] flex-col overflow-hidden rounded-xl border border-border-subtle bg-card shadow-xl"
    >
      <header class="flex items-center justify-between gap-3 border-b border-border-subtle px-5 py-3.5">
        <div class="flex min-w-0 items-center gap-3">
          <span
            :class="
              cn(
                'package-badge flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-sm font-bold',
                packageAccentBadgeClass(preview.display.accent),
              )
            "
          >
            {{ preview.display.shortBadge }}
          </span>
          <div class="min-w-0">
            <h3 class="truncate text-base font-semibold text-text-primary">
              {{ preview.currentVersion ? `升级「${preview.display.name}」` : `安装「${preview.display.name}」` }}
            </h3>
            <p class="mt-0.5 font-mono text-2xs text-text-muted">
              <template v-if="preview.currentVersion">
                {{ preview.currentVersion }} → {{ preview.targetVersion }}
              </template>
              <template v-else>{{ preview.packageId }}@{{ preview.targetVersion }}</template>
              · {{ formatBytes(preview.sizeBytes) }}
            </p>
          </div>
        </div>
        <button type="button" class="shell-btn-ghost" :disabled="submitting" @click="emit('close')">✕</button>
      </header>

      <div class="flex flex-1 flex-col gap-3.5 overflow-y-auto px-5 py-4 text-xs">
        <div
          v-if="!preview.compatible"
          data-testid="package-incompatible-banner"
          class="rounded-lg border border-danger/40 bg-danger/10 px-3 py-2.5 text-danger"
        >
          当前浏览器版本（{{ preview.appVersion }}）不满足该插件要求（需 Ginko ≥
          {{ preview.minAppVersion }}），请先升级浏览器。
        </div>

        <div class="rounded-lg bg-well px-3.5 py-2.5">
          <div class="font-medium text-text-primary">更新说明</div>
          <p class="mt-1 whitespace-pre-wrap text-text-secondary">
            {{ preview.changelog || '官方签名正式版本' }}
          </p>
        </div>

        <div class="rounded-lg border border-border-subtle px-3.5 py-3">
          <div class="flex items-center justify-between gap-2">
            <span class="font-medium text-text-primary">权限与能力边界</span>
            <span
              v-if="!preview.diff.isFirstInstall && !preview.diff.hasRiskExpansion"
              data-testid="package-diff-safe"
              class="rounded-full bg-success/15 px-2 py-0.5 text-2xs font-medium text-success"
            >
              无新增权限，仅适配与修复
            </span>
            <span
              v-else-if="preview.diff.hasRiskExpansion"
              data-testid="package-diff-risk"
              class="rounded-full bg-warning/15 px-2 py-0.5 text-2xs font-medium text-warning-ink"
            >
              {{ preview.diff.isFirstInstall ? '首次声明权限' : '包含新增权限' }}
            </span>
          </div>

          <div v-if="preview.diff.addedOrigins.length > 0" class="mt-2.5">
            <div class="text-2xs font-medium text-text-muted">
              {{ preview.diff.isFirstInstall ? '允许访问的平台站点' : '新增平台站点' }}
            </div>
            <ul class="mt-1 flex flex-wrap gap-1.5">
              <li
                v-for="origin in preview.diff.addedOrigins"
                :key="origin"
                class="rounded bg-well px-2 py-0.5 font-mono text-2xs text-text-primary"
              >
                + {{ origin }}
              </li>
            </ul>
          </div>

          <div v-if="preview.diff.addedPermissions.length > 0" class="mt-2.5">
            <div class="text-2xs font-medium text-text-muted">
              {{ preview.diff.isFirstInstall ? '声明的页外驱动器权限' : '新增驱动器权限' }}
            </div>
            <ul class="mt-1 flex flex-wrap gap-1.5">
              <li
                v-for="perm in preview.diff.addedPermissions"
                :key="perm"
                class="rounded bg-warning/15 px-2 py-0.5 font-mono text-2xs text-warning-ink"
              >
                + {{ perm }}
              </li>
            </ul>
          </div>

          <div v-if="preview.diff.addedWriteActions.length > 0" class="mt-2.5">
            <div class="text-2xs font-medium text-danger">新增结构化写动作（执行时仍需 Grant 与确认卡）</div>
            <ul class="mt-1 flex flex-wrap gap-1.5">
              <li
                v-for="act in preview.diff.addedWriteActions"
                :key="act"
                class="rounded bg-danger/10 px-2 py-0.5 font-mono text-2xs text-danger"
              >
                + {{ act }}
              </li>
            </ul>
          </div>

          <div v-if="preview.diff.hasAdapterJsChange" class="mt-2.5 rounded bg-danger/10 px-2.5 py-1.5 text-danger">
            注意：该版本包含或变更了 main world 加解密适配器（adapter.js）。
          </div>

          <div class="mt-2.5 border-t border-border-subtle pt-2 font-mono text-2xs text-text-muted">
            Ed25519 官方签名已验 · dirSha256: {{ preview.dirSha256.slice(0, 16) }}…
          </div>
        </div>
      </div>

      <footer class="flex items-center justify-between gap-3 border-t border-border-subtle px-5 py-3">
        <span class="text-2xs text-text-muted">
          {{ preview.currentVersion ? '升级保留旧版本，可随时一键回退' : '安装后默认不启动，可在已安装列表手动开启' }}
        </span>
        <div class="flex shrink-0 items-center gap-2">
          <button type="button" class="shell-btn" :disabled="submitting" @click="emit('close')">取消</button>
          <button
            type="button"
            data-testid="package-install-confirm"
            class="shell-btn-primary"
            :disabled="!preview.compatible || submitting"
            @click="emit('confirm')"
          >
            {{ submitting ? '处理中…' : preview.currentVersion ? '确认升级' : '确认安装' }}
          </button>
        </div>
      </footer>
    </div>
  </div>
</template>

<script setup lang="ts">
import { packageAccentBadgeClass, type PackageInstallPreview } from '@ginko/contracts'
import { cn } from '../../../cn'

defineProps<{
  preview: PackageInstallPreview | null
  submitting: boolean
}>()

const emit = defineEmits<{
  close: []
  confirm: []
}>()

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}
</script>
