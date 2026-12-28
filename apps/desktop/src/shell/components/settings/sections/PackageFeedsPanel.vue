<!-- 多签名订阅源管理卡片（`specs/0033` §2.1）：官方公开/私有源 + 自定义公钥源 CRUD，Token 仅单向提交永不回显。 -->
<template>
  <section class="shell-settings-card" data-testid="package-feeds-panel">
    <div class="shell-settings-card-header flex-wrap gap-3">
      <div class="min-w-0">
        <div class="flex items-center gap-2">
          <h3 class="text-sm font-semibold text-text-primary">多签名订阅源</h3>
          <span class="rounded bg-well px-1.5 py-0.5 font-mono text-2xs text-text-muted">{{ feeds.length }}</span>
        </div>
        <p class="mt-0.5 text-2xs text-text-muted">
          所有源强制 Ed25519 验签与单调 seq 防回滚；自定义源与官方目录严格隔离，无法覆写官方包。
        </p>
      </div>

      <div class="flex shrink-0 items-center gap-2">
        <button
          type="button"
          data-testid="feed-add-open"
          class="shell-btn !h-[28px] !border-accent !text-accent"
          :disabled="feedPending"
          @click="openCreateForm('official')"
        >
          添加订阅源
        </button>
      </div>
    </div>

    <div v-if="feedError" data-testid="feed-error-banner" class="shell-settings-row text-xs text-danger">
      {{ feedError }}
    </div>

    <!-- 内联新建 / 编辑订阅源表单 -->
    <div
      v-if="editorMode !== null"
      data-testid="feed-editor-form"
      class="border-b border-border-subtle bg-well/45 px-4.5 py-3.5"
    >
      <div class="mb-3 flex items-center justify-between gap-2">
        <div class="text-xs font-semibold text-text-primary">
          {{
            editorMode === 'create'
              ? '添加订阅源'
              : editingBuiltin
                ? '编辑官方公开源地址'
                : `编辑订阅源「${formName || editingFeedId}」`
          }}
        </div>
        <button type="button" class="shell-btn-ghost !h-[24px] !px-2 text-2xs" @click="closeForm">收起</button>
      </div>

      <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        <div>
          <label class="shell-field-label" for="pkg-feed-name">显示名称</label>
          <input
            id="pkg-feed-name"
            v-model="formName"
            type="text"
            data-testid="feed-form-name"
            class="shell-field !mb-0 !h-[32px] !text-xs"
            placeholder="例如：团队私有源"
            :disabled="editingBuiltin"
          />
        </div>

        <div>
          <label class="shell-field-label" for="pkg-feed-url">订阅源根地址（registry URL）</label>
          <input
            id="pkg-feed-url"
            v-model="formUrl"
            type="url"
            data-testid="feed-form-url"
            class="shell-field !mb-0 !h-[32px] font-mono !text-xs"
            placeholder="https://example.com/store/v1"
          />
        </div>
      </div>

      <template v-if="!editingBuiltin">
        <div class="mt-3">
          <div class="shell-field-label">签名信任模式</div>
          <div class="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <button
              type="button"
              data-testid="feed-form-trust-official"
              :class="
                cn(
                  'rounded-lg border px-2.5 py-2 text-left transition-colors',
                  formTrustMode === 'official'
                    ? 'border-accent bg-card text-text-primary'
                    : 'border-border-subtle bg-card/60 text-text-secondary hover:bg-card',
                )
              "
              @click="formTrustMode = 'official'"
            >
              <div class="flex items-center gap-1.5 text-xs font-medium text-text-primary">
                <span>官方信任根</span>
                <span class="rounded bg-success/15 px-1.5 py-0.5 text-2xs text-success">官方验签</span>
              </div>
              <div class="mt-0.5 text-2xs text-text-muted">
                使用内置官方公钥验签（适合官方私有订阅源，可解锁同作者私有橱窗）
              </div>
            </button>

            <button
              type="button"
              data-testid="feed-form-trust-custom"
              :class="
                cn(
                  'rounded-lg border px-2.5 py-2 text-left transition-colors',
                  formTrustMode === 'custom-key'
                    ? 'border-warning bg-card text-text-primary'
                    : 'border-border-subtle bg-card/60 text-text-secondary hover:bg-card',
                )
              "
              @click="formTrustMode = 'custom-key'"
            >
              <div class="flex items-center gap-1.5 text-xs font-medium text-text-primary">
                <span>自定义公钥</span>
                <span class="rounded bg-warning/15 px-1.5 py-0.5 text-2xs text-warning-ink">自定义源</span>
              </div>
              <div class="mt-0.5 text-2xs text-text-muted">
                需指定该源专属 Ed25519 公钥；禁止复用官方 keyId 或覆写官方包
              </div>
            </button>
          </div>
        </div>

        <div
          v-if="formTrustMode === 'custom-key'"
          data-testid="feed-form-custom-key-fields"
          class="mt-3 space-y-2 rounded-lg border border-warning/40 bg-warning/10 p-3"
        >
          <p class="text-2xs text-warning-ink">
            自定义源插件将标注「自定义源」警示，仍强制校验 Ed25519 签名、双哈希与单调 seq，且禁止劫持官方包。
          </p>
          <div>
            <label class="shell-field-label" for="pkg-feed-key-id">公钥 ID（keyId）</label>
            <input
              id="pkg-feed-key-id"
              v-model="formKeyId"
              type="text"
              data-testid="feed-form-key-id"
              class="shell-field !mb-0 !h-[32px] font-mono !text-xs"
              placeholder="例如：community-key-2026"
            />
          </div>
          <div>
            <label class="shell-field-label" for="pkg-feed-public-key">Ed25519 公钥（PEM）</label>
            <textarea
              id="pkg-feed-public-key"
              v-model="formPublicKeyPem"
              data-testid="feed-form-public-key"
              class="shell-field shell-textarea-autogrow !mb-0 py-1.5 font-mono !text-2xs"
              placeholder="-----BEGIN PUBLIC KEY-----&#10;...&#10;-----END PUBLIC KEY-----"
            />
          </div>
        </div>

        <div class="mt-3">
          <div class="flex items-center justify-between gap-2">
            <label class="shell-field-label !mb-0" for="pkg-feed-token">访问令牌（可选 Bearer Token）</label>
            <span
              v-if="editorMode === 'edit' && editingHasAuthToken"
              data-testid="feed-form-token-configured"
              class="rounded-full bg-accent/15 px-2 py-0.5 text-2xs font-medium text-accent"
            >
              已配置令牌
            </span>
          </div>
          <input
            id="pkg-feed-token"
            v-model="formAuthToken"
            type="password"
            autocomplete="off"
            data-testid="feed-form-token"
            class="shell-field mt-1 !mb-0 !h-[32px] font-mono !text-xs"
            :disabled="formClearToken"
            :placeholder="
              editorMode === 'edit' && editingHasAuthToken
                ? '留空保持已保存令牌不变，输入新令牌将覆盖（永不回显）'
                : '留空表示公开访问；填写后经系统钥匙串加密保存，永不回显'
            "
          />
          <label
            v-if="editorMode === 'edit' && editingHasAuthToken"
            class="mt-1.5 inline-flex items-center gap-1.5 text-2xs text-text-secondary"
          >
            <input
              v-model="formClearToken"
              type="checkbox"
              data-testid="feed-form-clear-token"
              @change="onClearTokenToggle"
            />
            <span>清除已保存的访问令牌</span>
          </label>
        </div>
      </template>

      <p
        v-if="formValidationError"
        data-testid="feed-form-validation-error"
        class="mt-2.5 text-2xs font-medium text-danger"
      >
        {{ formValidationError }}
      </p>

      <div class="mt-3 flex items-center justify-end gap-2">
        <button
          type="button"
          data-testid="feed-form-cancel"
          class="shell-btn !h-[28px]"
          :disabled="feedPending"
          @click="closeForm"
        >
          取消
        </button>
        <button
          type="button"
          data-testid="feed-form-submit"
          class="shell-btn-primary !h-[28px]"
          :disabled="feedPending"
          @click="submitForm"
        >
          {{ feedPending ? '保存中…' : editorMode === 'create' ? '确认添加' : '保存修改' }}
        </button>
      </div>
    </div>

    <!-- 订阅源列表 -->
    <div v-if="feeds.length === 0" class="shell-settings-row py-5 text-xs text-text-muted">
      {{ feedsLoading ? '正在加载订阅源配置…' : '暂无已配置订阅源。' }}
    </div>

    <div v-else>
      <div
        v-for="feed in feeds"
        :key="feed.id"
        data-testid="feed-row"
        :data-feed-id="feed.id"
        class="shell-settings-row flex-wrap gap-3"
      >
        <div class="min-w-0 flex-1">
          <div class="flex flex-wrap items-center gap-2">
            <span class="text-sm font-medium text-text-primary">{{ feed.name }}</span>
            <span class="rounded bg-well px-1.5 py-0.5 font-mono text-2xs text-text-muted">{{ feed.id }}</span>
            <span
              v-if="isBuiltinOfficialFeed(feed)"
              data-testid="feed-builtin-badge"
              class="rounded bg-well px-1.5 py-0.5 text-2xs text-text-secondary"
            >
              内置
            </span>
            <span
              v-if="isCustomKeyTrust(feed.trustMode)"
              data-testid="feed-trust-custom"
              class="rounded-full bg-warning/15 px-2 py-0.5 text-2xs font-medium text-warning-ink"
            >
              自定义源
            </span>
            <span
              v-else
              data-testid="feed-trust-official"
              class="rounded-full bg-success/15 px-2 py-0.5 text-2xs font-medium text-success"
            >
              官方信任根
            </span>
            <span
              v-if="feed.hasAuthToken"
              data-testid="feed-has-token"
              class="rounded-full bg-accent/15 px-2 py-0.5 text-2xs font-medium text-accent"
            >
              已配置令牌
            </span>
            <span v-if="!feed.enabled" class="rounded-full bg-well px-2 py-0.5 text-2xs text-text-muted">已停用</span>
          </div>

          <p class="mt-0.5 break-all font-mono text-2xs text-text-secondary">{{ feed.url }}</p>

          <div class="mt-1 flex flex-wrap items-center gap-2 text-2xs text-text-muted">
            <span v-if="isCustomKeyTrust(feed.trustMode) && feed.customTrustRoot?.keyId" class="font-mono">
              公钥：{{ feed.customTrustRoot.keyId }}
            </span>
            <template v-if="findFeedStatus(feed.id)">
              <span v-if="findFeedStatus(feed.id)?.status === 'ready'" class="text-success">
                已同步<template v-if="findFeedStatus(feed.id)?.catalogSeq !== undefined">
                  · seq #{{ findFeedStatus(feed.id)?.catalogSeq }}
                </template>
              </span>
              <span v-else-if="findFeedStatus(feed.id)?.status === 'loading'">同步中…</span>
              <span v-else-if="findFeedStatus(feed.id)?.status === 'error'" class="text-danger">
                {{ findFeedStatus(feed.id)?.errorMessage || '拉取失败' }}
              </span>
            </template>
          </div>
        </div>

        <div class="flex shrink-0 flex-wrap items-center gap-1.5">
          <button
            type="button"
            :data-testid="`feed-refresh-${feed.id}`"
            class="shell-btn !h-[28px]"
            :disabled="!feed.enabled || storeRefreshing || feedPending"
            @click="refreshStore(true, feed.id)"
          >
            {{ storeRefreshing && refreshingFeedId === feed.id ? '同步中…' : '刷新' }}
          </button>
          <button
            type="button"
            :data-testid="`feed-edit-${feed.id}`"
            class="shell-btn !h-[28px]"
            :disabled="feedPending"
            @click="openEditForm(feed)"
          >
            编辑
          </button>
          <button
            v-if="isBuiltinOfficialFeed(feed)"
            type="button"
            data-testid="feed-reset-official"
            class="shell-btn !h-[28px]"
            :disabled="feedPending"
            @click="resetOfficialFeed"
          >
            重置默认
          </button>
          <template v-else>
            <button
              type="button"
              :data-testid="`feed-toggle-${feed.id}`"
              class="shell-btn !h-[28px]"
              :disabled="feedPending"
              @click="toggleFeed(feed)"
            >
              {{ feed.enabled ? '停用' : '启用' }}
            </button>
            <button
              type="button"
              :data-testid="`feed-remove-${feed.id}`"
              class="shell-btn !h-[28px] text-text-muted hover:!text-danger"
              :disabled="feedPending"
              @click="removeFeed(feed.id)"
            >
              移除
            </button>
          </template>
        </div>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'
