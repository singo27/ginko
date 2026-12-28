<!-- 分栏：外观与搜索（三态主题视觉预览卡 / 6 档缩放分段胶囊 / 原生感拨杆 / 主页与默认搜索引擎）。 -->
<template>
  <!-- 1. 外观 -->
  <div class="shell-settings-group">
    <div class="shell-settings-section-title">
      <h2 class="shell-settings-group-title">外观</h2>
    </div>

    <section class="shell-settings-card">
      <div class="shell-settings-card-body">
        <div class="grid grid-cols-1 gap-3 sm:grid-cols-3" role="group" aria-label="主题偏好">
          <button
            v-for="option in themePreferenceOptions"
            :key="option.value"
            type="button"
            :class="cn('shell-theme-card', ui.themePreference === option.value && 'active')"
            :aria-pressed="ui.themePreference === option.value"
            :data-testid="`theme-preference-${option.value}`"
            @click="chooseThemePreference(option.value)"
          >
            <div :class="cn('shell-theme-preview', option.previewClass)" aria-hidden="true">
              <div class="shell-theme-preview-top flex h-3 items-center gap-1 px-2">
                <span class="h-1.5 w-1.5 rounded-full bg-danger/75" />
                <span class="h-1.5 w-1.5 rounded-full bg-warning/75" />
                <span class="h-1.5 w-1.5 rounded-full bg-success/75" />
                <span class="ml-1.5 h-1.5 w-8 rounded-sm bg-accent/65" />
              </div>
              <div class="flex h-[40px]">
                <div class="shell-theme-preview-side flex w-7 flex-col gap-1 p-1.5">
                  <span class="h-1.5 w-full rounded-sm bg-accent/55" />
                  <span class="h-1.5 w-3/4 rounded-sm bg-text-muted/35" />
                </div>
                <div class="flex flex-1 flex-col gap-1.5 p-2">
                  <div class="shell-theme-preview-card h-3 w-4/5 rounded" />
                  <div class="shell-theme-preview-card h-3 w-3/5 rounded" />
                </div>
              </div>
            </div>

            <div class="flex items-center justify-between gap-2">
              <span class="shell-settings-label">{{ option.label }}</span>
              <span
                :class="cn('shell-theme-check', ui.themePreference === option.value && 'active')"
                aria-hidden="true"
              >
                ✓
              </span>
            </div>
          </button>
        </div>
      </div>

      <div v-if="platform === 'macos'" class="shell-settings-row flex-wrap">
        <div class="min-w-[160px] flex-1">
          <div class="shell-settings-label">窗口透明度</div>
          <div class="shell-settings-hint">仅影响顶栏与侧栏</div>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <div class="shell-segmented" role="radiogroup" aria-label="窗口透明度档位" data-testid="shell-transparency">
            <button
              v-for="option in shellTransparencyOptions"
              :key="option.value"
              type="button"
              role="radio"
              :aria-checked="shellTransparency === option.value"
              :data-testid="`shell-transparency-${option.value}`"
              :class="cn('shell-segmented-item', shellTransparency === option.value && 'active')"
              @click="chooseShellTransparency(option.value)"
            >
              {{ option.label }}
            </button>
          </div>
        </div>
      </div>

      <div class="shell-settings-row flex-wrap">
        <div class="min-w-[160px] flex-1">
          <div class="shell-settings-label">界面缩放</div>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <div
            class="shell-segmented"
            role="radiogroup"
            aria-label="界面缩放比例"
            title="缩放壳层界面，网页缩放独立控制"
            data-testid="ui-scale"
          >
            <button
              v-for="step in uiScaleOptions"
              :key="step"
              type="button"
              role="radio"
              :aria-checked="preferences.uiScale === step"
              :data-testid="`ui-scale-${Math.round(step * 100)}`"
              :class="cn('shell-segmented-item', preferences.uiScale === step && 'active')"
              @click="chooseUiScale(step)"
            >
              {{ Math.round(step * 100) }}%
            </button>
          </div>
          <button
            v-if="preferences.uiScale !== 1"
            type="button"
            class="shell-btn shell-btn-sm"
            @click="chooseUiScale(1)"
          >
            重置
          </button>
        </div>
      </div>
    </section>
  </div>

  <!-- 2. 浏览与搜索 -->
  <div class="shell-settings-group">
    <div class="shell-settings-section-title">
      <h2 class="shell-settings-group-title">浏览与搜索</h2>
    </div>

    <section class="shell-settings-card">
      <div class="shell-settings-row">
        <div class="min-w-0 flex-1 pr-3">
          <div class="shell-settings-label">显示书签栏</div>
          <div class="shell-settings-hint">可使用快捷键快速切换</div>
        </div>
        <label class="shell-switch" title="切换书签栏（Cmd/Ctrl+Shift+B）">
          <input
            type="checkbox"
            class="sr-only"
            data-testid="toggle-bookmark-bar"
            :checked="preferences.bookmarkBarVisible"
            @change="toggleBookmarkBar"
          />
          <span :class="cn('shell-switch-track', preferences.bookmarkBarVisible && 'checked')">
            <span class="shell-switch-thumb" />
          </span>
        </label>
      </div>

      <div class="shell-settings-row">
        <div class="min-w-0 flex-1 pr-3">
          <div class="shell-settings-label">网页拼写检查</div>
        </div>
        <label class="shell-switch" title="切换网页输入拼写检查">
          <input
            type="checkbox"
            class="sr-only"
            data-testid="toggle-spellcheck"
            :checked="spellcheckEnabled"
            @change="toggleSpellcheck"
          />
          <span :class="cn('shell-switch-track', spellcheckEnabled && 'checked')">
            <span class="shell-switch-thumb" />
          </span>
        </label>
      </div>

      <div class="shell-settings-row flex-wrap">
        <div class="min-w-[160px] flex-1">
          <label class="shell-settings-label" for="search-engine-select">默认搜索引擎</label>
        </div>
        <select
          id="search-engine-select"
          class="shell-field shell-field-sm w-52 shrink-0"
          data-testid="search-engine"
          :value="preferences.searchEngineTemplate"
          @change="onSearchEngineChange"
        >
          <option v-for="engine in SEARCH_ENGINES" :key="engine.id" :value="engine.template">{{ engine.name }}</option>
        </select>
      </div>

      <div class="shell-settings-row flex-wrap">
        <div class="min-w-[140px] flex-1">
          <label class="shell-settings-label" for="home-url-input">主页</label>
        </div>
        <div class="flex w-full items-center gap-2 sm:w-auto sm:min-w-[320px]">
          <input
            id="home-url-input"
            v-model="homeUrlDraft"
            data-testid="home-url-input"
            class="shell-field shell-field-sm flex-1"
            placeholder="内置起始页"
            spellcheck="false"
            @keydown.enter="onImeSafeEnter($event, commitHomeUrl)"
            @blur="commitHomeUrl"
          />
          <button
            v-if="preferences.homeUrl !== '' || homeUrlDraft.trim() !== ''"
            type="button"
            class="shell-btn shell-btn-sm shrink-0"
            @click="resetHomeUrl"
          >
            清空
          </button>
          <button
            type="button"
            class="shell-btn-primary shell-btn-sm shrink-0"
            data-testid="home-url-save"
            @click="commitHomeUrl"
          >
            保存
          </button>
        </div>
      </div>
    </section>
  </div>

  <!-- 3. 地址栏工具 -->
  <div class="shell-settings-group">
    <div class="shell-settings-section-title">
      <h2 class="shell-settings-group-title">地址栏工具</h2>
      <button
        v-if="hasCustomAddressBarPins"
        type="button"
        data-testid="reset-address-bar-pins"
        class="shell-btn-ghost shell-btn-xs"
        @click="resetAddressBarPins"
      >
        恢复默认
      </button>
    </div>

    <section class="shell-settings-card" data-testid="address-bar-pins-card">
      <div v-for="item in addressBarPinItems" :key="item.key" class="shell-settings-row">
        <div class="min-w-0 flex-1 pr-3">
          <div class="shell-settings-label">{{ item.label }}</div>
          <div v-if="item.hint" class="shell-settings-hint">{{ item.hint }}</div>
        </div>
        <label class="shell-switch" :title="`切换「${item.label}」常驻地址栏`">
          <input
            type="checkbox"
            class="sr-only"
            :data-testid="`pin-address-${item.key}`"
            :checked="addressBarPins[item.key]"
            @change="onToggleAddressBarPin(item.key)"
          />
          <span :class="cn('shell-switch-track', addressBarPins[item.key] && 'checked')">
            <span class="shell-switch-thumb" />
          </span>
        </label>
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import {
  ADDRESS_BAR_PIN_KEYS,
  DEFAULT_ADDRESS_BAR_PINS,
  normalizeUiScale,
  SEARCH_ENGINES,
  UI_SCALE_STEPS,
  type AddressBarPinKey,
  type ShellTransparency,
  type ThemePreference,
  type UiScale,
} from '@ginko/desktop-contracts'
import { cn } from '../../../cn'
import { onImeSafeEnter } from '../../../ime'
import { useNavigation } from '../../../composables/useNavigation'
import { useShellStore } from '../../../store'

