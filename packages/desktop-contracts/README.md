# `@ginko/desktop-contracts`

Ginko 浏览器底座与外部全栈插件/伴生进程共享的唯一纯协议与类型契约包。

## 设计约束

- **零运行时外部依赖**：不依赖 `node:*`、`electron`、`vue` 或任何第三方运行时库，可在主进程、壳层前端、沙箱插件 UI、伴生后端与外部 MCP 客户端中安全引用。
- **核心模块**：
  - 平台包清单与声明校验（`validatePlatformPackageManifest`、端点与工具档位推导）
  - 插件工作台窄桥契约（`GinkoPluginBridge`、`PluginHostState`）
  - 伴生进程控制与声明式只读三原语类型（`platform_identityProbe` / `platform_signedFetch` / `platform_downloadFile`）
  - 窗口几何、快照投影与能力规范定义

## 构建与打包

在 Ginko 仓库根目录执行（注意使用 `pnpm pack` / `pnpm publish` 以生效 `publishConfig.exports` 重写）：

```sh
pnpm --filter @ginko/desktop-contracts build
pnpm --filter @ginko/desktop-contracts pack
```

## 许可证

Mozilla Public License 2.0 (`MPL-2.0`)。
