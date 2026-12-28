# 伴生进程协议、动态工具网关与托管契约

> **定位**：平台无关的「底座 ↔ 插件伴生进程」协议——职责切分、`CompanionHost` 托管、声明式只读三原语、采集调度防护、会话锁同步与动态 `<pkg>_*` 网关。
> **不管**：包验签与组件图（`packages.md`）；控制面策略与审计（`../02-control/control-plane.md`）。

状态：现行（`CompanionHost` 生命周期托管、声明式只读三原语、实体绑定会话锁与动态 MCP 网关已落地）。

## 0. 速览

- **职责切分**：底座持分区、验签三原语、`ControlGate` 网关与 `pkg.entityBindings` 锁；伴生进程独立承载插件采集编排与本地数据存储（§1）。
- **托管与三原语**：`CompanionHost` 随启包拉起、最小环境变量与退避重启不伤浏览（§2）；三原语强校签名包声明（§3）。
- **调度护栏与桥接**：身份预检、限流与失败暂停（§4）；经 `reportState` 动态注册 `<pkg>_*`、经 `syncBindings` 同步会话锁（§5）。

## 1. 拓扑与职责边界

伴生进程是随平台包分发的独立无头 Node 子进程（最小示例见 `examples/hello-plugin/hello@1.0.0/companion/`）：网页取数经回环 HTTP MCP 调底座三原语；本地状态独占 `<userData>/plugin-data/<id>/`，零 Electron 依赖、零独立登录态。

| 职责面 | 归属 | 红线 |
| --- | --- | --- |
| 分区/代理、OSR、验签、三原语、`ControlGate`、`pkg.entityBindings` | 底座（`apps/desktop`） | 禁耦合插件内部数据库；禁平台硬编码轮询；绑实体永久锁 `page_evaluate`（I21） |
| 定时调度、水位补漏、限流、文件完整性校验、动态 `<pkg>_*` 处理 | 伴生（`companion/`） | 禁直读分区 Cookie；禁死循环重试（I25）；禁绕过 `ControlGate` 对外暴露无鉴权口 |
| 插件工作台视图渲染（`ginko-pkg://<id>/`） | 插件前端（`ui/`） | 零 Node/持久化 Cookie；仅经 `window.ginkoPlugin` 白名单调 `ControlGate` |

## 2. 按需托管生命周期（`CompanionHost`）

驻留 `packages`（`required: false`）插件内，守 A3/A5：

1. **按需发现与串行生命周期锁**：仅扫描已启动主包伴生（`companion/companion.json`），按 `companionId` 串行加锁；启停关联 `extendsPackage` 扩展时自动优雅重启主伴生并刷新 `GINKO_PLUGIN_EXTENSIONS_JSON` 与聚合授权（合并扩展的 `origins` 与 `download.allowedHosts`）。
2. **最小环境、V8 堆护栏与凭据**：以 `ELECTRON_RUN_AS_NODE=1` 拉起内嵌运行时并注入 `--max-old-space-size=<MiB>`（默认 `1024`，夹取 `256..4096`），仅传白名单环境变量（`GINKO_MCP_URL` / `GINKO_COMPANION_TOKEN_FILE` / `GINKO_COMPANION_CONTROL_SECRET` / `GINKO_PLUGIN_DATA_DIR` / `GINKO_PLUGIN_RUNTIME_DIR` / `GINKO_PLUGIN_EXTENSIONS_JSON` 等，**禁整包继承宿主环境**）；管道捕获 `stderr` 环形缓冲脱敏入诊断；令牌仅授心跳与已绑会话只读采集 Grant。
3. **心跳、退避与可靠回收**：30s 心跳；异常退出按 `[1s, 3s, 9s]` 退避重启，连续 3 次转 `degraded` 卸载动态工具；停包/升级/退出发 `SIGTERM` 等待并 `SIGKILL` 兜底，吊销令牌零孤儿进程。

