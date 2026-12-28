# 宿主组合：平坦 Bedrock、插件装配与 Seam 契约

> **定位**：`apps/desktop/src/main/` 组装真源——A1–A6、Bedrock B1–B5、16+1 插件、6+1 Seam、`ginko:*` 词表、161 能力归属、启停故障与插件扩展挂载。
> **不管**：容器实现细节（`bedrock/container.ts`）；控制面策略（`02-control/control-plane.md`）；出站推送（`event-plane.md`）。

状态：现行（v0.6.0 已移除 `@ginko/cordis` 独立包，收敛为平坦 `bedrock/container.ts` + 16 常驻插件 + 1 非打包自测插件 + 诚实原生插件容器）。

## 0. 速览

- **三层与铁律**：不可卸载平坦 Bedrock（B1–B5，§2）→ 单一 `hostFiber` → 8 `required` + 8 `optional` + 1 自测插件（零横向 import，A1–A6，§1、§3）。
- **Seam 与事件**：6+1 可逆 Seam（§4）；`ginko:*` 词表真源见 §5.2（`check:host` 校验）。
- **归属与扩展**：161 静态能力分档归属见 §6（`check:caps` 校验），伴生动态注册 `<pkg>_*`；启停故障 §7 · API 面 §8 · 插件挂载 §9。

## 1. 三层结构与铁律（A1–A6）

根 `Context` 承底线，`hostFiber` 挂 16 常驻 + 1 自测插件（局部编号，不扩 I 总表）：**A1** 不可逆时序与安全底线只留 Bedrock；**A2** 副作用经 `ctx.effect` 逆序回滚，**插件间零横向 import**；**A3** `required`(8) 异常 fail-fast，`optional`(8) 隔离记 `app.warning` 不伤浏览收回；**A4** `ControlGate` 首检 `isBound(id)`，未绑返 `STAGE_UNAVAILABLE`；**A5** 严禁外部 JS 进 `main`；**A6** 保持外部契约向后兼容。

## 2. Bedrock 不可逆边界（B1–B5）

`src/main/bedrock/` 零行业语义（模块边界由 depcruise 强制，取消机械行数上限）：**B1 启动门**（单实例锁、`whenReady` 串行日志 → `browser.db` → 对账 → `purgePendingTombstones()` 必先于 `fromPath`）；**B2 会话宿主**（`SessionHost`、分区/保活、`will-download` 委托 `downloadBroker`）；**B3 窗口平面**（`WindowManager`、Z-Order 权威 I9）；**B4 闸门审计**（`ctx.core` 不可旁路 I17/I19）；**B5 三路收回**（`shield`/`catcher`/快捷键直连，同 tick 吊租约 I4）。

## 3. 两档插件与生命周期

单层 `src/main/plugins/<id>/index.ts`（取消 350 行机械切分，以高内聚模块化为准），真源 `mount.ts`：挂载后**循环排空全部 `inertia`** 再读 `fiber.state`（禁单次 `Promise.all`），正常断言无未绑能力；停机统一 `await hostFiber.dispose()`，`before-quit` 设 `quitting` 防重入，12s 内完成 `dispose()` + `diagnostics.flushSync()`；长寿命监听经 `ctx.effect` 成对注卸，`will-download` 仅 Bedrock 注册，被动回调包 `runSystemEventFrame`。

## 4. Seam 契约（6+1）

Definition / Provider / Consumer 三角色分离，注册均经 `ProviderStack` 有序可逆栈绑定调用方 fiber（支持任意乱序 `dispose()` 零泄漏、零复活已卸提供者）；未绑返 `STAGE_UNAVAILABLE`，反查缺返 `NOT_FOUND`（禁猜焦点，I2）。

- **Bedrock 服务**：`core`、`sessionHost`、`windowManager`。
- **6+1 Seam**：`capabilities`（`bind` 静态 / `register` 动态 `<pkg>_*`）、`entityResolvers`（书签/下载/实体绑定）、`projection`、`proxyResolver`（`EffectiveProxy = { config, source:'session'|'software'|'system', label? }`）、`permissionBroker`（**缺省全拒**）、`downloadBroker`（无 Provider `cancel()`）、`writeGateSource`。
- **插件提供**：`startPage`（退 `about:blank`）、`mcpServer`、`testHarness`。

