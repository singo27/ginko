# `@ginko/plugin-sdk`

Ginko 外部插件与开源底座之间的唯一公共跨仓契约包（MPL-2.0，零运行时依赖，独立 semver 发版）。

## 职责边界

- **包含**：伴生进程协议（心跳/动态工具/三原语）、`ginko-pkg://` 插件视图窄桥、协议化 Skill 解析器、插件清单与通用 `nativeRuntimes` / `extendsPackage` 契约、共享错误/会话/代理视图类型。
- **严禁包含**：Electron 壳层布局/窗口/浮层/投影/页面探针等桌面内部类型（归属内部 `@ginko/desktop-contracts`），以及任何行业 ETL / 商业领域口径。