## 3. 声明式只读三原语（I11 / I21 / I23 / I26 / I27）

仅认 Ed25519 验签且过 I24 的签名包声明，强制校验 `callerPackageId === input.packageId`（或目标包为调用主包已启动的官方 `extendsPackage` 扩展包），禁裸 URL/任意 JS；仅在后台 OSR 自有页或有效借出页运行，不抢焦不碰未借 ①：

| 原语（档位） | 入参 | 宿主校验与执行 | 返回 |
| --- | --- | --- | --- |
| `platform_identityProbe`（`read`） | `{sessionId,packageId,platformId,tabId?,endpointId?}` | 查后台 URL、CSRF Cookie **存在性**（禁明文）与只读身份端点；真探测回写 `SessionRegistry`，不明一律 `unknown`（I26） | `{health,csrfPresent,identity?,checkedAt}` |
| `platform_signedFetch`（`act`） | `{tabId,packageId,endpointId,params?,body?}` | 验调用包归属 → 验目标页当前 `origin === url.origin ∈ allowedOrigins` → `effect==='read'` → 验参注非 `httpOnly` CSRF → 瞬时 attach 流式 `ReadableStream` `maxBytes` 截断后 detach → 强制执行 `response.schema` 校验（I27） | `{status,contentType,data?,artifactPath?,sha256?,bytes,untrusted:true}` |
| `platform_downloadFile`（`act`） | `{sessionId,packageId,url,expectedSourceId?,suggestedFilename?}` | 仅 `https:` + 每跳 DNS 解析反重绑定（拒私网/回环/IPv6 SSRF）+ 超时中断 → `allowedHosts` → 同源 `include`/跨域 `omit` ≤5 跳 → 流式落 `runs/` 算 `sha256` 超限即删 | `{artifactPath,sha256,bytes,mime}` |

## 4. 伴生调度与防错护栏

伴生执行采集任务时遵循统一护栏：每轮采集前先调 `platform_identityProbe` 核验当前会话真实账号身份，若与绑定实体失配或返回 `unknown` 则立即中止（`wrong_shop` / `login_required`，零下载零写入）；同 `sessionId` 串行复用后台 OSR 标签并施加令牌桶限流；遇到六类失败（`login_required` / `challenge` / `wrong_shop` / `timeout` / `drift` / `script_error`，I25）一次即暂停计划并上报 `pauseReason` 与关联 `pauseSessionId`，待人工在对应身份页完成验证后恢复。

## 5. 双向状态桥、会话锁与动态 MCP 网关

1. **状态与动态工具（`rpa_companion_reportState`）**：仅上报计划摘要、心跳、`controlEndpoint`、`tools[]` 与有界 `meta`（**严禁上报 `entityBindings`**，堵死伴生自签持久化 Grant）；`CompanionToolRegistrar` 校 `${packageId}.` 前缀、禁 `human-only` 与覆写静态能力后注入 `CapabilityRegistry`，调用经 `ControlGate` 审批审计后带 `x-ginko-control-secret` 回环转发，停包即时卸载。
2. **会话锁（`rpa_companion_syncBindings`，`human-only` + `plugin_ui`）**：仅允许人工或经宿主签认的本包 `plugin_ui` 调用（伴生凭据禁止自签）；关闭新绑定 `sessionId` 的 `policy.evaluate` 并写审计（I21），写入 `app_settings['pkg.entityBindings']`、刷新 `entityRef→sessionId` 反查与最小采集 Grant，广播 `ginko:packages/bindings-changed`。
3. **下行控制（`human-only` + `plugin_ui`）**：工作台经 `window.ginkoPlugin.invoke`（独立 `plugin_ui` 身份且强校 `isPackageStarted`）切会话打开后台页；计划操作与受控探测（`run_now | pause | resume | update_plan | sync_bindings | invoke_action`）经 `rpa_companion_control` 转发伴生。
