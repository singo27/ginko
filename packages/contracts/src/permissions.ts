/**
 * 设备权限种类的共享真源（contracts 无依赖，browser-core 与壳层都从这里取）。
 *
 * 领域语义见 `docs/design/02-control/security.md` S4：默认全拒，仅按「身份 × 站点」由人显式放行。
 */
export type DevicePermissionKind = 'camera' | 'microphone' | 'notifications' | 'clipboard-read' | 'geolocation'

export const DEVICE_PERMISSION_KINDS: readonly DevicePermissionKind[] = [
  'camera',
  'microphone',
  'notifications',
  'clipboard-read',
  'geolocation',
] as const

/** 设备权限的用户可见名称（设置页 / 决定浮层共用）。 */
export function devicePermissionLabel(permission: DevicePermissionKind): string {
  switch (permission) {
    case 'camera':
      return '使用摄像头'
    case 'microphone':
      return '使用麦克风'
    case 'notifications':
      return '发送系统通知'
    case 'clipboard-read':
      return '读取剪贴板'
    case 'geolocation':
      return '获取地理位置'
  }
}
