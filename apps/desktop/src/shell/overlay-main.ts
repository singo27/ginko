/**
 * 浮层与通知合平面渲染器入口（`overlay`）：只打包浮层对话框与 ToastStack，不加载主壳/设置页组件。
 */
import OverlayApp from './OverlayApp.vue'
import { bootShell } from './runtime'

void bootShell('overlay', OverlayApp)
