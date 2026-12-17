# Ginko 示例平台插件（`examples/hello-plugin`）

本目录提供开源底座自带的零构建、零外部依赖全栈参考插件 `hello@1.0.0`，同时作为底座 `m1:check` / `self-test` 验证 `ginko-pkg://` 沙箱视图、伴生进程生命周期、动态 `<pkg>.*` MCP 工具网关与 `SIGKILL` 故障隔离的标准夹具。

## 1. 目录结构

- `hello@1.0.0/package.yaml`：平台包白名单清单（`id: hello`、`sdk: 1`、`components` 含 `platform`、`endpoints` 与 `ui`）
- `hello@1.0.0/endpoints.yaml`：声明式只读 HTTP 端点清单（供 `platform.signedFetch` / `platform.identityProbe` 校验）
- `hello@1.0.0/ui/`：受控 `ginko-pkg://hello/` 静态视图（严格 CSP，经 `window.ginkoPlugin` 窄桥调用 `getHostState` / `onHostState` / `invoke`）
- `hello@1.0.0/companion/`：独立 Node 24 伴生子进程（连接 `GINKO_MCP_URL` 上报状态并注册动态工具 `hello.ping` / `hello.bindEntity`）

## 2. 本地联调外部自定义插件

在开发独立于本仓库的第三方或私有全栈插件时，可通过以下非打包开发态环境变量将其注入 `pnpm run dev` 的内置签名商店与热重载链路：

```sh
GINKO_DEV_PACKAGES_DIR=/path/to/my-packages \
GINKO_DEV_PLUGINS_DIR=/path/to/my-plugins \
pnpm run dev
```

- `GINKO_DEV_PACKAGES_DIR`：存放 `<id>@<semver>/package.yaml` 清单包的父目录（未设置时默认为 `examples/hello-plugin`）。
- `GINKO_DEV_PLUGINS_DIR`：可选，编译型插件的工程目录；打包商店时会自动合并 `<dir>/<id>/dist/{ui,companion,runtimes}`，且 `dist/` 重新构建后本地商店会自动重签并递增 `seq`。
