/**
 * 设置「身份与浏览」顶部的命名代理配置池（0014 C：可填一次性账密，密码不回显）。
 */
import { onMounted, reactive, ref } from 'vue'
import type { ProxyProfileSummary, SoftwareProxyInput } from '@ginko/desktop-contracts'
import { useShellStore } from '../store'
import { registerShellComposableReset } from './reset'

export type SoftwareProxyMode = Exclude<SoftwareProxyInput['mode'], never>

const profiles = ref<ProxyProfileSummary[]>([])
const softwareMode = ref<SoftwareProxyMode>('system')
const softwareProfileId = ref('')
const draft = reactive({
  name: '',
  protocol: 'http' as ProxyProfileSummary['protocol'],
  host: '',
  port: '7890',
  username: '',
  password: '',
})
const editingId = ref<string | null>(null)
const editName = ref('')
const editEndpoint = ref('')
const editUsername = ref('')
const editPassword = ref('')
const editClearCredential = ref(false)

registerShellComposableReset(() => {
  profiles.value = []
  softwareMode.value = 'system'
  softwareProfileId.value = ''
  draft.name = ''
  draft.protocol = 'http'
  draft.host = ''
  draft.port = '7890'
  draft.username = ''
  draft.password = ''
  editingId.value = null
  editName.value = ''
  editEndpoint.value = ''
  editUsername.value = ''
  editPassword.value = ''
  editClearCredential.value = false
})

function parseEndpoint(value: string): { host: string; port: number } {
  const trimmed = value.trim()
  const colon = trimmed.lastIndexOf(':')
  if (colon <= 0 || colon === trimmed.length - 1) {
    throw new Error('请填写 host:port')
  }
  const host = trimmed.slice(0, colon).trim()
  const port = Number(trimmed.slice(colon + 1))
  if (host === '' || !Number.isInteger(port)) throw new Error('请填写 host:port')
  return { host, port }
}

function endpointOf(profile: ProxyProfileSummary): string {
  return `${profile.host}:${profile.port}`
}

function softwareInput(): SoftwareProxyInput {
  if (softwareMode.value === 'profile') return { mode: 'profile', profileId: softwareProfileId.value }
  return { mode: softwareMode.value }
}

function readCredential(username: string, password: string): { username: string; password: string } | undefined {
  const user = username.trim()
  if (user === '' && password === '') return undefined
  if (user === '' || password === '') {
    throw new Error('用户名和密码必须同时填写')
  }
  return { username: user, password }
}

export function useProxyPool() {
  const store = useShellStore()

  async function load(): Promise<void> {
    const listed = await store.invoke('proxy_profile_list', {})
    profiles.value = listed?.profiles ?? []
    const settings = await store.invoke('settings_get', {})
    const software = settings?.softwareProxy
    softwareMode.value = software?.mode ?? 'system'
    softwareProfileId.value = software?.mode === 'profile' ? software.profileId : ''
  }

  async function saveSoftware(): Promise<void> {
    if (softwareMode.value === 'profile' && softwareProfileId.value === '') {
      store.pushNotice('error', '请先选择一个命名配置')
      await load()
      return
    }
    await store.invoke('settings_update', { patch: { softwareProxy: softwareInput() } })
    await load()
  }

  async function createProfile(): Promise<void> {
    const name = draft.name.trim()
    const host = draft.host.trim()
    const port = Number(draft.port)
    if (name === '' || host === '') {
      store.pushNotice('error', '请填写配置名与主机')
      return
    }
    try {
      const credential = readCredential(draft.username, draft.password)
      const result = await store.invoke('proxy_profile_create', {
        name,
        protocol: draft.protocol,
        host,
        port,
        ...(credential !== undefined ? { credential } : {}),
      })
      if (result !== null) {
        draft.name = ''
        draft.host = ''
        draft.port = '7890'
        draft.username = ''
        draft.password = ''
        await load()
      }
    } catch (error) {
      store.pushNotice('error', error instanceof Error ? error.message : '无法创建配置')
    }
  }

  function beginEdit(profile: ProxyProfileSummary): void {
    editingId.value = profile.id
    editName.value = profile.name
    editEndpoint.value = endpointOf(profile)
    editUsername.value = ''
    editPassword.value = ''
    editClearCredential.value = false
  }

  function cancelEdit(): void {
    editingId.value = null
    editClearCredential.value = false
  }

  async function saveEdit(): Promise<void> {
    const profileId = editingId.value
    if (profileId === null) return
    try {
      const { host, port } = parseEndpoint(editEndpoint.value)
      const credential = editClearCredential.value ? null : readCredential(editUsername.value, editPassword.value)
      const result = await store.invoke('proxy_profile_update', {
        profileId,
        patch: { name: editName.value.trim(), host, port },
        ...(credential !== undefined ? { credential } : {}),
      })
      if (result !== null) {
        editingId.value = null
        editClearCredential.value = false
        await load()
      }
    } catch (error) {
      store.pushNotice('error', error instanceof Error ? error.message : '无法保存配置')
    }
  }

  async function removeProfile(profileId: string): Promise<void> {
    const result = await store.invoke('proxy_profile_delete', { profileId })
    if (result !== null) {
      if (softwareProfileId.value === profileId) softwareProfileId.value = ''
      await load()
    }
  }

  onMounted(() => {
    void load()
  })

  return {
    profiles,
    softwareMode,
    softwareProfileId,
    draft,
    editingId,
    editName,
    editEndpoint,
    editUsername,
    editPassword,
    editClearCredential,
    load,
    saveSoftware,
    createProfile,
    beginEdit,
    cancelEdit,
    saveEdit,
    removeProfile,
  }
}
