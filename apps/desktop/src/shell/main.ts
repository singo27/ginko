/**
 * 壳层入口：三个文档（chrome / overlay / notice）共用 `bootShell` 运行时。
 * 根组件差异只在挂载时选择；握手、投影与主题注入都在 runtime 内完成。
 */
import { bootShell } from './runtime'

void bootShell()