import type { PackageFeedConfig, PackageFeedTrustMode } from '@ginko/desktop-contracts'
import { cn } from '../../../cn'
import { isBuiltinOfficialFeed, isCustomKeyTrust } from '../../../composables/packageDisplay'
import { usePackages } from '../../../composables/usePackages'

const {
  feeds,
  feedsLoading,
  feedPending,
  feedError,
  storeRefreshing,
  refreshingFeedId,
  findFeedStatus,
  addFeed,
  updateFeed,
  removeFeed,
  resetOfficialFeed,
  refreshStore,
} = usePackages()

const editorMode = ref<'create' | 'edit' | null>(null)
const editingFeedId = ref<string | null>(null)
const editingBuiltin = ref(false)
const editingHasAuthToken = ref(false)

const formName = ref('')
const formUrl = ref('')
const formTrustMode = ref<PackageFeedTrustMode>('official')
const formKeyId = ref('')
const formPublicKeyPem = ref('')
const formAuthToken = ref('')
const formClearToken = ref(false)
const formValidationError = ref('')

function clearSensitiveInputs(): void {
  formAuthToken.value = ''
  formClearToken.value = false
}

function openCreateForm(defaultTrustMode: PackageFeedTrustMode = 'official'): void {
  clearSensitiveInputs()
  editorMode.value = 'create'
  editingFeedId.value = null
  editingBuiltin.value = false
  editingHasAuthToken.value = false
  formName.value = ''
  formUrl.value = ''
  formTrustMode.value = defaultTrustMode
  formKeyId.value = ''
  formPublicKeyPem.value = ''
  formValidationError.value = ''
}

