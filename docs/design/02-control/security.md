# 安全模型（威胁边界与 S1–S8）

> **定位**：`02-control` 威胁模型、不承诺边界与八条安全不变量（S1–S8）权威正文。
> **不管**：Grant/确认卡/写闸门/审计细则（`control-plane.md`）；墓碑（`../01-browser/session-model.md` §3.2）；插件商店与原生运行时（`../03-packages/packages.md` §4）。

状态：现行（M1 S1–S5/S7/S8 商店与回环防线已落地；S6 审批 `adapter.js` 与 M3 供应链草案）。

## 0. 速览

- **威胁与不承诺（§1）**：防御恶意网页、失控 harness、恶意包/脚本、原生 UI 逃逸、备份泄漏与误触六类威胁；明确不承诺对抗硬件指纹反检测、同 OS 用户恶意进程或截图普通 PII 零残留。
- **八条铁律（§2，S1–S8）**：S1 凭据零落盘与金丝雀 · S2 外部 `untrusted` · S3 协议与受控下载三档 · S4 硬件全拒 · S5 隔离探针/插件视图/禁全局 CDP · S6 main world 结构化调用 · S7 `human-only` 与审计不可旁路 · S8 Ed25519 供应链与回环防线。

## 1. 威胁模型与不承诺

- **恶意网页**：隔离探针零暴露（S5）；收回仅认拦截层物理输入；`untrusted` 禁提权（S2）；受控原生 UI 阻断（`../01-browser/tab-model.md` §8）；跨域下载剥 Cookie（S3）。
- **失控 harness / 恶意包**：七档静态写死（S7）、Grant 范围/资金 `watch`、`session.webRequest` 写闸门与 `human-only` 隔离；脚本跑断网沙箱，main world 禁外脚本（S6），伴生限白名单三原语。
- **原生 UI / 备份 / 误触**：选文件转人工不曝路径；宿主运行态与插件数据物理分离、零凭据剥 PII（S1）；三锚点色、跨会话粘贴拦截、错店锁与反向补偿。
- **不承诺**：不承诺对抗网站硬件/渲染级风控追踪；不防御 OS root 与同 OS 用户本机恶意进程；不承诺快照/截图对普通可见 PII 零残留（仅遮罩五类敏感字段）。

## 2. 安全不变量（S1–S8）

- **S1 凭据零落盘与 PII**：cookie/storage 锁 `Partitions/session/<id>/`；代理/站点密码主密钥仅存 `safeStorage`（Linux 无钥匙串禁落明文且读写 fail-closed，密码全量 `human-only`）；配对仅 `sha256`；零模型 Key。宿主存储/审计/日志/MCP 零明文凭据；敏感输入仅 `[REDACTED]`+HMAC，截图遮罩（`control-plane.md` §8）。**金丝雀**：五类敏感输入全链路除 `Partitions/` 外明文命中 0。
- **S2 外部内容不可信**：DOM/快照/响应/导入表/草稿/`reason` 均不可信，MCP 必包 `{ untrusted: true, origin, content }`；六要素卡机械拼装，外部文本禁改档/绕卡；响应与下载严验字节上限与 Schema。
- **S3 导航、受控下载与上传**：仅放行 `http:`/`https:`（`ginko-pkg:` 限插件隔离分区、无网页 referrer 的 `devtools://devtools/bundled/` 限独立 DevTools 窗；M3 预留 `ginko-driver:`），禁 `javascript:`/`file:`/`data:`，超长 URL 拦截审计。受控下载三档（不限未借 ①）：① 主站同源可带 Cookie；② 声明 CDN `credentials: 'omit'` 且 ≤5 跳逐跳重验（`will-download` 亦校验完整重定向链）；③ 未声明外域中止。受控页上传/拖放转 `NEEDS_HUMAN` 由人在 ① 操作。
- **S4 硬件权限默认全拒**：全分区同步拒音视频/通知/剪贴板读/定位/WebUSB/Serial/HID/MIDI，受控页禁弹框；人按「会话 × 站点」选仅这次/本次运行/始终（`media` 分音视频），永久授权落 `policy.devicePermissions[origin]` 并可在地址栏随时撤销。
- **S5 注入面、插件视图、原生 UI 与 CDP**：隔离探针 `sandbox+contextIsolation`（含跨源子帧，校 `sender.id`+`frameTreeNodeId`）；禁 CRX；插件前端驻 Layer 1 `ginko-pkg://<id>/` 内存零 Cookie 分区（锁 `hostname===id`、强 CSP、仅曝 `window.ginkoPlugin` 窄桥按 `sender.id` 强校五类白名单与本地已装 `manifest.origins`，停包即拒）。`page_evaluate` 默认关、绑实体永久锁死（I21）。受控原生 UI 阻断审计，OSR 禁子弹窗；CDP 仅 `main` 按页 attach，**生产禁 `--remote-debugging-port`**。
- **S6 Main World 结构化调用**：仅允许内置签名请求（及 M3 审批 `adapter.js`）经 `Runtime.callFunctionOn` 结构化传参，与只读环境一致化垫片（草案，待 V23，不依赖 CDP）；禁代码拼接与全局暴露。
- **S7 授权与审计不可旁路**：`human-only` 无 MCP/后门（I16）；非 `read` 必先 `audit.intent` 落盘再执行、后写 `audit.result`（败 `result_unknown` 熔断，`control-plane.md` §7）；无归因数据写回滚。
- **S8 供应链验签、CRL 与二进制加固**：插件按 `id@ver`+整目录 `sha256` 钉版（I24，解压按大小写不敏感去重防 Windows/macOS 覆盖）。官方商店仅认内置 Ed25519 公钥环（商店 `OFFICIAL_STORE_TRUST_ROOTS` 与桌面更新 `OFFICIAL_RELEASE_TRUST_ROOTS` 物理分离，默认更新真源锁定 `https://ginko.tapi.fun/releases/latest.json`，打包态硬忽略 `GINKO_UPDATE_CHECK_URL`、`GINKO_PACKAGE_REGISTRY_URL`、`GINKO_PACKAGE_STORE_WEB_URL` 与开发公钥环）；验 `catalog.json.sig` + 单调 `seq` + 可选签名 `revoked` 吊销列表 CRL + `archiveSha256` + 安全解压 + `dirSha256`；网页商店零特权桥，仅经 `ginko://pkg/install` 交 `main` 验签并出权限 Diff（受控标签拦截）；非打包态仅 `Ginko-Dev` 允 `GINKO_DEV_TRUST_ROOTS_FILE` 追加开发公钥（禁覆写官方 `keyId`），打包态硬忽略并剔除自测与 E2E 桥接代码；Electron Fuses 锁死 `EnableNodeOptionsEnvironmentVariable=0`、`EnableNodeCliInspectArguments=0`、`EnableCookieEncryption=1`、`OnlyLoadAppFromAsar=1`（保 `RunAsNode=1`）。回环 HTTP 强校 `Host`、拒 `Origin`、验 Bearer `sha256`；本地代理回环采用 `http://127.0.0.1:<port>` 原生 HTTP 代理强制 407 Basic 随机高熵凭据 `timingSafeEqual` 鉴权（由 Chromium `app.on('login')` 自动回填）后经 RFC 1929 隧道连上游 SOCKS5；stdio 走 `0600` UDS / ACL 命名管道。
