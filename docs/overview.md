# Ginko 全局一页纸（L1）

> **定位**：新会话全局投影——九条稳定事实与真源指针。**不管**：命令（`../README.md`）、地图（`README.md`）、数字（`state/status.md`）、契约（`design/`）、决策（`decisions/`）。

## 1. 九条稳定事实

1. **定位**：开源多身份日常浏览器 × Agent 控制面地基——人做多账号日常浏览，外部 harness 经 MCP 操作一切，独立全栈插件按需扩展工作台与自动化采集（[`product/product-design.md`](product/product-design.md) §1）。
2. **纯净底座**：三层核心契约 `01-browser` / `02-control` / `03-packages`；宿主零行业业务 UI 与外部数据引擎耦合，插件或伴生故障不伤浏览与收回（[`design/architecture.md`](design/architecture.md) §1）。
3. **单向拓扑**：`{contracts,cordis} → browser-core → control-plane → apps/desktop`（depcruise + oxlint 强制）；`@ginko/desktop-contracts` 作为跨仓/插件唯一共享纯类型与清单校验协议包。
4. **安全底线**：浏览器独立可用；100% 能力对等且全进程零模型调用；非 `human-only` 工具全可见、越界出确认卡；登录态锁 `Partitions/`（[`design/invariants.md`](design/invariants.md)）。
5. **宿主组装**：`main` = 不可卸载 Bedrock + 8 `required` / 8 `optional` Cordis 插件 + Layer 1 `ginko-pkg://` 容器 + `CompanionHost`（[`design/host-composition.md`](design/host-composition.md) §1–§3）。
6. **插件模型**：Ed25519 签名源分发、`ginko-pkg://` 隔离 UI、伴生子进程调用只读三原语并动态注册 `<pkg>_*`；安装 ≠ 启动；外部 JS 禁入 `main`（[`design/03-packages/packages.md`](design/03-packages/packages.md) §4）。
7. **术语与非目标**：UI 零黑话（身份/交给 Agent/收回/待确认/动作记录，[`product/glossary.md`](product/glossary.md) §4）；不内置 Agent/模型、不做指纹伪装/CRX/开放匿名第三方市场。
8. **阶段与数字**：M1 浏览器与控制面全量归档、M2 插件商店/伴生三原语/动态 MCP 网关已落地、M3 本机起草钉版规划中；数字只查 [`state/status.md`](state/status.md)。
9. **协作读序**：[`README.md`](README.md) §3 路由 → 目标 §0 → 所指 `§`；改契约必跑 `pnpm run check`。