function openEditForm(feed: PackageFeedConfig): void {
  clearSensitiveInputs()
  editorMode.value = 'edit'
  editingFeedId.value = feed.id
  editingBuiltin.value = isBuiltinOfficialFeed(feed)
  editingHasAuthToken.value = feed.hasAuthToken === true
  formName.value = feed.name
  formUrl.value = feed.url
  formTrustMode.value = feed.trustMode
  formKeyId.value = feed.customTrustRoot?.keyId ?? ''
  formPublicKeyPem.value = feed.customTrustRoot?.publicKeyPem ?? ''
  formValidationError.value = ''
}

function closeForm(): void {
  clearSensitiveInputs()
  editorMode.value = null
  editingFeedId.value = null
  editingBuiltin.value = false
  editingHasAuthToken.value = false
  formValidationError.value = ''
}

function onClearTokenToggle(): void {
  if (formClearToken.value) {
    formAuthToken.value = ''
  }
}

async function toggleFeed(feed: PackageFeedConfig): Promise<void> {
  await updateFeed(feed.id, { enabled: !feed.enabled })
}

async function submitForm(): Promise<void> {
  formValidationError.value = ''
  const name = formName.value.trim()
  const url = formUrl.value.trim()
  if (!editingBuiltin.value && name === '') {
    formValidationError.value = '请填写订阅源显示名称。'
    return
  }
  if (url === '') {
    formValidationError.value = '请填写订阅源根地址（URL）。'
    return
  }
  if (!editingBuiltin.value && formTrustMode.value === 'custom-key') {
    if (formKeyId.value.trim() === '' || formPublicKeyPem.value.trim() === '') {
      formValidationError.value = '自定义源必须同时填写公钥 ID（keyId）与 Ed25519 公钥 PEM。'
      return
    }
  }

  const submittedToken = formAuthToken.value.trim()

  if (editorMode.value === 'create') {
    const created = await addFeed({
      name,
      url,
      trustMode: formTrustMode.value,
      ...(formTrustMode.value === 'custom-key'
        ? {
            customTrustRoot: {
              keyId: formKeyId.value.trim(),
              publicKeyPem: formPublicKeyPem.value.trim(),
            },
          }
        : {}),
      ...(submittedToken !== '' ? { authToken: submittedToken } : {}),
    })
    clearSensitiveInputs()
    if (created !== null) {
      closeForm()
    }
    return
  }

  if (editorMode.value === 'edit' && editingFeedId.value !== null) {
    const patch = editingBuiltin.value
      ? { url }
      : {
          name,
          url,
          trustMode: formTrustMode.value,
          customTrustRoot:
            formTrustMode.value === 'custom-key'
              ? {
                  keyId: formKeyId.value.trim(),
                  publicKeyPem: formPublicKeyPem.value.trim(),
                }
              : null,
          ...(formClearToken.value ? { authToken: null } : submittedToken !== '' ? { authToken: submittedToken } : {}),
        }
    const updated = await updateFeed(editingFeedId.value, patch)
    clearSensitiveInputs()
    if (updated !== null) {
      closeForm()
    }
  }
}

onBeforeUnmount(() => {
  clearSensitiveInputs()
})

defineExpose({ openCreateForm })
</script>
