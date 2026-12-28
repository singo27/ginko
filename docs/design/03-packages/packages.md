# 平台插件、声明白名单、脚本运行时与组件图

> **定位**：全栈插件模型、签名请求/`adapter.js`、写动作、Ed25519 签名商店与钉版启停、档位推导/WebMCP、页外脚本运行时边界（草案）、声明白名单与组件图。
> **不管**：伴生托管与三原语（`companion-rpa.md`）；宿主挂载（`../host-composition.md` §9）。

状态：现行（商店验签、启停、组件图与 `ginko-pkg://` 隔离插件容器已落地；写动作、WebMCP 与脚本驱动器作草案）。

## 0. 速览

- **协议化插件解耦**：平台插件包含白名单声明（`package.yaml`/`endpoints.yaml`）、`ginko-pkg://` 隔离 UI 与伴生子进程，参考实现见 `examples/hello-plugin/hello@1.0.0`（§1）。
- **商店与启停**：Ed25519 离线签名静态源 + 整目录 `sha256`（I24）；安装 ≠ 启动，停包与卸载保留 `plugin-data/<id>/`（§4）；工具档位由 `uses` 强推（§5）。
- **脚本与组件图**：页外断网驱动器与六类失败码（I22/I25，§6）；manifest/`endpoints.yaml` 校验（§7–§8）；组件图与可逆子 fiber 见 §10。

## 1. 全栈插件与领域解耦模型

- **平台包 / 全栈插件**（最小参考见 `examples/hello-plugin/hello@1.0.0`）：通过 `package.yaml` 声明站点 `origins`、身份、只读端点与组件图，自带 `ui/`（挂载于 Layer 1 `ginko-pkg://<id>/`）与可选 `companion/`（独立子进程，动态注册 `<pkg>_*` 工具并管理 `<userData>/plugin-data/<id>/`）。
- **领域声明与平台解耦**：`sources/*.yaml` 中的业务实体标识遵循 `<domain>.<entity>` 规范，使多平台采集插件可向同一领域模型对齐，而浏览器底座保持零行业业务耦合。

## 2. Main World 与 `adapter.js`（草案）

默认禁包 JS 进 main world。签名接口走通用签名请求：传 `endpointId+params`（禁裸 URL），`main` 校归属/`effect`/`origins`/参数后，**单次瞬时 attach CDP → `Runtime.callFunctionOn` 调原生 `window.fetch` 按 `csrf.source` 填非 `httpOnly` 头（不回 Cookie）→ 立即 detach**（防常驻 CDP 触发站点反调试卡屏），校 `finalUrl.origin` 与 `maxBytes`；`hostFetch` 跨域 `credentials:'omit'` 逐跳验白流式落盘。`adapter.js` 仅限加解密纯函数单文件，M3 审批标红示源码与哈希。

## 3. 结构化平台写动作（草案）

`actions/<id>.yaml` 五段：`params`、`bounds`（Grant 只更紧）、`precheck`（写锁 → 验身份 → 读现值，败 `PRECHECK_FAILED`）、`execute+verify`（单次票据 + 回读）、`compensate`（反向模板落审计）；`money:true` 强 `presence:'watch'`。

## 4. 生命周期、签名商店与启停

- **钉版（I24）**：`<userData>/packages/<id>@<semver>/` 与 manifest 全等；`registry.json` v2（兼容 v1，不入哈希，按 `packagesRoot` 锁串行原子写）存 `lastCatalogSeq`/`activeVersions`/整目录 `sha256`，每次启动重验（不符 `PACKAGE_HASH_MISMATCH`，symlink 拒 `UNSAFE_PATH`）。
- **签名商店与 CRL**：零内置底座，静态源（`catalog.json`+`.sig`、`.gpkg`+`.meta.json`）经内置 Ed25519 公钥环验签、核单调 `seq`、检可选 `revoked` CRL（命中拒装/拒启，刷新自动停包告警）、校 SemVer `minAppVersion`（`comingSoon:true` 拒装）、验双哈希安全解压原子落盘；网页商店仅经 `ginko://pkg/install` 交 `main` 验签出 Diff；延迟 15s + 每 6h 静默检更新，升级/回滚热切伴生留近 2 版。
- **安装 ≠ 启动、卸载与本机草稿**：商店与启停全 `human-only`；`pkg_start/stop` 写 `packages.started` 经子 fiber 挂载，**停包不删库不解绑不关签**；活跃任务拒卸，卸载**永留 `plugin-data/<id>/`**。`pkg_draft` 在 `<userData>/drafts/<id>/` 脚手架清单/端点/`0032` 技能模板（fail-closed），`pkg_trial` 只读试跑闭合与权限 Diff（零写 `packages/` 守 I24）。

