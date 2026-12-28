# Ginko 全局一页纸（L1）

> **定位**：新会话全局投影——九条稳定事实与真源指针。**不管**：命令（`../README.md`）、地图（`README.md`）、数字（`state/status.md`）、契约（`design/`）、决策（`decisions/`）。

## 1. 九条稳定事实

1. **定位**：开源多身份日常浏览器 × Agent 控制面地基——人做多账号日常浏览，外部 harness 经 MCP 操作一切，官方签名全栈插件按需扩展工作台与自动化采集（[`product/product-design.md`](product/product-design.md) §1）。
2. **纯净底座**：三层核心契约 `01-browser` / `02-control` / `03-packages`；宿主零行业业务 UI 与具体数据引擎耦合，插件或伴生故障不伤浏览与收回（[`design/architecture.md`](design/architecture.md) §1）。
3. **单向拓扑**：`plugin-sdk → desktop-contracts → browser-core → control-plane → apps/desktop`（depcruise + oxlint 强制）；`@ginko/plugin-sdk` 为唯一对外公共插件契约（独立 semver，零运行时依赖），`@ginko/desktop-contracts` 为桌面内部私有协议。
4. **安全底线**：浏览器独立可用；业务能力统一走 `ControlGate`（高频壳层交互走轻量 `shell-ipc`），全进程零模型调用；非 `human-only` 工具可见、越界出确认卡并支持 `confirmation_execute`；登录态锁 `Partitions/`（[`design/invariants.md`](design/invariants.md)）。
5. **宿主组装**：`main` = 平坦不可卸载 Bedrock（内聚 `container.ts`，零外部微核包）+ 8 `required` / 8 `optional` 插件 + 双渲染器壳层（`chrome` / `overlay`）+ Layer 1 `ginko-pkg://` + `CompanionHost`（[`design/host-composition.md`](design/host-composition.md) §1–§3）。
6. **诚实插件模型**：第一方 Ed25519 签名源分发（商店与发版密钥分离）、安装前醒目披露 `hasCompanion` 原生代码权限、宿主通用 `nativeRuntimes` 代理下载验签、`extendsPackage` 官方进程内纯 JS 扩展、`plugin_ui` 独立调用方隔离；外部 JS 禁入 `main`（[`design/03-packages/packages.md`](design/03-packages/packages.md) §4）。
7. **术语与非目标**：UI 零黑话（身份/交给 Agent/收回/待确认/动作记录，[`product/glossary.md`](product/glossary.md) §4）；不内置 Agent/模型、不做指纹伪装/CRX/匿名第三方市场。
8. **阶段与数字**：v0.6.0（L0–L7）全量收口，含 Streamable HTTP SSE、三平台 CI 与真黑盒跨仓 E2E；数字只查 [`state/status.md`](state/status.md)。
9. **协作读序**：[`README.md`](README.md) §3 路由 → 目标 §0 → 所指 `§`；改契约必跑 `pnpm run check`。