const store = useShellStore()
const ui = computed(() => store.ui)
const platform = computed(() => store.platform)
const {
  preferences,
  spellcheckEnabled,
  shellTransparency,
  addressBarPins,
  toggleBookmarkBar,
  toggleSpellcheck,
  setShellTransparency,
  setAddressBarPin,
  resetAddressBarPins,
  onSearchEngineChange,
  saveHomeUrl,
} = useNavigation()

const addressBarPinItems: ReadonlyArray<{ key: AddressBarPinKey; label: string; hint?: string }> = [
  { key: 'agent', label: 'Agent 受控', hint: '关闭时按需自动显示' },
  { key: 'inbox', label: '授权与待确认', hint: '关闭时按需自动显示' },
  { key: 'downloads', label: '下载', hint: '关闭时按需自动显示' },
  { key: 'permissions', label: '站点权限' },
  { key: 'history', label: '浏览历史' },
  { key: 'bookmarks', label: '书签' },
  { key: 'devtools', label: '开发者工具', hint: '关闭时按需自动显示' },
  { key: 'home', label: '主页' },
]

const hasCustomAddressBarPins = computed(() =>
  ADDRESS_BAR_PIN_KEYS.some((key) => addressBarPins.value[key] !== DEFAULT_ADDRESS_BAR_PINS[key]),
)

