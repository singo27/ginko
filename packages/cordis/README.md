# `@ginko/cordis`（内聚组合运行时）

## 1. 职责与依赖红线

MIT vendored `cordisjs/cordis` 4.x 组合内核（上游版本与来源说明见 [UPSTREAM.md](UPSTREAM.md)），为 `apps/desktop/src/main/` 提供可逆副作用（`ctx.effect`）、声明式依赖注入（`inject`）、服务隔离（`Service`）与类型化事件总线（`ginko:*`）。

- **允许依赖**：**零运行时依赖**（纯 TypeScript）。
- **depcruise 硬红线**：**严禁**依赖 `node:*`、`electron`、`vue`、`pinia`、`@ginko/{contracts,browser-core,control-plane}` 或 `apps/`；非 `apps/desktop/src/main/` 不得引用本包。

## 2. 目录与关键入口

| 路径 | 职责 |
| --- | --- |
| `src/index.ts` | 导出 `Context`、`Service`、`Fiber`、`FiberState`、`Plugin` 等核心类型与运行时 |
| `src/context.ts` | 根上下文与作用域派生、插件挂载入口 |
| `src/fiber.ts` | 插件 Fiber 生命周期状态机、`inertia` 异步排空与逆序 `dispose()` |
| `src/events.ts` | 类型化事件分发（`emit` / `serial` / `parallel` / `bail` / `waterfall` / `on` / `once`） |
| `src/service.ts` & `src/registry.ts` | 服务提供/注入与注册表 |
| `src/reflect.ts`、`src/logger.ts`、`src/shim.ts`、`src/utils.ts` | 属性代理反射、轻量日志与工具函数 |

> 宿主组装契约见 [docs/design/host-composition.md](../../docs/design/host-composition.md)；事件定义见 `apps/desktop/src/main/bedrock/types.ts`。

## 3. 在 Ginko 宿主中的使用模式

```text
rootCtx (Bedrock 服务 + 6+1 Seam)
  └─▶ hostFiber = rootCtx.plugin({ apply(hostCtx) { 挂载 16+1 插件 } })
        └─▶ 停机统一 await hostFiber.dispose() 按逆序执行全部 ctx.effect 清理
```

## 4. 高频改动落点

- 本包属 vendored 上游运行时，日常业务开发**无需修改**；如需升级或打补丁，同步更新 [UPSTREAM.md](UPSTREAM.md) 并在 `apps/desktop/src/main/plugins/mount.ts` 验证 `drainFibersQuiescence` 与 `dispose()` 时序。

## 5. 定向调试与单测命令（在 `ginko/` 根目录执行）

```sh
pnpm --filter @ginko/cordis test
pnpm --filter @ginko/cordis typecheck
```
