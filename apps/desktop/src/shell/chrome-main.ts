/**
 * 主壳层渲染器入口（`chrome`）：只打包主壳与设置组件，不引入浮层独立对话框。
 */
import ChromeApp from './App.vue'
import { bootShell } from './runtime'

void bootShell('chrome', ChromeApp)
