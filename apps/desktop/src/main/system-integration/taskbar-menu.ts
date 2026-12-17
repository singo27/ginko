/**
 * Windows JumpList / macOS Dock 菜单；Linux 无等价 API，故意 no-op。
 */
import { app, Menu } from 'electron'
import { APP_USER_MODEL_ID, GINKO_NEW_WINDOW_FLAG, GINKO_OPEN_SETTINGS_FLAG } from './launch-command'

export type TaskbarMenuHandlers = {
  newWindow: () => void
  showAll: () => void
  openSettings: () => void
}

function launchArguments(flag: string): string {
  if (app.isPackaged) return flag
  const appPath = app.getAppPath()
  const quoted = /\s/.test(appPath) ? `"${appPath}"` : appPath
  return `${quoted} ${flag}`
}

export function applyTaskbarMenu(handlers: TaskbarMenuHandlers): void {
  if (process.platform === 'win32') {
    app.setAppUserModelId(APP_USER_MODEL_ID)
    app.setUserTasks([
      {
        program: process.execPath,
        arguments: launchArguments(GINKO_NEW_WINDOW_FLAG),
        iconPath: process.execPath,
        iconIndex: 0,
        title: '新建窗口',
        description: '打开一个新的 Ginko 窗口',
      },
      {
        program: process.execPath,
        arguments: launchArguments(GINKO_OPEN_SETTINGS_FLAG),
        iconPath: process.execPath,
        iconIndex: 0,
        title: '打开设置',
        description: '打开 Ginko 设置',
      },
    ])
    return
  }
  if (process.platform === 'darwin') {
    app.dock?.setMenu(
      Menu.buildFromTemplate([
        { label: '新建窗口', click: () => handlers.newWindow() },
        { label: '显示所有窗口', click: () => handlers.showAll() },
        { label: '打开设置…', click: () => handlers.openSettings() },
      ]),
    )
  }
}

export function clearTaskbarMenu(): void {
  if (process.platform === 'win32') {
    try {
      app.setUserTasks([])
    } catch {
      /* JumpList 清理失败不阻塞退出 */
    }
    return
  }
  if (process.platform === 'darwin') {
    try {
      app.dock?.setMenu(Menu.buildFromTemplate([]))
    } catch {
      /* Dock 菜单清理失败不阻塞退出 */
    }
  }
}
