/**
 * 密码管理列表行原生右键菜单（`password_showMenu`）：
 * 复制账号、解密复制密码（零明文出主进程）、显隐明文、打开网站、编辑、切换作用域与安全确认删除。
 */
import { clipboard, Menu, type BrowserWindow } from 'electron'
import type { Context } from '../../bedrock/api'
import { GinkoError, isAllowedNavigationUrl } from '@ginko/browser-core'
import type { DecisionResolution, PasswordScope, SavedPasswordSummary } from '@ginko/desktop-contracts'

export function buildPasswordMenuTemplate(options: {
  item: SavedPasswordSummary
  available: boolean
  revealed: boolean
  activeSession: { id: string; name: string } | null
  actions: {
    copyUsername: () => void
    copyPassword: () => void
    toggleReveal: () => void
    openOrigin: () => void
    copyOrigin: () => void
    editItem: () => void
    moveScope: (targetScope: PasswordScope) => void
    deleteItem: () => void
  }
}): Electron.MenuItemConstructorOptions[] {
  const { item, available, revealed, activeSession, actions } = options
  const menu: Electron.MenuItemConstructorOptions[] = [
    {
      label: '复制账号',
      enabled: item.username.trim() !== '',
      click: () => actions.copyUsername(),
    },
    {
      label: '复制密码',
      enabled: available,
      click: () => actions.copyPassword(),
    },
    {
      label: revealed ? '隐藏明文密码' : '查看明文密码',
      enabled: available,
      click: () => actions.toggleReveal(),
    },
    { type: 'separator' },
    {
      label: '打开网站',
      enabled: isAllowedNavigationUrl(item.origin),
      click: () => actions.openOrigin(),
    },
    {
      label: '复制网站地址',
      enabled: item.origin !== '',
      click: () => actions.copyOrigin(),
    },
    { type: 'separator' },
    {
      label: '编辑密码…',
      enabled: available,
      click: () => actions.editItem(),
    },
  ]
  if (activeSession !== null && available) {
    const nextScope: PasswordScope = item.scope === 'global' ? 'session' : 'global'
    menu.push({
      label: nextScope === 'session' ? `移到身份「${activeSession.name}」` : '移到「全局（全身份）」',
      click: () => actions.moveScope(nextScope),
    })
  }
  menu.push({ type: 'separator' }, { label: '删除密码…', click: () => actions.deleteItem() })
  return menu
}

export function bindPasswordMenu(ctx: Context): void {
  const vault = ctx.core.passwords
  const windows = ctx.windowManager
  ctx.capabilities.bind('password_showMenu', async (input, invocation) => {
    const windowId = invocation.windowId
    const state = windows.requireWindow(windowId)
    const activeSessionId = state.sessionId
    const { items, available } = await vault.list({ scope: 'all', sessionId: activeSessionId })
    const item = items.find((entry) => entry.credentialId === input.credentialId)
    if (item === undefined) throw new GinkoError('NOT_FOUND', `密码记录不存在：${input.credentialId}`)

    const activeSessionRecord = activeSessionId !== null ? ctx.core.store.getSession(activeSessionId) : null
    const activeSession =
      activeSessionRecord !== null ? { id: activeSessionRecord.id, name: activeSessionRecord.name } : null
    const run = (id: string, payload: unknown) => ctx.core.runHuman(id, payload, windowId)

    const template = buildPasswordMenuTemplate({
      item,
      available,
      revealed: input.revealed === true,
      activeSession,
      actions: {
        copyUsername: () => {
          clipboard.writeText(item.username)
          run('notice_raise', { severity: 'info', message: '已复制账号' })
        },
        copyPassword: () => {
          void ctx.core
            .invokeHuman('password_reveal', { credentialId: item.credentialId }, windowId)
            .then((res) => {
              if (!res.ok) {
                run('notice_raise', { severity: 'error', message: res.error.message || '读取密码失败' })
                return
              }
              const password = (res.data as { password?: unknown } | undefined)?.password
              if (typeof password !== 'string') {
                run('notice_raise', { severity: 'error', message: '读取密码失败' })
                return
              }
              clipboard.writeText(password)
              run('notice_raise', { severity: 'info', message: '已复制密码' })
            })
            .catch(() => {
              run('notice_raise', { severity: 'error', message: '读取密码失败' })
            })
        },
        toggleReveal: () => {
          windows.sendUiCommand(windowId, {
            type: 'passwords-manager-action',
            action: 'reveal-toggle',
            credentialId: item.credentialId,
          })
        },
        openOrigin: () => {
          run('ui_setViewMode', { mode: { kind: 'browse' } })
          run('tab_open', { url: item.origin, activate: true })
        },
        copyOrigin: () => {
          if (activeSessionId !== null && isAllowedNavigationUrl(item.origin)) {
            ctx.sessionHost.clipboard.registerCopiedUrl({ url: item.origin, fromSessionId: activeSessionId })
          }
          clipboard.writeText(item.origin)
        },
        editItem: () => {
          windows.sendUiCommand(windowId, {
            type: 'passwords-manager-action',
            action: 'edit',
            credentialId: item.credentialId,
          })
        },
        moveScope: (targetScope) => {
          if (targetScope === 'session' && activeSessionId === null) return
          void ctx.core
            .invokeHuman(
              'password_update',
              {
                credentialId: item.credentialId,
                scope: targetScope,
                ...(targetScope === 'session' && activeSessionId !== null ? { sessionId: activeSessionId } : {}),
              },
              windowId,
            )
            .then((res) => {
              if (!res.ok) {
                run('notice_raise', { severity: 'error', message: res.error.message || '切换作用域失败' })
                return
              }
              windows.sendUiCommand(windowId, {
                type: 'passwords-manager-action',
                action: 'reload',
                credentialId: item.credentialId,
              })
            })
            .catch(() => {
              run('notice_raise', { severity: 'error', message: '切换作用域失败' })
            })
        },
        deleteItem: () => {
          windows.openDecision(
            windowId,
            {
              band: 'modal',
              content: { key: 'decision' },
              decision: {
                kind: 'ui',
                title: '删除已保存密码',
                message: `确定删除 ${item.origin}${item.username ? `（${item.username}）` : ''} 的已保存密码吗？`,
                detail: '删除后无法恢复。',
                actions: [
                  { id: 'delete', label: '删除密码', tone: 'danger', isDefault: true },
                  { id: 'cancel', label: '取消', tone: 'default' },
                ],
              },
            },
            (resolved: DecisionResolution) => {
              if (resolved.actionId !== 'delete') return
              void ctx.core
                .invokeHuman('password_remove', { credentialId: item.credentialId }, windowId)
                .then((res) => {
                  if (!res.ok) {
                    run('notice_raise', { severity: 'error', message: res.error.message || '删除密码失败' })
                    return
                  }
                  windows.sendUiCommand(windowId, {
                    type: 'passwords-manager-action',
                    action: 'reload',
                    credentialId: item.credentialId,
                  })
                })
                .catch(() => {
                  run('notice_raise', { severity: 'error', message: '删除密码失败' })
                })
            },
          )
        },
      },
    })
    Menu.buildFromTemplate(template).popup({ window: state.host.window as unknown as BrowserWindow })
    return { ok: true }
  })
}
