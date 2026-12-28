# 0033 — 多签名订阅源、`author + public/private` 橱窗与双向跨包伴生协议

> **定位**：开源底座多签名订阅源、`author`+`public/private` 橱窗与平台无关双向跨包伴生协议（`peerExports`/`peerAccess`）施工规格。
> **不管**：行业插件实现、领域口径与商业定价（归外部插件仓）；既有单包验签与三原语正文（`docs/design/03-packages/packages.md`、`docs/design/03-packages/companion-rpa.md`）。

状态：进行中（P0–P2 已实施，正待最终联调验收与设计文档回写后退役归档）。

## 1. 背景与目标

现行底座存在两处结构限制：① `apps/desktop/src/main/plugins/packages/store.ts` 仅对接单一公开 `registryUrl`、`registry.ts` 只存单一 `lastCatalogSeq`，无法支持社区自定义源或官方「公开橱窗 + 私有源解锁」；② 插件强隔离导致无法将「公开主插件（存储/UI/MCP）」与「私有轻量伴生插件（采集投递/受控探测）」安全解耦。本规格严守 `I1–I27`、`S1–S8` 与零行业硬编码。

## 2. 多签名订阅源与 `author + public/private` 橱窗

### 2.1 信任模型、凭据与防回滚（严守 S1 / S8 / I16）

- **默认与自定义源（`human-only`）**：内置 `official-public`（默认 `DEFAULT_PACKAGE_REGISTRY_URL`，锁内置 `OFFICIAL_PACKAGE_TRUST_ROOTS`），设置页可改 URL/重置或增删多源（`pkg_feed_*` 全程 `human-only`，MCP 不可见）。
- **强制 Ed25519 双层验签**：
  - `trustMode: 'official'`：使用内置 `OFFICIAL_PACKAGE_TRUST_ROOTS`（同时覆盖官方公开源与多官方私有源，零冗余警示）。
  - `trustMode: 'custom-key'`：添加源时显式配该源专属 `customTrustRoot: { keyId, publicKeyPem }`（**禁覆盖内置官方 `keyId`**），UI 标「自定义源」，仍强验 `catalog.json.sig` + 单调 `seq` + `.meta.json` + 双哈希 + 权限 Diff。
- **凭据、重定向与源隔离**：
  - 源元信息存 `app_settings['pkg.feeds']`；可选 `Bearer Token` 经 `safeStorage` 加密存储（不可用 fail-closed，永不回显，守 S1/I20）；带鉴权请求须用 `redirect: 'manual'` 显式处理 ≤5 跳，仅同源附带 `Authorization`，跨域严格剥离或拒止（可确定性单测）。
  - `registry.json` 无损升级 `lastCatalogSeqByFeed: Record<string, number>`（旧 `lastCatalogSeq` 归 `official-public`）；已安装包记 `feedId` 与 `trustMode` 防跨源覆盖；`CompanionHost` 按包实际来源源注 `GINKO_PACKAGE_REGISTRY_URL`，**绝不透传私有源 Token**。
  - CRL 合并生效（官方 CRL 拉闸所有官方签名包，自定义源 CRL 仅拉闸本源包）；私有源定位为分发门禁而非客户端 DRM。

### 2.2 `author`、`access` 与同信任域解锁

| 项 | 契约 |
| --- | --- |
| `author` | `{ id, name, contact?, url? }`；入 `package.yaml` 白名单与 I24 哈希 |
| `access` | `'public' \| 'private'`（缺省 `'public'`）；`private` 公开橱窗 `versions: []`（带展示 `latest`、`author`/`contact`），**绝不暴露 `.gpkg` 路径** |
| **同信任域解锁** | `official` 源 `private` 橱窗**仅可**由另一 `trustMode === 'official'` 源（内置公钥验签且 `author.id` 一致）合并解锁并锁归属 `feedId`；**禁 `custom-key` 源劫持/覆写/解锁官方目录任一 `packageId`** |
| `pkg-tool` | `scripts/pkg-tool.mjs` 的 `build-registry` 透传 `author`/`access`，增 `--showcase-src <dir>` 仅写展示元数据进公开 `catalog.json`（零私有 `.gpkg`） |

## 3. 平台无关双向跨包伴生协议（`peerExports` / `peerAccess`）

复用回环 MCP + `ControlGate`（零新私有 RPC），以**双向同意 + 绑定域过滤 + 临时会话探测租约**闭合全部跨包场景。

### 3.1 `package.yaml` 双向声明与权限 Diff

```yaml
# 目标主插件（提供方，缺省全部拒绝）
peerExports:
  tools: [example_data_entity_list, example_data_health, example_data_import_file]
  allowShareEntityBindings: true
  trustPolicy: official            # 'official'（默认）| 'any'

# 轻量伴生插件（消费方）
peerAccess:
  targetPackageId: example-data    # 合法包 ID 且 != 自身 id
  tools: [example_data_entity_list, example_data_health, example_data_import_file]
  shareEntityBindings: true
  bindingScopes: [scope-a]         # 可选，按 scopeTag 过滤目标绑定
```

- `packages/desktop-contracts/src/platform-package.ts` 将 `peerExports` / `peerAccess` 入白名单（未知字段 fail-closed）；
- **双向交集**：生效工具严格为 `caller.peerAccess.tools ∩ target.peerExports.tools`；仅当 `target.peerExports.allowShareEntityBindings === true` 且调用方满足 `trustPolicy` 时生效；
- `PackagePermissionDiff` / `StorePackageRiskSummary` 纳入 `addedPeerTools` / `removedPeerTools` / `addedPeerBindingScopes` / `addedPeerExports`，新增即置 `hasRiskExpansion: true`。

