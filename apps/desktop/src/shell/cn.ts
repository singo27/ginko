/**
 * 类名合并唯一入口（`docs/governance.md`、`scripts/check-ui-rules.mjs` 规则 4）：
 * 组件模板里不允许手拼模板字符串 / 字符串相加 / `:class="[…]"` 数组，全部经 `cn()`。
 *
 * `clsx` 处理条件类，`tailwind-merge` 收敛同族工具类冲突（后写覆盖先写），
 * 避免拆分组件后不同层级的 class 顺序互相打架。
 */
import { clsx, type ClassValue } from 'clsx'
import { twMerge } from 'tailwind-merge'

/** 合并任意类名输入并消解 Tailwind 工具类冲突。 */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs))
}