## 5. 工具档位推导与 WebMCP

`tools.yaml` 禁自定档位，由 `uses` 强推：`endpoint(read)`/`identity`→`read`、`script`→`act`、`action`→`platform.write`（`packages/desktop-contracts/src/tool-derivation.ts`，仅从 active 节点派生；重名 `tool.name` 二次出现记入 `issues` 不覆写）。WebMCP 按「会话+Origin」挂 `webmcp_<sessionId>_<tool>`，单向收紧档位，返回 `untrusted:true` 并受写闸门监管。

## 6. 页外脚本运行时边界（草案，保留契约）

- **页外断网驱动器（I22）**：`scripts/<id>/` 钉版 ESM（`manifest.yaml` 限单步 60s / 总 600s / 500 步 / 产物 50MB 拒收不截断），执行期零模型零拉取；跑在 `0×0` 隐藏沙箱（`driver:<runId>` 零 Cookie 断网仅放 `ginko-driver:`），跨导航保栈，经 `MessageChannelMain` 注入只读 `sdk: 1` 九域（`nav/dom/input/wait/platform/fetch/download/output/session.info`）。
- **六类失败与证据包（I25）**：`queued → starting → running → succeeded | needs_human | failed(六码) | cancelled`，六码（`login_required`/`challenge`/`wrong_shop`/`timeout`/`drift`/`script_error`）禁死循环重试；`succeeded` 后于 `runs/<runId>/` 剥敏感头组装证据包记 `sourceSha256` 交伴生消费。

## 7. `package.yaml` 声明白名单

真源 `packages/desktop-contracts/src/platform-package.ts`，未知字段 fail-closed 拒载：校 `display.portals[].url` 必为 `https://` 且 `origin ∈ origins`、`download.allowedHosts` 精确 host、`components` 含 `required` `platform` 节点、**`partial` 禁替完整日**。

## 8. `endpoints.yaml` 白名单

真源 `packages/desktop-contracts/src/platform-declarations.ts`：限 `read` 为 `GET/HEAD/POST`、`PUT/PATCH/DELETE` 必 `write`（配 `gate.capability = endpoint:<pkg>.<id>`）、`GET/HEAD` 禁 `body`、合法端口且 `headers` 禁 CRLF/NUL 注入、`csrf.source` 不入日志、`json`/`text` 配 schema、`hostFetch` ≤5 跳验白，超 `maxBytes` 拒收（脚本 `step_timeout_ms ≤ total_timeout_ms`）。

## 10. 平台包组件图（子 fiber 挂载）

### 10.1 节点与键空间

`components[]` 声明 7 类可逆节点（`platform`/`identity`/`endpoints`/`script`/`source`/`action(gated)`/`ui`，非执行体 A5）；`provides` 禁含 `service:`/`domain:`/`tool:`/`gate:`；环、悬空或重键拒载。

### 10.3 激活三态与闭合

`required` 缺依赖返 `PACKAGE_DEPENDENCY_MISSING` 零注册；`optional` 跳过；`gated` 唯一可声明 `gate`，未激活原因闭集 `dependency-missing/not-recorded/approval-required/domain-missing`，由宿主注 `gate:<componentId>` 激活，快照披露 `inactiveNodes`/`inactiveTools`/`toolIssues`。

### 10.4 运行时：子 fiber、串行与可逆

验 `sha256` → 闭合 → `createPackagePlugin` 单子 fiber 依序进 `ctx.effect`，停包 `dispose()` 逆序撤销。按 `id` 串行幂等、每包一活跃版，升级先停旧挂新（**挂新败自动复旧**）；写序「落盘 → runtime → registry → `packages.started`」（败回滚 runtime），重启单包隔离重放；`readyExternalKeys()` 现空集。
