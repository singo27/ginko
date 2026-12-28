# 状态、路线图与未决问题

> **定位**：全仓唯一活进度面板——阶段、实测数字、里程碑、技术缺口、演进后置（P）与待测假设（V）。
> **不管**：契约（`docs/design/`）、决策（`docs/decisions/`）、逐提交流水（见 `git log`）。

最后更新：2026-12-28

## 1. 当前状态与可复现数字

**v0.6.0 自底向上重构（L0–L7）全量落地**：清退 `@ginko/cordis`、`EventHub`、第三 `notice` 渲染器、`custom-key`、`0033` `peerAccess` 与冗余组件图，完成平坦 Bedrock、双渲染器壳层、单一 SQLite 审批核、`session.webRequest` 写闸门、完整 Streamable HTTP + SSE + `confirmation_execute`、诚实原生插件 + `nativeRuntimes` + `extendsPackage`、商店/发版密钥分离及三平台 CI 矩阵收口。

| 维度 | 现行事实 |
| --- | --- |
| **能力与工具** | 静态能力注册表 **161** 项（98 `human-only` + 14 `viewAction` + 49 Schema，`check:caps` 校验）；外部默认 `tools/list` 精简收敛为 **21** 项静态工具（含统一 `bookmark_manage` 与 `confirmation_execute`）+ 伴生专用 **4** 项（另 **24** 项细粒度工具标 `mcpHidden: true` 兼容保留）；支持 Streamable HTTP `GET /mcp` SSE 实时广播 `notifications/{tools,prompts,resources}/list_changed`；已退役 `pkg_draft`/`pkg_trial` |
| **宿主与控制面** | 单向 monorepo（`apps/{desktop,store-web}` + `packages/{plugin-sdk,desktop-contracts,browser-core,control-plane}`）；平坦 `bedrock/container.ts` 托管 16 常驻插件（8 `required` + 8 `optional`）+ 1 非打包自测插件（生产构建经 `GINKO_PACKAGED_BUILD=1` 彻底剔除自测与 E2E 人机桥）；双渲染器独立入口（`chrome.html` / `overlay.html`）+ 轻量 `shell-ipc`；OSR 镜像 worker 输出 JPEG；控制面落地 `ajv` 预编译 Schema、`tldts` 真 PSL、单一 SQLite 审批引擎、`session.webRequest` 写闸门与单一串行异步 `AuditLog` + `rotate()`；本地代理回环强制 HTTP 407 Basic 随机高熵凭据鉴权后经 RFC 1929 隧道连上游 SOCKS5 |
| **插件与安全** | 仅第一方官方签名源（公开 + 分桶私有），预览诚实披露 `hasCompanion`/`hasNativeRuntimes`/`extendsPackage`；通用宿主 `nativeRuntimes` 代理下载验签；`extendsPackage` 仅限纯 JS（`.js`/`.cjs`/`.mjs`）进程内扩展发现；`plugin_ui` 独立调用方隔离与 `human-only` `rpa_companion_syncBindings`；商店（`OFFICIAL_STORE_TRUST_ROOTS`）与桌面发版（`OFFICIAL_RELEASE_TRUST_ROOTS`，更新真源锁定 `https://ginko.tapi.fun/releases/latest.json`，打包态禁 `GINKO_UPDATE_CHECK_URL`）物理分离并保持激活过渡 `keyId=ginko-official-2026` 严密对齐，预留独立主/备轮换槽位 |
| **CI 与自测** | 三平台 CI（`ubuntu-24.04` 全门禁 + `xvfb` `m1:check`、`macos-15` 与 `windows-latest` 全量单测 + 真实 Electron 启动冒烟）；`release.yml` 以 `GINKO_PACKAGED_BUILD=1` 构建并校验剥离自测代码，在 Linux/macOS arm64/Windows 打包后执行**真实打包态二进制（`app.isPackaged=true` + Fuses）启动冒烟**，并面向 `https://ginko.tapi.fun` 独立生成验签 `latest.json` |
| **跨仓 SDK** | `@ginko/plugin-sdk@0.6.0` 为唯一对外公共插件契约（与内部 `@ginko/desktop-contracts` 物理隔离）；`examples/hello-plugin/hello@1.0.0` 提供零依赖全栈参考样板 |

## 2. 里程碑路线

1. **M1（已验收归档）**：多身份日常浏览与 Chrome 迁移、三类标签与两段收回、保活/OSR、ControlGate/Grant/确认卡/写闸门/审计、增量 `page_snapshot` Diff 与子树裁剪、会话隔离 Omnibox 与 `Mod+K` 命令面板。
2. **M2（底座已落地）**：纯净零内置宿主 + Ed25519 签名商店（含 CRL 自动停包告警）+ `ginko-pkg://<id>/` 隔离视图 + `CompanionHost`（串行生命周期锁、可靠回收、`stderr` 环形缓冲、`--max-old-space-size` 堆护栏）+ 声明式只读三原语 + `app_checkUpdate` 强验签与 `assets[]` 覆盖。
3. **v0.6.0 架构收口（L0–L7 完成）**：平坦 Bedrock、双渲染器独立构建、高频交互移出 `ControlGate`、单一 SQLite 审批引擎、`session.webRequest` 写闸门、Streamable HTTP SSE + `confirmation_execute` + `ginko mcp setup <agent>`、诚实原生插件 + `nativeRuntimes` + `extendsPackage`、密钥分离与三平台 CI。

## 3. 缺口、后置项（P1–P5）与待测假设（V）

- **已知技术缺口**：`inline`/OS 通知与 `theatre` 暂缓；`page_act` `held` 细则扩展与结构化写动作按需演进。
- **演进与发布后置（P1–P5）**：P1 开放第三方插件生态；P2 跨设备会话加密导出；P3 正式品牌主页与公共 npm 发版；P4 macOS 公证 / Windows 签名与自动更新；P5 WebMCP 原生桥接（随上游进展）。
- **待测假设（V）**：**V12** Electron 原生 WebMCP 支持；**V23** 无 Dedicated Worker 注入口前环境画像 Worker 项不合入（原 V9 已随 `session.webRequest` 同步拦截退役）。

## 4. 校验入口

全部构建、自测与门禁命令见 [`../../README.md`](../../README.md) §2–§3。