function onToggleAddressBarPin(key: AddressBarPinKey): void {
  void setAddressBarPin(key, !addressBarPins.value[key])
}

/** 主页地址草稿：跟随后端偏好；失焦 / 回车 / 保存按钮提交。 */
const homeUrlDraft = ref(preferences.value.homeUrl)
const homeUrlSaving = ref(false)
watch(
  () => preferences.value.homeUrl,
  (value) => {
    homeUrlDraft.value = value
  },
)

async function commitHomeUrl(): Promise<void> {
  const next = homeUrlDraft.value.trim()
  // 回车后紧接失焦会再来一次：同一份值在途时不重复写偏好 / 审计。
  if (next === preferences.value.homeUrl || homeUrlSaving.value) {
    homeUrlDraft.value = next
    return
  }
  homeUrlSaving.value = true
  try {
    await saveHomeUrl(next)
  } finally {
    homeUrlSaving.value = false
  }
}

async function resetHomeUrl(): Promise<void> {
  homeUrlDraft.value = ''
  await commitHomeUrl()
}

const themePreferenceOptions: Array<{
  value: ThemePreference
  label: string
  previewClass: string
}> = [
  {
    value: 'light',
    label: '浅色',
    previewClass: 'shell-theme-preview-light',
  },
  {
    value: 'dark',
    label: '深色',
    previewClass: 'shell-theme-preview-dark',
  },
  {
    value: 'system',
    label: '跟随系统',
    previewClass: 'shell-theme-preview-system',
  },
]

function chooseThemePreference(preference: ThemePreference): void {
  void store.setThemePreference(preference)
}

const shellTransparencyOptions: ReadonlyArray<{ value: ShellTransparency; label: string }> = [
  { value: 'opaque', label: '不透明' },
  { value: 'low', label: '低透' },
  { value: 'medium', label: '中透' },
  { value: 'high', label: '高透' },
]

function chooseShellTransparency(level: ShellTransparency): void {
  void setShellTransparency(level)
}

const uiScaleOptions = UI_SCALE_STEPS

function chooseUiScale(value: number): void {
  const scale: UiScale = normalizeUiScale(value)
  void store.invoke('ui_setScale', { scale })
}
</script>
