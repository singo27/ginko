/**
 * Chrome 迁移与默认浏览器注册的共享状态（模块级单例）。
 *
 * 结果消息是壳层瞬态（原 App.vue 内 `migrationMessages`），迁移分栏与身份分栏的
 * 「设为默认浏览器」共用同一份消息列表。
 */
import { ref } from 'vue'
import { useShellStore } from '../store'
import { registerShellComposableReset } from './reset'

const migrationMessages = ref<string[]>([])
const migrating = ref(false)

registerShellComposableReset(() => {
  migrationMessages.value = []
  migrating.value = false
})

export function useMigration() {
  const store = useShellStore()

  async function runMigration(
    action:
      | 'chrome-bookmarks-html'
      | 'chrome-bookmarks-json'
      | 'chrome-history'
      | 'chrome-passwords-direct'
      | 'chrome-passwords-csv',
    scope: 'global' | 'session' = 'global',
  ): Promise<void> {
    migrating.value = true
    migrationMessages.value = []
    let result = null
    if (action === 'chrome-history') {
      result = await store.invoke('migrate_chromeHistory', {})
    } else if (action === 'chrome-passwords-direct' || action === 'chrome-passwords-csv') {
      result = await store.invoke('migrate_chromePasswords', {
        mode: action === 'chrome-passwords-csv' ? 'csv' : 'direct',
        scope,
      })
    } else {
      result = await store.invoke('migrate_chromeBookmarks', {
        mode: action === 'chrome-bookmarks-json' ? 'json' : 'html',
        scope,
      })
    }
    migrating.value = false
    if (result !== null) {
      migrationMessages.value = [
        `${result.ok ? '完成' : '未导入'}：导入 ${result.imported} 条，重复 ${result.duplicates} 条，跳过 ${result.skipped} 条`,
        ...result.messages,
      ]
    }
  }

  async function setDefaultBrowser(enable: boolean): Promise<void> {
    const result = await store.invoke('app_setDefaultBrowser', { enable })
    if (result !== null) {
      const text = result.isDefault ? '已注册为默认浏览器（等待系统确认）' : '已撤销默认浏览器'
      migrationMessages.value = [text]
      store.pushNotice('info', text)
    }
  }

  return { migrationMessages, migrating, runMigration, setDefaultBrowser }
}
