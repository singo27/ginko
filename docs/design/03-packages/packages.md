# 平台插件、官方签名商店、原生运行时与进程内扩展

> **定位**：诚实原生插件模型、Ed25519 官方签名商店（含商店/发版密钥分离）、通用 `nativeRuntimes` 分发、`extendsPackage` 进程内纯 JS 扩展与声明白名单。
> **不管**：伴生托管与三原语（`companion-rpa.md`）；宿主挂载（`../host-composition.md` §9）。

状态：现行（v0.6.0 已落地诚实原生披露、通用 `nativeRuntimes`、`extendsPackage` 扩展与商店/发版密钥分离，并彻底退役 `custom-key`、组件图、`tools.yaml` 与 `pkg_draft`/`pkg_trial`）。

## 0. 速览

- **诚实原生扩展**：平台包声明白名单、`ginko-pkg://` 隔离 UI（独立 `plugin_ui` 身份）与伴生进程，安装前醒目披露 `hasCompanion` / `hasNativeRuntimes` / `extendsPackage`（§1、§4）。
- **官方双轨源与密钥分离**：仅第一方官方 Ed25519 公钥环（商店与发版密钥分离、支持多 `keyId` 平滑轮换），强制整目录 `sha256`、预览/安装一致性校验与禁止降级（§4）。
- **原生运行时与扩展模块**：宿主按 `nativeRuntimes` 代理下载验签旁路二进制注入 `GINKO_PLUGIN_RUNTIME_DIR`；`extendsPackage` 扩展以纯 JS 注入主伴生 `GINKO_PLUGIN_EXTENSIONS_JSON` 进程内加载（§4–§5）。

## 1. 全栈插件与领域解耦模型

- **平台包 / 全栈插件**（最小参考见 `examples/hello-plugin/hello@1.0.0`）：通过 `package.yaml` 声明站点 `origins`、身份探针、只读端点、`nativeRuntimes` 或 `extendsPackage`，自带 `ui/`（Layer 1 `ginko-pkg://<id>/`，独立 `caller: { kind: 'plugin_ui', packageId }` 隔离）与可选 `companion/`（独立子进程，动态注册 `<pkg>_*` 工具并管理 `<userData>/plugin-data/<id>/`）。
- **扩展模块（`kind: extension`, `extendsPackage: <hostId>`）**：零独立进程、零重复 UI，打包单文件纯 JS `extension/index.cjs` 并由宿主验签后通过 `GINKO_PLUGIN_EXTENSIONS_JSON` 交由目标主伴生进程内加载，彻底替代已退役的 `0033` 跨进程 `peerAccess`。

## 2. Main World 与 `adapter.js`（草案）

默认禁包 JS 进 main world。签名接口走通用签名请求：传 `endpointId+params`（禁裸 URL），`main` 校归属/`effect`/`origins`/参数后，**单次瞬时 attach CDP → `Runtime.callFunctionOn` 调原生 `window.fetch` 按 `csrf.source` 填非 `httpOnly` 头（不回 Cookie）→ 立即 detach**（防常驻 CDP 触发站点反调试卡屏），校 `finalUrl.origin` 与 `maxBytes`；`hostFetch` 跨域 `credentials:'omit'` 逐跳验白流式落盘。`adapter.js` 仅限加解密纯函数单文件，M3 审批标红示源码与哈希。

## 3. 结构化平台写动作（草案）

`actions/<id>.yaml` 五段：`params`、`bounds`（Grant 只更紧）、`precheck`（写锁 → 验身份 → 读现值，败 `PRECHECK_FAILED`）、`execute+verify`（单次票据 + 回读）、`compensate`（反向模板落审计）；`money:true` 强 `presence:'watch'`。

## 4. 生命周期、官方签名商店、原生运行时与启停