## 5. 内部事件平面（`ginko:*`）

内部 `bedrock/container.ts` 协调事件仅承插件瞬态信号，不入审计（出站流见 [`event-plane.md`](event-plane.md)）。

### 5.2 词汇表（`apps/desktop/src/main/bedrock/types.ts` `HostEvents` 强校验）

前缀 `ginko:`（下同）。**会话**：`session/created`、`updated`、`mounted`、`will-delete`（`serial`）、`deleted`。**标签**：`tab/activated`、`changed`、`did-navigate`、`title-updated`、`open-in-other-identity`、`internal-link`、`mirror-frame`。**窗口**：`window/created`、`closed`、`session-switched`。**客户端/配对**：`client/connected`、`disconnected`、`pairing/revoked`。**包/实体绑定/书签/代理**：`packages/changed`、`packages/bindings-changed`、`bookmarks/changed`、`proxy/profiles-changed`。**生命周期**：`app/before-quit`、`app/close-behavior-changed`。

### 5.3 事件纪律

仅传结构化克隆纯数据；被动回调包 `runSystemEventFrame`；增删事件须同步维护 `bedrock/types.ts` `interface HostEvents` 与收发方（`check:host` 强制校验全部使用点均有声明）。

## 6. 能力归属与分档计数

真源 `capability-catalog.ts`，与 `mount.ts` `ownedCapabilities` 逐条一致（`check:caps` 校验）。

### 6.2 分档计数（161 静态能力 + 动态伴生工具）

**161** = **8 `required`（108）**：`window-ui`(19) + `sessions`(10) + `tabs-navigation`(37) + `tab-lending`(12) + `write-gate`(0) + `permissions`(2) + `control-mcp`(24) + `proxy-pool`(4) + **8 `optional`（53）**：`preferences`(6) + `start-page`(0) + `bookmarks`(9) + `history`(3) + `downloads`(6) + `chrome-import`(3) + `packages`(20) + `diagnostics`(6)。启包后伴生另动态注册 `<packageId>_*`。

## 7. 启动顺序与故障矩阵

**单向启动门**：单实例锁 → `whenReady` → `bootBedrock`（日志 → DB → 对账 → 清墓碑）→ `createBedrockContext` → IPC/菜单 → `mountHostPlugins` → 循环排空 → `windowManager.start()` → 托盘/快捷键。

| 故障 | 语义 |
| --- | --- |
| `required` 插件异常 | fail-fast：`fatal` + `dispose()` + 非零退出 |
| `optional` 异常 / 卸载 | 隔离记 `app.warning`；未绑返 `STAGE_UNAVAILABLE`、下载 `cancel()`、零残留 |
| 伴生或插件视图崩 | 与浏览/收回/撤权隔离，`CompanionHost` 退避重启或标离线 |
| 审计 `result` 失败 | 置 `result_unknown`、熔断非人重试并告警（I17） |

## 8. 插件可见 API 面与外部插件挂载

### 8.1 允许与禁止

内置插件仅可引 `@ginko/{plugin-sdk,desktop-contracts,browser-core,control-plane}` 与 `bedrock/api.ts` 白名单；depcruise 禁插件间横向 import、禁直引 `bedrock/*`、禁注册 `will-download`/快捷键/菜单、禁非 `main` 引 `bedrock`。

## 9. 平台插件与伴生扩展挂载

`packages`（`required: false`）挂 `hostFiber`，以高内聚模块（`store`/`feeds`/`verify-archive`/`native-runtime`/`registry`/`companion-host`/`primitives`/`skills-loader`）统一承接官方签名商店、通用 `nativeRuntimes`、`extendsPackage` 进程内扩展发现、`CompanionHost`、`pkg.entityBindings` 锁与 `<pkg>_*` 动态网关；`WindowHost` 于 Layer 1 挂 `ginko-pkg://<id>/` 隔离视图（独立 `plugin_ui` 身份）。宿主零外部业务引擎与行业 UI 依赖，外部 JS 永不进 `main`（A5）。
