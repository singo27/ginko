/**
 * 浮层栈只读查询（不是真源）。组件按 `surfaces` / `content.key` 判别渲染，禁止再维护 `*Open` 布尔。
 */
import type { SurfaceContentKey, SurfaceSpec } from '@ginko/desktop-contracts'

export function surfaceByKey<K extends SurfaceContentKey>(
  surfaces: readonly SurfaceSpec[],
  key: K,
): SurfaceSpec<K> | undefined {
  return surfaces.find((surface): surface is SurfaceSpec<K> => surface.content.key === key)
}

export function hasSurfaceKey(surfaces: readonly SurfaceSpec[], key: SurfaceContentKey): boolean {
  return surfaces.some((surface) => surface.content.key === key)
}

export function identityEditorOf(
  surfaces: readonly SurfaceSpec[],
): { mode: 'create' | 'edit'; sessionId?: string } | null {
  const surface = surfaceByKey(surfaces, 'identity-editor')
  if (surface === undefined) return null
  const props = surface.content.props
  return {
    mode: props.mode === 'edit' ? 'edit' : 'create',
    ...(typeof props.sessionId === 'string' ? { sessionId: props.sessionId } : {}),
  }
}

export function identityExposureSessionIdOf(surfaces: readonly SurfaceSpec[]): string | null {
  const surface = surfaceByKey(surfaces, 'identity-exposure')
  const sessionId = surface?.content.props.sessionId
  return typeof sessionId === 'string' && sessionId !== '' ? sessionId : null
}
