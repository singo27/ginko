<!--
  安装 / 升级权限 Diff 确认弹层（Layer 4 `package-install` modal，`decisions/0064`、`specs/0033`）：
  - 机械生成权限变更摘要（含多源归属、作者信息与跨包伴生协议 Diff），禁止静默安装与静默热更；
  - 挂载于 `OverlayApp.vue`，复用 Layer 4 模态焦点陷阱、Esc 关闭与 backdrop 纪律，
    不再阻塞或误触底层 `SettingsWorkspace` 的 Esc 退出。
-->
<template>
  <div class="shell-overlay" data-testid="package-install-dialog" @mousedown.self="onBackdrop">
    <div
      class="shell-modal flex max-h-[85vh] w-[540px] max-w-[92vw] flex-col overflow-hidden !p-0"
      role="dialog"
      aria-modal="true"
      :aria-labelledby="titleId"
      tabindex="-1"
    >
      <header class="flex items-center justify-between gap-3 border-b border-border-subtle px-5 py-3.5">
        <div class="flex min-w-0 items-center gap-3">
          <span
            v-if="preview !== null"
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
            <div class="flex flex-wrap items-center gap-2">
              <h3 :id="titleId" class="truncate text-base font-semibold text-text-primary">
                <template v-if="preview !== null">
                  {{ preview.currentVersion ? `升级「${preview.display.name}」` : `安装「${preview.display.name}」` }}
                </template>
                <template v-else>
                  {{ loading ? '正在读取权限摘要…' : `安装「${surfaceProps.packageId}」` }}
                </template>
              </h3>
              <span
                v-if="preview !== null && isCustomKeySource"
                data-testid="package-install-custom-badge"
                class="rounded-full bg-warning/15 px-2 py-0.5 text-2xs font-medium text-warning-ink"
              >
                自定义源
              </span>
            </div>
            <p v-if="preview !== null" class="mt-0.5 font-mono text-2xs text-text-muted">
              <template v-if="preview.currentVersion">
                {{ preview.currentVersion }} → {{ preview.targetVersion }}
              </template>
              <template v-else>{{ preview.packageId }}@{{ preview.targetVersion }}</template>
              · {{ formatBytes(preview.sizeBytes) }}
              <template v-if="sourceFeedLabel"> · 源：{{ sourceFeedLabel }}</template>
            </p>
          </div>
        </div>
        <button
          type="button"
          class="shell-nav-btn"
          data-testid="package-install-close"
          title="关闭（Esc）"
          aria-label="关闭安装确认"
          :disabled="submitting"
          @click="close"
        >
          ×
        </button>
      </header>

      <div class="flex flex-1 flex-col gap-3.5 overflow-y-auto px-5 py-4 text-xs">
        <p v-if="loading && preview === null" class="py-6 text-center text-xs text-text-muted">
          正在校验签名与权限变更摘要…
        </p>

        <div
          v-else-if="preview === null"
          data-testid="package-install-error"
          class="rounded-lg border border-danger/40 bg-danger/10 px-3 py-2.5 text-danger"
        >
          {{ loadError || '无法加载该平台包的权限摘要，请关闭后重试。' }}
        </div>

        <template v-else>
          <div
            v-if="!preview.compatible"
            data-testid="package-incompatible-banner"
            class="rounded-lg border border-danger/40 bg-danger/10 px-3 py-2.5 text-danger"
          >
            当前浏览器版本（{{ preview.appVersion }}）不满足该插件要求（需 Ginko ≥
            {{ preview.minAppVersion }}），请先升级浏览器。
          </div>

          <div
            v-if="isCustomKeySource"
            data-testid="package-custom-feed-warning"
            class="rounded-lg border border-warning/40 bg-warning/10 px-3 py-2.5 text-warning-ink"
          >
            <div class="font-medium">自定义源提示</div>
            <p class="mt-0.5 text-2xs">
              该包来自自定义订阅源（{{ sourceFeedLabel || preview.feedId || 'custom-key' }}），由用户配置的自定义
              Ed25519 公钥验签而非内置官方信任根签发，请仔细核对来源与权限。
            </p>
          </div>

          <div
            v-if="preview.author"
            data-testid="package-install-author"
            class="rounded-lg bg-well px-3.5 py-2.5 text-2xs text-text-secondary"
          >
            <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span class="font-medium text-text-primary">作者</span>
              <a
                v-if="authorHref?.isHttp"
                :href="authorHref.href"
                target="_blank"
                rel="noopener noreferrer"
                class="text-accent hover:underline"
                @click.prevent="openExternalUrl(authorHref.href)"
              >
                {{ preview.author.name }}
              </a>
              <a v-else-if="authorHref" :href="authorHref.href" class="text-accent hover:underline">
                {{ preview.author.name }}
              </a>
              <span v-else class="text-text-primary">{{ preview.author.name }}</span>
              <span class="font-mono text-text-muted">({{ preview.author.id }})</span>
            </div>
            <div v-if="authorContact" class="mt-1 text-text-muted">
              联系方式：
              <a
                v-if="authorContact.href && authorContact.isHttp"
                :href="authorContact.href"
                target="_blank"
                rel="noopener noreferrer"
                class="text-accent hover:underline"
                @click.prevent="openExternalUrl(authorContact.href)"
              >
                {{ authorContact.text }}
              </a>
              <a v-else-if="authorContact.href" :href="authorContact.href" class="text-accent hover:underline">
                {{ authorContact.text }}
              </a>
              <span v-else>{{ authorContact.text }}</span>
            </div>
          </div>

          <div class="rounded-lg bg-well px-3.5 py-2.5">
            <div class="font-medium text-text-primary">更新说明</div>
            <p class="mt-1 whitespace-pre-wrap text-text-secondary">
              {{ preview.changelog || (isCustomKeySource ? '自定义源签名版本' : '官方签名正式版本') }}
            </p>
          </div>

          <div
            :class="
              cn(
                'rounded-lg border px-3.5 py-3',
                preview.diff.hasRiskExpansion ? 'border-warning/50' : 'border-border-subtle',
              )
            "
          >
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
                {{ preview.diff.isFirstInstall ? '首次声明权限' : '权限扩张 · 包含新增权限' }}
              </span>
            </div>

            <div
              v-if="preview.diff.hasRiskExpansion && !preview.diff.isFirstInstall"
              data-testid="package-risk-expansion-banner"
              class="mt-2 rounded bg-warning/10 px-2.5 py-1.5 text-2xs text-warning-ink"
            >
              该升级版本新增了权限、站点或跨包访问范围，请逐项核对确认后再升级。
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

            <div v-if="addedDownloadHosts.length > 0" class="mt-2.5">
              <div class="text-2xs font-medium text-text-muted">
                {{ preview.diff.isFirstInstall ? '声明的下载白名单域名' : '新增下载白名单域名' }}
              </div>
              <ul class="mt-1 flex flex-wrap gap-1.5">
                <li
                  v-for="host in addedDownloadHosts"
                  :key="host"
                  class="rounded bg-well px-2 py-0.5 font-mono text-2xs text-text-primary"
                >
                  + {{ host }}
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

            <!-- 跨包伴生协议权限摘要与升级 Diff（`specs/0033` §3.1） -->
            <div
              v-if="hasPeerPermissions"
              data-testid="package-peer-permissions"
              class="mt-2.5 rounded-lg border border-warning/35 bg-warning/5 px-2.5 py-2"
            >
              <div class="flex flex-wrap items-center justify-between gap-1.5">
                <span class="text-2xs font-semibold text-warning-ink">跨包伴生协议权限</span>
                <span
                  v-if="peerAccessTarget"
                  data-testid="package-peer-target"
                  class="rounded bg-well px-1.5 py-0.5 font-mono text-2xs text-text-primary"
                >
                  目标包：{{ peerAccessTarget }}
                </span>
              </div>

              <div v-if="displayAddedPeerTools.length > 0" class="mt-2" data-testid="package-peer-added-tools">
                <div class="text-2xs font-medium text-text-muted">
                  {{ preview.diff.isFirstInstall ? '声明调用的跨包工具' : '新增跨包调用工具' }}
                </div>
                <ul class="mt-1 flex flex-wrap gap-1.5">
                  <li
                    v-for="tool in displayAddedPeerTools"
                    :key="tool"
                    class="rounded bg-warning/15 px-2 py-0.5 font-mono text-2xs text-warning-ink"
                  >
                    + {{ tool }}
                  </li>
                </ul>
              </div>

              <div v-if="removedPeerTools.length > 0" class="mt-2" data-testid="package-peer-removed-tools">
                <div class="text-2xs font-medium text-text-muted">移除的跨包调用工具</div>
                <ul class="mt-1 flex flex-wrap gap-1.5">
                  <li
                    v-for="tool in removedPeerTools"
                    :key="tool"
                    class="rounded bg-well px-2 py-0.5 font-mono text-2xs text-text-muted line-through"
                  >
                    - {{ tool }}
                  </li>
                </ul>
              </div>

              <div v-if="displayAddedPeerBindingScopes.length > 0" class="mt-2" data-testid="package-peer-added-scopes">
                <div class="text-2xs font-medium text-text-muted">
                  {{ preview.diff.isFirstInstall ? '声明共享的跨包绑定域' : '新增跨包共享绑定域' }}
                </div>
                <ul class="mt-1 flex flex-wrap gap-1.5">
                  <li
                    v-for="scope in displayAddedPeerBindingScopes"
                    :key="scope"
                    class="rounded bg-warning/15 px-2 py-0.5 font-mono text-2xs text-warning-ink"
                  >
                    + {{ scope }}
                  </li>
                </ul>
              </div>

              <div v-if="displayAddedPeerExports.length > 0" class="mt-2" data-testid="package-peer-added-exports">
                <div class="text-2xs font-medium text-text-muted">
                  {{ preview.diff.isFirstInstall ? '对外导出的跨包工具（peerExports）' : '新增对外导出跨包工具' }}
                </div>
                <ul class="mt-1 flex flex-wrap gap-1.5">
                  <li
                    v-for="tool in displayAddedPeerExports"
                    :key="tool"
                    class="rounded bg-warning/15 px-2 py-0.5 font-mono text-2xs text-warning-ink"
                  >
                    + {{ tool }}
                  </li>
                </ul>
              </div>
            </div>

            <div v-if="preview.diff.hasAdapterJsChange" class="mt-2.5 rounded bg-danger/10 px-2.5 py-1.5 text-danger">
              注意：该版本包含或变更了 main world 加解密适配器（adapter.js）。
            </div>

            <div class="mt-2.5 border-t border-border-subtle pt-2 font-mono text-2xs text-text-muted">
              {{ isCustomKeySource ? 'Ed25519 自定义源公钥已验' : 'Ed25519 官方签名已验' }}
              <template v-if="preview.feedId"> · {{ preview.feedId }}</template>
              · dirSha256: {{ preview.dirSha256.slice(0, 16) }}…
            </div>
          </div>
        </template>
      </div>

      <footer class="flex items-center justify-between gap-3 border-t border-border-subtle px-5 py-3">
        <span class="text-2xs text-text-muted">
          {{ preview?.currentVersion ? '升级保留旧版本，可随时一键回退' : '安装后默认不启动，可在已安装列表手动开启' }}
        </span>
        <div class="flex shrink-0 items-center gap-2">
          <button
            type="button"
            class="shell-btn"
            data-testid="package-install-cancel"
            :disabled="submitting"
            @click="close"
          >
            取消
          </button>
          <button
            type="button"
            data-testid="package-install-confirm"
            class="shell-btn-primary"
            :disabled="preview === null || !preview.compatible || submitting"
            @click="confirm"
          >
            {{ submitting ? '处理中…' : preview?.currentVersion ? '确认升级' : '确认安装' }}
          </button>
        </div>
      </footer>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import {
  packageAccentBadgeClass,
  type PackageInstallPreview,
  type PackageInstallProps,
  type StorePackageRiskSummary,
  type SurfaceSpec,
} from '@ginko/desktop-contracts'
import { cn } from '../../cn'
import {
  isCustomKeyTrust,
  resolveAuthorContact,
  resolveFeedDisplayName,
  safeAuthorHref,
  safeExternalHttpUrl,
} from '../../composables/packageDisplay'
import { useShellStore } from '../../store'