### 3.2 契约扩展、控制面特例、临时探测租约与窄桥

1. **按 `scopeTag` 隔离共享绑定**：`packages/desktop-contracts/src/companion-rpa.ts` 的 `CompanionEntityBindingSyncItem` 与 `apps/desktop/src/main/plugins/packages/entity-bindings.ts`（`pkg.entityBindings`）增可选 `scopeTag?: string`；`companion-capabilities.ts` 按 `peerAccess.bindingScopes` 过滤 `scopeTag`，仅授命中会话 × 本包 `manifest.origins` 的最小采集 Grant。
2. **专用 `peer` Grant、`ControlGate` 极窄特例与宿主签认**：
   - `packages/control-plane/src/grants.ts` 增 `createCompanionPeerGrant`（`source: 'peer'`）授交集工具与命中 `sessions`/`entities`（外部请求/卡片/预设仍禁写档长期 Grant）；
   - `packages/control-plane/src/policy.ts` 仅对 `clientRole === 'companion' && grant.source === 'peer' && tier === 'data.write'` 命中显式工具与作用域时免确认卡（**严禁**放宽 `platform.write`/`system`/外部客户端），两阶段审计照常；
   - `apps/desktop/src/main/plugins/packages/companion-tools.ts` 经 `x-ginko-control-secret` 转发时注入宿主签认 `caller: { kind: 'peer_companion', clientId, peerPackageId }`，供目标伴生校验落盘位于 `<userData>/runs/rpa-<caller.clientId>/`；任一方停包即吊销（fail-closed）。
3. **受控交互动作与未绑定会话临时只读租约（`rpa_companion_control`）**：
   - `CompanionControlAction` 扩展为 `'run_now' | 'pause' | 'resume' | 'update_plan' | 'sync_bindings' | 'invoke_action'`；`CompanionControlRequest` 增可选顶层 `sessionId?: string`；`CompanionControlResult` 增可选 `data?: unknown`（受控转发 ≤1MiB JSON，禁含密文）；
   - 当人经工作台发起 `action: 'invoke_action'` 并显式指定 `sessionId`（如在绑店前对新会话做身份探测或拉取子账号）时，`companion-capabilities.ts` 在调用期间为该伴生签发**瞬时单会话只读 Grant**（仅限 `[sessionId] × peer.manifest.origins`，能力闭集仅 `tab_{list,open,close}`/`page_wait`/`platform_{identityProbe,signedFetch}`，零写/零 `page_act`/零 `page_evaluate`），并在 `finally` 立即吊销（绝不持久化，超时 ≤30s）。
4. **拓扑启动、绑定推送与窄桥投影**：
   - `CompanionStateReport` 增可选有界 `meta?: Record<string, unknown>`（≤4KB 清洗 JSON，供伴生上报通用能力描述）；
   - `companion-host.ts` 的 `syncStartedPackages` 按 `peerAccess` 拓扑序先启主包再启伴生；`ginko:packages/bindings-changed` 向关联伴生异步推送 `sync_bindings`；停/卸主包前检查关联伴生活跃任务；
   - `PluginHostState` 增 `peerPackages?: readonly PeerPackageRuntimeView[]`（含关联已启动包的 `packageId`、`display.portals`、`origins`、`platforms` 与 `companion` 含 `meta`）；`apps/desktop/src/adapters/electron/plugin-ipc.ts` 放行主插件调关联伴生 `rpa_companion_{control,status}`，并在 `tab_open` 合并关联包 `manifest.origins`；`PLATFORM_PRIMITIVES` 仍严锁 `input.packageId === packageId`。

## 4. 实施落点、红线与验收

- **P0（契约/控制面/多源）**：`packages/desktop-contracts/src/{platform-package,packages,protocol,companion-rpa}.ts`、`packages/control-plane/src/{capability-catalog,tool-schemas,grants,policy}.ts`、`apps/desktop/src/main/plugins/packages/{registry,catalog-validation,store,store-helpers,store-install,entity-bindings}.ts`（含 `safeStorage` 凭据存储）、`scripts/pkg-tool.mjs`。
- **P1（双向 `peerAccess` 宿主）**：`apps/desktop/src/main/plugins/packages/{companion-capabilities,companion-host,companion-discovery,companion-tools,index}.ts`、`apps/desktop/src/adapters/electron/plugin-ipc.ts`。
- **P2（壳层/网页商店）**：`apps/desktop/src/shell/components/settings/sections/PackagesSection.vue`、`apps/desktop/src/shell/composables/usePackages.ts`、`apps/desktop/src/shell/components/dialogs/PackageInstallDialog.vue`、`apps/store-web/store.js`。
- **红线**：零商业耦合；`pkg_feed_*` 与 `rpa_companion_control` 恒 `human-only`；Token/私钥永不落明文/日志/快照/子进程；同步 `check:caps` 与 `docs/state/status.md`；`registry.json` 无损兼容旧版。
- **验收**：① `private` 橱窗禁直下，配 `official` 私有源 + Token 解锁，`custom-key` 禁劫持官方包，跨域跳转不泄 `Authorization`；② 多源分源防回滚、同 `packageId` 归属锁、自建公钥不污官方 `keyId`、按源下发 `GINKO_PACKAGE_REGISTRY_URL`；③ 双向 `peerExports ∩ peerAccess`、`scopeTag`/`bindingScopes` 隔离、`peer_companion` 签认免卡审计、未绑定会话 `invoke_action` 瞬时只读 Grant 并在 `finally` 吊销、拓扑启动与 `sync_bindings` 全通，越界/停包 fail-closed；④ `pnpm run check` + `pnpm run build` 全绿。
