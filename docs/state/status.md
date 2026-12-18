# 状态、路线图与未决问题

> **定位**：全仓唯一活进度面板——阶段、实测数字、里程碑、技术缺口、演进后置（P）与待测假设（V）。
> **不管**：契约（`docs/design/`）、决策（`docs/decisions/`）、逐提交流水（见 `git log`）。

最后更新：2026-12-17

## 1. 当前状态与可复现数字

**M1（M1a/M1b/M1c 与跨平台/性能封板）与 M2 纯净开源浏览器底座（Ed25519 签名商店、`ginko-pkg://` 隔离容器、伴生只读三原语与动态 MCP 网关）已全量闭环**，当前发布 `v0.1.0` 开源基线并准备 M3 本机起草钉版。

| 维度 | 现行事实 |
| --- | --- |
| **能力与工具** | 内置静态 MCP 精确暴露 **48** 工具（外部可见 43 + 伴生专用 5；注册表 **150** 能力，`human-only`/`viewAction` 不可见，`check:caps` 校验）；启用外部插件伴生可按 `${packageId}.*` 动态注册工具 |
| **宿主与工程** | 纯净浏览器底座单向 monorepo（`apps/{desktop,store-web}` + `packages/{contracts,cordis,browser-core,control-plane}`）；16 常驻插件（8 `required` + 8 `optional`）+ 1 自测插件；唯一入口 `pnpm run check` |
| **自测与基准** | `pnpm m1:report --full` → `apps/desktop/test-results/`；静默三阶段自测（含 `examples/hello-plugin` 动态工具、I21 锁与 `SIGKILL` 故障恢复）全绿；基线 `readyMs≈167ms`、`lagP99≈11.5ms`、`build≈2.9s` |
| **SDK 与示例** | `@ginko/contracts` 提供零运行时依赖的 ESM+d.ts 协议与清单校验产物；`examples/hello-plugin/hello@1.0.0` 提供零依赖全栈参考实现 |

## 2. 里程碑路线

1. **M1（已验收归档）**：多身份日常浏览与 Chrome 迁移、三类标签与两段收回、保活/OSR、ControlGate/Grant/确认卡/写闸门/审计、MCP 回环 HTTP/薄桥/CLI/Tasks、托盘关闭与性能封板闭环。
2. **M2（底座已落地）**：纯净零内置宿主 + Ed25519 离线签名商店 + Layer 1 `ginko-pkg://<id>/` 隔离视图 + `CompanionHost` 伴生托管、声明式只读三原语、会话实体绑定锁（I21）与动态 `<pkg>.*` 网关。
3. **M3（规划）**：`pkg.draft/test/trial/submit` 本机起草与试跑钉版、页外断网脚本驱动器、`adapter.js` 纯函数审批与 `system.*` 只读诊断查询。

## 3. 缺口、后置项（P1–P5）与待测假设（V）

- **已知技术缺口**：`inline`/OS 通知、`theatre`、决定跨重启持久化与确认卡合表暂缓（M2+）；平台结构化写接线会话写锁、`page.act` `held` 细则扩展、`readyExternalKeys()` 真实键延后（M2+）。
- **演进与发布后置（P1–P5）**：P1 开放第三方插件生态（M3 后）；P2 跨设备会话加密导出（当前仅导出元数据与书签）；P3 对外正式品牌主页与公共 npm 发版（发版前）；P4 macOS 公证 / Windows 签名与自动更新（发版前）；P5 WebMCP 原生桥接（随上游进展）。
- **待测假设（M1 假设已清零）**：**V9** CDP `Fetch` 挂起带时间戳写请求不过期（随平台结构化写验证）；**V12** Electron 原生 WebMCP 支持（M3 评估）；**V23** 未解无 CDP Dedicated Worker 注入口前，环境画像 Worker 项不得合入（复测 `registerPreloadScript`）。

## 4. 校验入口

全部构建、自测与门禁命令见 [`../../README.md`](../../README.md) §2–§3。