const props = defineProps<{ surface: SurfaceSpec }>()
const store = useShellStore()

const titleId = computed(() => `package-install-title-${props.surface.surfaceId}`)
const surfaceProps = computed<PackageInstallProps>(() => {
  if (props.surface.content.key === 'package-install') return props.surface.content.props
  return { packageId: '' }
})

const preview = ref<PackageInstallPreview | null>(surfaceProps.value.preview ?? null)
const loading = ref(false)
const loadError = ref('')
const submitting = ref(false)
let requestGen = 0

const isCustomKeySource = computed(() => isCustomKeyTrust(preview.value?.trustMode))

const sourceFeedLabel = computed(() => resolveFeedDisplayName(preview.value?.feedId, store.packageStore?.feeds ?? []))

const authorHref = computed(() => safeAuthorHref(preview.value?.author?.url))
const authorContact = computed(() => resolveAuthorContact(preview.value?.author?.contact))

const catalogRiskSummary = computed<StorePackageRiskSummary | undefined>(() => {
  const current = preview.value
  if (current === null) return undefined
  const entry = store.packageStore?.catalog?.packages.find((item) => item.id === current.packageId)
  const version = entry?.versions.find((ver) => ver.version === current.targetVersion) ?? entry?.versions[0]
  return version?.summary
})

