# 状态、路线图与未决问题

> **定位**：全仓唯一活进度面板——阶段、实测数字、里程碑、技术缺口、演进后置（P）与待测假设（V）。
> **不管**：契约（`docs/design/`）、决策（`docs/decisions/`）、逐提交流水（见 `git log`）。

最后更新：2026-12-28

## 1. 当前状态与可复现数字

**v0.6.0 自底向上重构（L0–L7）全量落地**：清退 `@ginko/cordis`、`EventHub`、第三 `notice` 渲染器、`custom-key`、`0033` `peerAccess` 与冗余组件图，完成平坦 Bedrock、双渲染器壳层、单一 SQLite 审批核、`session.webRequest` 写闸门、完整 Streamable HTTP + SSE + `confirmation_execute`、诚实原生插件 + `nativeRuntimes` + `extendsPackage`、商店/发版密钥分离及三平台 CI 矩阵收口。

| 维度 | 现行事实 |
| --- | --- |
| **能力与工具** | 静态能力注册表 **160** 项，静态 MCP 工具 **48**（外部 44 + 伴生专用 4，`check:caps` 校验）；新增 `confirmation_execute` 直接执行冻结参数，支持 Streamable HTTP `GET /mcp` SSE 实时广播 `notifications/{tools,prompts,resources}/list_changed`；已退役 `pkg_draft`/`pkg_trial` |
| **宿主与工程** | 单向 monorepo（`apps/{desktop,store-web}` + `packages/{plugin-sdk,desktop-contracts,browser-core,control-plane}`）；平坦 `bedrock/container.ts` 托管 16 常驻插件（8 `required` + 8 `optional`）+ 1 自测插件（生产构建经 `__GINKO_SELF_TEST_BUILD__=false` 剔除）；双渲染器独立入口（`chrome.html` / `overlay.html`）+ 轻量 `shell-ipc`；唯一入口 `pnpm run check`（23 任务全绿） |
| **插件与安全** | 仅第一方官方签名源（公开 + 分桶私有），预览诚实披露 `hasCompanion`/`hasNativeRuntimes`/`extendsPackage`；通用宿主 `nativeRuntimes` 代理下载验签；`extendsPackage` 进程内纯 JS 扩展发现；`plugin_ui` 独立调用方隔离与 `human-only` `rpa_companion_syncBindings`；商店（`OFFICIAL_STORE_TRUST_ROOTS`）与桌面发版（`OFFICIAL_RELEASE_TRUST_ROOTS`）公钥环按用途分离并预留备用轮换 `keyId` |
| **CI 与自测** | 三平台 CI（`ubuntu-24.04` 全门禁 + `xvfb` `m1:check`、`macos-15` 与 `windows-latest` 全量单测 + 真实 Electron 启动冒烟 `smoke-boot.mjs`）；开源桌面发版 `release.yml` 独立生成并 Ed25519 签名 `latest.json`；本机实测 `smoke-boot` `readyMs≈248ms` |
| **跨仓 SDK** | `@ginko/plugin-sdk@0.6.0` 为唯一对外公共插件契约（与内部 `@ginko/desktop-contracts` 物理隔离）；`examples/hello-plugin/hello@1.0.0` 提供零依赖全栈参考样板 |

## 2. 里程碑路线

1. **M1（已验收归档）**：多身份日常浏览与 Chrome 迁移、三类标签与两段收回、保活/OSR、ControlGate/Grant/确认卡/写闸门/审计、增量 `page_snapshot` Diff 与子树裁剪、会话隔离 Omnibox 与 `Mod+K` 命令面板。
2. **M2（底座已落地）**：纯净零内置宿主 + Ed25519 签名商店（含 CRL 自动停包告警）+ `ginko-pkg://<id>/` 隔离视图 + `CompanionHost`（串行生命周期锁、可靠回收、`stderr` 环形缓冲、`--max-old-space-size` 堆护栏）+ 声明式只读三原语 + `app_checkUpdate` 强验签与 `assets[]` 覆盖。
3. **v0.6.0 架构收口（L0–L7 完成）**：平坦 Bedrock、双渲染器独立构建、高频交互移出 `ControlGate`、单一 SQLite 审批引擎、`session.webRequest` 写闸门、Streamable HTTP SSE + `confirmation_execute` + `ginko mcp setup <agent>`、诚实原生插件 + `nativeRuntimes` + `extendsPackage`、密钥分离与三平台 CI。

## 3. 缺口、后置项（P1–P5）与待测假设（V）

- **已知技术缺口**：`inline`/OS 通知与 `theatre` 暂缓；`page_act` `held` 细则扩展与结构化写动作按需演进。
- **演进与发布后置（P1–P5）**：P1 开放第三方插件生态；P2 跨设备会话加密导出；P3 正式品牌主页与公共 npm 发版；P4 macOS 公证 / Windows 签名与自动更新；P5 WebMCP 原生桥接（随上游进展）。
- **待测假设（V）**：**V9** 写闸门挂起带时间戳写请求不过期；**V12** Electron 原生 WebMCP 支持；**V23** 无 Dedicated Worker 注入口前环境画像 Worker 项不合入。

## 4. 校验入口

全部构建、自测与门禁命令见 [`../../README.md`](../../README.md) §2–§3。
