# 云端 agent 接入订购小屋

| 连接项 | 值 |
| --- | --- |
| URL | `https://shopping.falsita.cn/api/mcp`（发布后） |
| Transport | **Streamable HTTP**，不是 stdio 或旧式 SSE |
| 凭证 | 在连接器的密钥设置中注入 `Authorization: Bearer <token>` 请求头 |

这是给房主自己的服务端 agent 使用的连接。每次请求独立鉴权；不需要浏览器 Cookie、验证码、Cloudflare API Token，也不接受 URL 参数传密钥。客户端须支持自定义请求头；本端点不提供 OAuth 登录或自动注册。

## 启用与撤销

1. 生成一个高熵随机密钥（例如 `openssl rand -hex 32`）。将同一个值分别保存为 Worker 的 `MCP_READ_TOKEN` secret 和连接器的只读密钥，不要写进代码、提示词、URL 或日志。
2. 如需写入权限，配置 `MCP_WRITE_TOKEN`（同时具备读写权限）。只配其中一个或两个都配均可；两个都未配置时接口返回 `503`。删除或轮换对应 Worker secret 后，旧值立即失效，不影响浏览器会话。
3. 本地开发可把密钥放在已忽略的 `apps/api/.dev.vars`，运行 `pnpm --filter @order-room/api exec wrangler d1 migrations apply DB --local`，再用 `pnpm --filter @order-room/api dev --ip 127.0.0.1 --port 8787` 启动。

**生产发布（由维护者执行，会更改云资源）：** 现有 `shopping.falsita.cn/api/*` 路由已包含 MCP。先 dry-run 和检查迁移；确认后将 D1 迁移应用到生产（包括 `0006_mcp_requests.sql` 和 `0007_budget_adjustments.sql`），发布 Worker，再设置密钥：

```sh
pnpm --filter @order-room/api exec wrangler deploy --dry-run --env production
pnpm --filter @order-room/api exec wrangler d1 migrations apply DB --remote --env production
pnpm --filter @order-room/api exec wrangler deploy --env production
pnpm --filter @order-room/api exec wrangler secret put MCP_READ_TOKEN --env production
# 可选写权限：wrangler secret put MCP_WRITE_TOKEN --env production
# 撤销写权限：wrangler secret delete MCP_WRITE_TOKEN --env production
```

## 可用工具

| 权限 | 工具 | 用途 |
| --- | --- | --- |
| 读 | `list_products`、`get_product` | 按名称片段 `query` 或 `category` 查候选，再用 `productId` 读详情。 |
| 读 | `list_purchases` | 跨商品跟单，可按 `productId`、`status` 筛选。`missingBalanceOnly: true` 只返回待收货且**还没记尾款**的预订，已记 0 分不算；不推断应付金额。 |
| 读 | `list_holdings` | 查看已收货入库的物品和对应购买 ID。 |
| 读 | `get_annual_budget` | 查房主的年度预算、已登记金额及余额；省略 `year` 查北京时间今年，或传四位整数年份查指定年。 |
| 写 | `create_product` | 先查重，再用 `name`、`category` 建档；可选 `link`、`targetPriceCents`、`tags`、`interestReason`、`requestId`。 |
| 写 | `record_purchase` | 在已选 `productId` 下登记 `shop` 及付款：`kind: regular` 填 `amountCents`；`kind: preorder` 填 `depositCents`，可选 `balanceCents`、`requestId`。 |
| 写 | `record_balance` | 按 `purchaseId` 为待收货预订登记或更正 `balanceCents`，不扣款。 |
| 写 | `receive_purchase` | 经用户确认后按 `purchaseId`、`receivedDate`（`YYYY-MM-DD`）收货；重复调用保留首次日期，只产生一个持有物。 |

- `tools/list` 只公布当前凭证有权调用的工具。写入仅限本应用 `owner` 的台账；不能付款、取消、删除、公开分享或执行任意管理请求。
- 所有金额都是 **CNY 整数分**。重名商品或多笔待收订单须先请用户选定 ID，不要猜测。
- `create_product` 和 `record_purchase` 支持可选的 `requestId`（任意非空字符串，最长 128 字符）。传入后，相同工具、房主、键和输入返回同一条记录的当前状态；换参数复用会报 `idempotency_conflict`。
- 三个列表均支持 `limit`（默认 20，最大 50）与 `offset`，响应的 `nextOffset` 为 `null` 表示没有下一页。工具业务错误在 `result.isError` 与 `content` 中；不能仅看 HTTP 200。

## 年度预算

「今年预算还剩多少？」调用 `get_annual_budget`，参数 `{}`；查指定年份传 `{"year": 2028}`。每个自然年额度为 **20,000 元**。北京时间（UTC+08:00）1 月 1 日零点切换，余额与超支均不结转，不删除历史订单，也不阻止超额记账。余额按订单和该年的对账调整实时计算，跨年不需要定时任务。

结果包含 `year`、`timeZone`、UTC 时间范围 `[from, toExclusive)`、`basis: "order_created_at"` 和 `currency: "CNY"`。`budgetCents` 是额度，`recordedCents` 是未取消订单的已登记金额，`balanceAdjustmentCents` 是该年的余额调整（无调整为 0），`remainingCents = budgetCents - recordedCents + balanceAdjustmentCents`（可为负）；金额均为整数分。`orderCount` 是计入的订单数，`missingBalanceCount` 是其中尾款仍为空的预订数，已记 0 分不算缺失。

按**订单创建年份**归属，不按收货或实际付款年份。比如 12 月建单、次年 1 月才补录尾款，这笔尾款会更新上一年的已登记金额，不占用新年预算。历史查询反映当前台账，不是当时的结账快照。

`0007_budget_adjustments.sql` 应用时，以房主当时的订单为准，一次性将 **2025 年剩余额度对到 1,600 元**。调整不产生购买记录，不计入消费，也不结转。之后若补录属于 2025 年的尾款，仍从这笔余额扣除。

## 连接验收

使用连接器的「列出工具」，或先用下列只读请求检查握手（`MCP_URL`、`MCP_TOKEN` 由本地环境提供）：

```sh
curl --fail-with-body -sS "$MCP_URL" \
  -H "Authorization: Bearer $MCP_TOKEN" \
  -H 'Content-Type: application/json' \
  --data '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"order-agent","version":"1"}}}'
```

支持协商 `2025-11-25`、`2025-06-18`、`2025-03-26`、`2024-11-05`。无需 `Mcp-Session-Id`；`notifications/initialized` 返回空的 `202`，请求以 JSON 响应，独立 GET 流和 DELETE 返回 `405`。

用下面的 JSON-RPC 消息验收实际查询（成功时读取 `result.structuredContent.purchases`）：

```json
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_purchases","arguments":{"missingBalanceOnly":true}}}
```

`401` 检查连接器的请求头与密钥是否有效；`503` 检查 Worker 的 MCP secret 配置；该端点不依赖站内验证码服务。
