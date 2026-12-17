# 跨域不变量总表（I1–I27）

> **定位**：开源浏览器与控制面底座 27 条不可妥协铁律索引与自动化验证入口。
> **不管**：安全正文（`02-control/security.md`）；分层细则（`01-browser/`..`03-packages/`）；局部编号（A 见 `host-composition.md` §1、W/S/R 见 `01-browser/window-and-surface.md` §9–§10、E 见 `event-plane.md` §7）。

状态：现行（M1 I1–I21 与 M2 I24–I27 主体已实测闭环；平台写 `watch` 与页外脚本驱动器随 M2+/M3 闭环）。

## 0. 速览

- **职责与审查用法**：本表为浏览器宿主、控制面与插件运行时 27 条硬约束的唯一总索引，每条仅保留「硬约束 / 权威出处 / 自动化验证」，详细状态机与边界统一以各分层设计文档为准；审查与验收直核「验证」列，缺失自动化测试即视为未闭环。
- **分区导航**：§1 浏览器地基（I1–I12） · §2 控制面与安全（I13–I21） · §3 插件、伴生与脚本（I22–I27）。

## 1. 浏览器地基（I1–I12）

| ID | 硬约束 | 出处 | 验证 |
| --- | --- | --- | --- |
| I1 | 唯一 `sessionId`；身份分区仅用 `session.fromPath`，禁对身份用 `fromPartition`/`persist:` 或业务拼名 | `01-browser/session-model.md` §3.1 | 单测 + `check:host` |
| I2 | 既有对象必显式传目标（`sessionId`/`tabId`/`scope`/`entityRef`），仅自描述白名单无目标 | `02-control/mcp-protocol.md` §2 | 缺参 `INVALID_INPUT` |
| I3 | 单页单控制者（`generation` 围栏）；改身份与平台写按会话加锁，写前重检身份 | `01-browser/session-model.md` §5 | 抢锁 + 代次 |
| I4 | 物理输入仅进拦截层，客户端禁入未借 ①，受控原生 UI 保守阻断；先语义收回再结清 detach | `01-browser/tab-model.md` §3、§8 | `LEASE_LOST` / 零到达 |
| I5 | `WebContentsView` 与 OSR 永不互转；镜像只读零输入；`presence: 'none'` 切页/会话保活 | `01-browser/tab-model.md` §1、§4–§5 | E2E 零点击 / 保活 |
| I6 | 会话间存储/代理/画像/WebRTC/权限/历史/身份书签隔离（全局书签 Favicon 隔离）；代理 fail-closed | `01-browser/session-model.md` §2–§3 | E2E 隔离 + 阻断 |
| I7 | 删身份两段墓碑：即关页清存写墓碑，下次启动先于 `fromPath` 删目录，`sessionId` 不复用 | `01-browser/session-model.md` §3.2 | E2E 重启目录消失 |
| I8 | 跨会话路由唯一；A 复制 URL 粘至 B 地址栏弹跨身份确认 | `01-browser/browser-shell.md` §3.2 | 路由单测 + E2E |
| I9 | 壳层 renderer 零状态/DB/`electron`/`node:`；Z-Order 权威在 `main` | `01-browser/browser-shell.md` §1、§5 | depcruise + `check:ui` |
| I10 | 硬件权限（音视频/通知/剪贴板读/定位等）默认同步拒，按「会话×站点」人放行 | `02-control/security.md` §2 | E2E 默认拒 |
| I11 | 导航仅 `http(s):`（插件视图限 `ginko-pkg:`、独立 DevTools 窗限 bundled `devtools://`）；受控下载跨域 CDN `credentials: 'omit'`、未声明外域中止 | `02-control/security.md` §2 | 协议 / 外域测试 |
| I12 | CDP 仅 `main` 按页 attach ②③/借出 ①（未借 ① 走探针+审计+3s 提示）；生产禁全局调试口 | `01-browser/tab-model.md` §2、`02-control/security.md` §2 | E2E + 参数黑名单 |

## 2. 控制面与安全（I13–I21）

| ID | 硬约束 | 出处 | 验证 |
| --- | --- | --- | --- |
| I13 | 能力对等：壳层/插件视图业务 ⊆ 注册表，非 `human-only`（含动态 `<pkg>.*`）⊆ `tools/list`；可见与放行解耦 | `02-control/control-plane.md` §1、`02-control/mcp-protocol.md` §4 | `capability-parity.test.ts` |
| I14 | 全进程零模型调用、不存模型凭据 | `architecture.md` §1 | `check:host` = 0 |
| I15 | 七档由注册表写死；网页与不可信文本禁提权或批卡 | `02-control/control-plane.md` §2、§5 | 提示注入负例 |
| I16 | `human-only` 真源在 `capability-catalog.ts`；MCP 工具面不存在且无后门 | `02-control/control-plane.md` §2 | `tools/list` + 负例 |
| I17 | 越界非 `read`（`safeDegrade` 外）出卡且单次 CAS；`intent` 败拒执行、`result` 败 `result_unknown` 熔断 | `02-control/control-plane.md` §5、§7 | 状态机 + 注入 |
| I18 | 平台写守 Grant 且高敏默认 `watch`；未授权写端点由 CDP 闸门挂起；绑实体无规则披露 `entity_bound_no_endpoints` | `02-control/control-plane.md` §4、§6 | 越界 / 离开 / 闸门 |
| I19 | 审计只追加无删改，全记非 `read`/闸门/收回（文本永留；媒体按常量轮转） | `02-control/control-plane.md` §7 | 哈希链断言 |
| I20 | 登录态锁 `Partitions/`，凭据仅 `safeStorage`；敏感输入 `[REDACTED]`+HMAC；遮罩败禁降级 | `02-control/security.md` §2、`02-control/control-plane.md` §8 | 金丝雀 + PII 扫描 |
| I21 | `page.evaluate` 默认关，进入 `pkg.entityBindings` 的关联会话永久锁死不可开 | `01-browser/session-model.md` §2、`02-control/security.md` §2 | 绑定负例 + E2E |

## 3. 插件、伴生与脚本（I22–I27）

| ID | 硬约束 | 出处 | 验证 |
| --- | --- | --- | --- |
| I22 | 钉版脚本仅跑页外断网无 Node 驱动器、零模型；页面枚举不到探针与 SDK | `03-packages/packages.md` §6 | 断网 + `probe.html` |
| I23 | main world 仅内置签名请求（及审批 `adapter.js`）与只读垫片，结构化传参禁拼串、零全局暴露 | `03-packages/packages.md` §2、`02-control/security.md` §2 | 注入 + 零暴露 |
| I24 | 插件按 `id@ver` + 整目录 `sha256` 钉版，运行前验签验哈希、冻结依赖 | `03-packages/packages.md` §4 | 篡改 + 升级隔离 |
| I25 | 采集/脚本失败归六类（`login_required`/`challenge`/`wrong_shop`/`timeout`/`drift`/`script_error`），禁死循环重试 | `03-packages/packages.md` §6、`03-packages/companion-rpa.md` §4 | 六类映射 |
| I26 | 身份与健康仅真实宿主探测写入，禁测试桩进生产，不明确一律 `unknown` 拒执行 | `01-browser/session-model.md` §4、`03-packages/companion-rpa.md` §3 | 真机冒烟 |
| I27 | 响应与下载严验字节上限与 Schema，超限拒收禁截断落盘 | `03-packages/companion-rpa.md` §3、`03-packages/packages.md` §6 | 超大响应负例 |
