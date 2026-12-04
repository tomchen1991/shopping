# 订购小屋

面向个人收藏的订购管理应用。身份验证通过后，可登记感兴趣的电子产品、游戏与手办，上传本地封面，记录普通购买或预订付款，以及确认收货、查看持有物或取消尚未收货的购买。金额固定为 CNY。收货后可把收藏摆进 2D 等距房间：电子产品放桌面、游戏放媒体架、手办放展示柜。房间默认私有；开启分享后，持有链接的访客只能查看摆出的展品。

云端 agent 可通过 Worker 的 `/api/mcp` 查询和登记订购，不依赖前端登录。配置与验收见 [MCP 接入说明](apps/api/MCP.md)。

## 本地验收

需要 Node.js 22.12+ 和 pnpm 12.23.0。首次安装依赖和下载测试浏览器需要网络，无需 Cloudflare 账号、生产密钥或云资源。

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm test
pnpm test:e2e
```

- `pnpm build` 分别生成 `apps/web/dist/`（Pages 静态资源）和 `apps/api/dist/`（Wrangler dry-run Worker bundle，不部署）。也可单独运行 `pnpm build:web` 或 `pnpm build:api`。
- `pnpm test` 检查健康响应和跨域限制，并在临时空库应用 D1 迁移，使用本地 Worker、D1 和 R2 验证管理 API、房间摆放资格、分享最小载荷和封面撤销。
- `pnpm test:e2e` 准备 Playwright Chromium Headless Shell，自动启动构建后的静态前端（4173）和仅在回环地址监听的测试 Worker（8791）。测试 Worker 使用独立的临时 D1 和 R2；真实浏览器使用仅测试端识别的 Cookie 验证三类商品、本地封面、预订付款、收货、取消、房间摆放、匿名查看、撤销分享和未验证会话访问限制，也保留跨源健康检查及重试测试。这两个端口应空闲。在缺少 Chromium 系统库的 Linux 主机上，先运行 `pnpm exec playwright install-deps chromium`。

## 本地开发

在两个终端分别运行：

```sh
pnpm --filter @order-room/api dev --ip 127.0.0.1 --port 8787
pnpm --filter @order-room/web dev --host 127.0.0.1 --port 5173 --strictPort
```

打开 `http://127.0.0.1:5173`。Worker 的 `GET /api/health` 返回 `{"status":"ok"}`，表示 Worker 正在处理请求，不测试数据库或桶的可读写性。`apps/api/wrangler.jsonc` 配置了 D1（`DB`）和私有封面桶（`COVERS`）绑定，Wrangler 本地模式使用本地模拟资源。

如需初始化本地开发库，运行 `pnpm --filter @order-room/api exec wrangler d1 migrations apply DB --local`。管理路由及请求字段见 [API 文档](apps/api/README.md)。

## 部署边界

- Pages 构建命令为 `pnpm build:web`，输出目录为 `apps/web/dist/`。生产浏览器从 `https://shopping.falsita.cn` 同源调用 `/api/*`，由 Worker Route 转发；不要为生产前端设置 `VITE_API_BASE_URL`。分享页面 `/room/:token` 使用 Pages 默认 SPA 回退。
- 生产 Worker 使用独立 D1 和私有 R2；本地 D1 仍使用占位 ID。站内登录与 24 小时活动续期的配置步骤和前端调用约定见 [API 文档](apps/api/README.md)。
- 健康检查始终公开；房间与展品封面仅可凭房主主动开启的分享链接读取。关闭会使原链接失效，但无法撤回访客已经查看或保存的内容。
