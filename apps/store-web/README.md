# Ginko 网页版插件商店

零后端、零特权桥的静态插件目录页，只读消费 `scripts/pkg-tool.mjs build-registry` 生成的 `catalog.json`。

## 推荐方式（开箱即用）

运行 `pnpm run dev`：自动生成本地开发 Ed25519 密钥对、打包签名 `examples/hello-plugin/`（可通过 `GINKO_DEV_PACKAGES_DIR` 与 `GINKO_DEV_PLUGINS_DIR` 挂载外部插件仓库）并托管本页与 `/v1/*`（监听变动自动重签并递增 `seq`），桌面端自动切入 `Ginko-Dev` 隔离目录与非打包态生效的 `GINKO_DEV_TRUST_ROOTS_FILE`。
- 全新纯净首启：`pnpm run dev -- --fresh`
- 挂载外部插件源：`GINKO_DEV_PACKAGES_DIR=/path/to/packages GINKO_DEV_PLUGINS_DIR=/path/to/plugins pnpm run dev`
- 联调远程源：`GINKO_PACKAGE_REGISTRY_URL=https://... pnpm run dev` 或 `--no-dev-store`

## 手工独立联调

```sh
node scripts/pkg-tool.mjs keygen --out /tmp/ginko-dev-keys   # 私钥禁入仓
node -e 'const fs=require("fs");fs.writeFileSync("/tmp/ginko-dev-keys/trust-roots.json",JSON.stringify({"ginko-dev-local":fs.readFileSync("/tmp/ginko-dev-keys/public.pem","utf8")},null,2))'
node scripts/pkg-tool.mjs build-registry --src examples/hello-plugin --out apps/store-web/v1 \
  --key /tmp/ginko-dev-keys/private.pem --key-id ginko-dev-local --seq 1
python3 -m http.server 8787 -d apps/store-web
GINKO_PACKAGE_REGISTRY_URL=http://127.0.0.1:8787/v1 GINKO_PACKAGE_STORE_WEB_URL=http://127.0.0.1:8787 \
  GINKO_DEV_TRUST_ROOTS_FILE=/tmp/ginko-dev-keys/trust-roots.json pnpm run start
```