const addedDownloadHosts = computed<readonly string[]>(() => preview.value?.diff.addedDownloadHosts ?? [])
const addedPeerTools = computed<readonly string[]>(() => preview.value?.diff.addedPeerTools ?? [])
const removedPeerTools = computed<readonly string[]>(() => preview.value?.diff.removedPeerTools ?? [])
const addedPeerBindingScopes = computed<readonly string[]>(() => preview.value?.diff.addedPeerBindingScopes ?? [])
const addedPeerExports = computed<readonly string[]>(() => preview.value?.diff.addedPeerExports ?? [])

const peerAccessTarget = computed<string | null>(() => {
  if (catalogRiskSummary.value?.peerAccessTarget) return catalogRiskSummary.value.peerAccessTarget
  const firstScoped = addedPeerTools.value[0] ?? addedPeerBindingScopes.value[0]
  if (firstScoped !== undefined) {
    const colon = firstScoped.indexOf(':')
    if (colon > 0) return firstScoped.slice(0, colon)
  }
  return null
})

const displayAddedPeerTools = computed<readonly string[]>(() => {
  if (addedPeerTools.value.length > 0) return addedPeerTools.value
  if (preview.value?.diff.isFirstInstall !== true) return []
  const summaryTools = catalogRiskSummary.value?.peerTools ?? []
  const target = catalogRiskSummary.value?.peerAccessTarget
  return target ? summaryTools.map((tool) => `${target}:${tool}`) : summaryTools
})