- **钉版与防 TOCTOU（I24）**：`<userData>/packages/<id>@<semver>/` 与 manifest 全等；单次安全遍历 + 读全量字节计算 `dirSha256` 后再解析 YAML/JSON，打包态彻底禁用无签名 TOFU；Windows/POSIX 均使用 `path.sep` 校路径防穿越；`registry.json` v2 串行原子落盘。
- **第一方签名商店、密钥分离与 CRL**：零内置底座，仅信任第一方官方签名源（公开 + 分桶私有 Bearer，`trustMode: 'official'`，移除第三方 `custom-key`）；商店公钥环（`OFFICIAL_STORE_TRUST_ROOTS`）与桌面发版公钥环（`OFFICIAL_RELEASE_TRUST_ROOTS`，更新真源锁定 `https://ginko.tapi.fun/releases/latest.json`）物理分离并支持多 `keyId` 平滑轮换（当前激活过渡 `keyId = ginko-official-2026`，待离线生成独立主/备密钥对并随客户端发版嵌入新公钥后通过 `--key-id` 无痛切换）；强制核验单调 `seq`、可选 `revoked` CRL、预览与解包后真实 manifest 一致性及禁止升级降级；解包执行大小写不敏感路径去重防 Windows/macOS 覆盖；预览醒目披露 `hasCompanion` / `hasNativeRuntimes` / `extendsPackage`；`store-web` 锁死 `?registry=` 同源白名单并配 CSP。
- **通用 `nativeRuntimes` 分发**：声明在 `package.yaml` 的 `nativeRuntimes[].manifestPath` 随 `.gpkg` 纳入 Ed25519 + `dirSha256` 验签，安装/升级期由底座 `native-runtime.ts` 按 `${platform}-${arch}` 从同源订阅源流式下载、校 `archiveSha256` 与逐文件 `integrity` 后解包至 `<userData>/plugin-runtimes/<pkg>/<rt>@<ver>/<plat>-<arch>/`，底座零具体引擎名称耦合。
- **安装 ≠ 启动与启停热切**：商店与启停全 `human-only`；升级/回滚强制校验无在途伴生任务，并自动失效 `ginko-pkg://` UI 根缓存与重载视图；卸载**永留 `plugin-data/<id>/`**；v0.6.0 已退役 `pkg_draft` / `pkg_trial` 与静态组件图。

## 5. 工具档位推导与 WebMCP

v0.6.0 起退役静态 `tools.yaml` / `components` 派生；插件通过伴生动态 `<packageId>_*` 工具注册（见 `apps/desktop/src/main/plugins/packages/companion-host.ts`）与声明式只读端点（`packages/desktop-contracts/src/platform-declarations.ts`）对外暴露能力。WebMCP 按「会话+Origin」挂 `webmcp_<sessionId>_<tool>`，单向收紧档位，返回 `untrusted:true` 并受写闸门监管。

## 6. 页外脚本运行时边界（草案，保留契约）

- **页外断网驱动器（I22）**：`scripts/<id>/` 钉版 ESM（`manifest.yaml` 限单步 60s / 总 600s / 500 步 / 产物 50MB 拒收不截断），执行期零模型零拉取；跑在 `0×0` 隐藏沙箱（`driver:<runId>` 零 Cookie 断网仅放 `ginko-driver:`），跨导航保栈，经 `MessageChannelMain` 注入只读 `sdk: 1` 九域（`nav/dom/input/wait/platform/fetch/download/output/session.info`）。
- **六类失败与证据包（I25）**：`queued → starting → running → succeeded | needs_human | failed(六码) | cancelled`，六码（`login_required`/`challenge`/`wrong_shop`/`timeout`/`drift`/`script_error`）禁死循环重试；`succeeded` 后于 `runs/<runId>/` 剥敏感头组装证据包记 `sourceSha256` 交伴生消费。

## 7. `package.yaml` 声明白名单

真源 `packages/plugin-sdk/src/manifest.ts`（并由 `packages/desktop-contracts/src/platform-package.ts` 复用），未知字段 fail-closed 拒载：校 `display.portals[].url` 必为 `https://`（本地 `http://localhost` 例外）且 `origin ∈ origins`、`download.allowedHosts` 精确 host、`kind: 'extension'` 必配 `extendsPackage` + 纯 JS `extensionEntry`（限 `.js`/`.cjs`/`.mjs`，禁 `.node`）、`nativeRuntimes[].manifestPath` 必随包落盘。

## 8. `endpoints.yaml` 白名单

真源 `packages/desktop-contracts/src/platform-declarations.ts`：限 `read` 为 `GET/HEAD/POST`、`PUT/PATCH/DELETE` 必 `write`（配 `gate.capability = endpoint:<pkg>.<id>`）、`GET/HEAD` 禁 `body`、合法端口且 `headers` 禁 CRLF/NUL 注入、`csrf.source` 不入日志、`json`/`text` 配 schema（运行期由 `primitives.ts` 强制执行 I27 校验）、`hostFetch` ≤5 跳逐跳 DNS 反重绑定验白，超 `maxBytes` 流式即时中断。