const displayAddedPeerBindingScopes = computed<readonly string[]>(() => {
  if (addedPeerBindingScopes.value.length > 0) return addedPeerBindingScopes.value
  if (preview.value?.diff.isFirstInstall !== true) return []
  const summaryScopes = catalogRiskSummary.value?.peerBindingScopes ?? []
  const target = catalogRiskSummary.value?.peerAccessTarget
  return target ? summaryScopes.map((scope) => `${target}:${scope}`) : summaryScopes
})

const displayAddedPeerExports = computed<readonly string[]>(() => {
  if (addedPeerExports.value.length > 0) return addedPeerExports.value
  if (preview.value?.diff.isFirstInstall !== true) return []
  return catalogRiskSummary.value?.peerExports ?? []
})

const hasPeerPermissions = computed(
  () =>
    peerAccessTarget.value !== null ||
    displayAddedPeerTools.value.length > 0 ||
    removedPeerTools.value.length > 0 ||
    displayAddedPeerBindingScopes.value.length > 0 ||
    displayAddedPeerExports.value.length > 0,
)

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

async function openExternalUrl(rawUrl: string): Promise<void> {
  const safeUrl = safeExternalHttpUrl(rawUrl)
  if (safeUrl === null) return
  await store.invoke('tab_open', { url: safeUrl, activate: true })
}

async function hydratePreview(): Promise<void> {
  const spec = surfaceProps.value
  loadError.value = ''
  if (spec.preview !== undefined) {
    preview.value = spec.preview
    loading.value = false
    return
  }
  if (spec.packageId === '') {
    preview.value = null
    loading.value = false
    return
  }
  const gen = ++requestGen
  loading.value = true
  preview.value = null
  try {
    const res = await store.previewPackageInstall(spec.packageId, spec.version)
    if (gen !== requestGen) return
    if (res !== null) {
      preview.value = res.preview
    } else {
      loadError.value = '获取安装预览失败，请检查网络或插件源配置。'
    }
  } finally {
    if (gen === requestGen) loading.value = false
  }
}

async function close(): Promise<void> {
  if (submitting.value) return
  await store.closeSurface(props.surface.surfaceId)
}

function onBackdrop(): void {
  if (submitting.value || props.surface.dismissal.outside !== 'close') return
  void close()
}

async function confirm(): Promise<void> {
  const current = preview.value
  if (current === null || !current.compatible || submitting.value) return
  submitting.value = true
  try {
    const isUpgrade = current.currentVersion !== undefined
    if (isUpgrade) {
      const res = await store.upgradePackage(current.packageId, current.targetVersion, current.dirSha256)
      if (res === null) return
      store.pushNotice('info', `已升级「${current.display.name}」至 ${current.targetVersion}（旧版保留可随时回退）`)
    } else {
      const res = await store.installPackage(current.packageId, current.targetVersion, current.dirSha256)
      if (res === null) return
      store.pushNotice('info', `已安装「${current.display.name}」${current.targetVersion}（请在已安装页按需启动）`)
    }
    await store.closeSurface(props.surface.surfaceId)
  } finally {
    submitting.value = false
  }
}

watch(
  () => [surfaceProps.value.packageId, surfaceProps.value.version ?? '', surfaceProps.value.preview?.dirSha256 ?? ''],
  () => {
    void hydratePreview()
  },
  { immediate: true },
)

onBeforeUnmount(() => {
  requestGen += 1
})
</script>
