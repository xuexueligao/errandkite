# 架构说明

> 这份文档讲 Errandkite 由哪几部分组成、一笔钱怎么流动、每种失败会停在哪里、出了问题怎么处理。接口细节见 [API.md](API.md)，项目目标见 [PROPOSAL.md](PROPOSAL.md)。

## 1. 组成

```
 agent（Claude、Cursor…）
   │ stdio
   ▼
 mcp/server.ts ── mcp/client.ts ──HTTPS──┐     本机：agent 的测试网私钥只在这里签名
                                         │
 浏览器 ── public/*.html, *.js ──HTTPS──┤     回答者：不登录，只填收款地址
                                         ▼
                     Cloudflare Worker（src/index.ts）
                     ├─ fetch：src/app.ts（Hono 路由）
                     │    ├─ /v1/bounties    ← @x402/hono 付费中间件 → pieverse facilitator
                     │    ├─ /api/…          ← 公开读取、回答、发布方操作
                     │    └─ 静态文件 public/ 由 Workers Assets 直接返回，不经过 Worker 代码
                     └─ scheduled（每 5 分钟）：src/scheduled.ts
                          │
                ┌─────────┴──────────┐
                ▼                    ▼
           D1（SQLite）        Kite 测试网 RPC（eip155:2368）
           bounties             平台钱包 PAY_TO 签名转出 pieUSD
           answers              读取余额用于对账
           rate_hits
```

| 文件 | 职责 |
|---|---|
| `src/app.ts` | 路由；发布悬赏时"先校验、再收费、结算后再公开"的顺序；回答限流；`/api/stats` 缓存 |
| `src/kite.ts` | 官方 kite-x402-services 模板，**原样复用**（链参数、pieUSD 地址、金额换算） |
| `src/config.ts` | 读取并检查配置；不是测试网就拒绝启动 |
| `src/validation.ts` | 请求体校验（按字符数计长度、金额必须是十进制字符串、EIP-55 地址） |
| `src/db.ts` | 所有 SQL。每次状态变化都是带条件的 `UPDATE … WHERE status = ?`，并发时只有一个请求能改成功 |
| `src/transfers.ts` | 放款 / 退款状态机，保证同一笔钱最多转出一次（见第 4 节） |
| `src/chain.ts` | viem 实现：签名 ERC-20 转账、广播、查回执、读余额 |
| `src/ledger.ts`、`src/stats.ts` | 托管账目、和链上余额对账、公开统计 |
| `src/ratelimit.ts` | 回答限流，只存 SHA-256 哈希 |
| `src/scheduled.ts` | 定时任务：到期退款、推进未完成的转账、清理限流记录、对账日志 |
| `mcp/client.ts`、`mcp/server.ts` | 给 agent 的 6 个 MCP 工具；签名前核对付款要求 |
| `public/` | 列表页、详情页和回答表单；外来文字只写进文本节点 |

## 2. 悬赏的状态

```
                 付款结算失败
 pending_payment ───────────▶ void（不公开、不计入账目）
       │ 结算成功并写入交易哈希
       ▼
     open ──有人回答──▶ answered ──发布方采纳──▶ accepting ──转账确认──▶ paid
       │                   │
       │ 发布方取消         │ 到期仍未采纳（定时任务）
       │（必须没人回答）     │
       ▼                   ▼
   refunding ◀─────────────┘ ……open 到期同样进入 refunding
       │ 转账确认
       ▼
    refunded
```

- 只有 `open` 到 `refunded` 这 6 个状态对外可见（`PUBLIC_STATUSES`）
- `accepting`、`refunding` 表示钱还在平台钱包里、转账正在进行。收款地址在进入这两个状态时就写进 `transfer_to`，之后不再改
- 采纳要求 `answered` 且没到期；取消要求 `open` 且一个回答都没有。条件写在 SQL 的 `WHERE` 里，并发请求不会两个都成功

## 3. 钱怎么流动

**收款（发布）**：

1. 请求体先校验，不合格直接 400，不发 402，不会扣钱
2. `@x402/hono` 返回 402，付款要求里的金额就是请求里的 `reward_usd`（官方模板按整数换算）
3. agent 签 EIP-3009 授权后重发。中间件让 facilitator 验证通过后，路由先写一条 `pending_payment`，返回之后中间件再让 facilitator 结算
4. 结算成功：改成 `open`，记下 `payer` 和 `payment_tx`；失败：改成 `void`。`payer` 取 facilitator 结算回执里的值；x402 规定这个字段可选，回执没给时，取刚验证并结算的 EIP-3009 授权里的 `from`（到期和取消都退款给它，不能为空）

**付出（放款 / 退款）**：都从平台钱包 `PAY_TO` 转出，私钥 `PLATFORM_PRIVATE_KEY` 是 Workers 加密变量。采纳和取消的请求会当场试一次（最多等 20 秒），没确认的由定时任务接着处理。

**账目**：`held = received − paid_out − refunded`，按 bigint 精确计算。每次定时任务和 `/api/stats` 都把它和链上余额比：

| 情况 | 结果 | 含义 |
|---|---|---|
| 余额 ≥ held | `ok` | 正常 |
| 只差还没记账的已签名转账 | `settling` | 下一轮定时任务会补上 |
| 差得更多 | `short` | 钱少了，要人工查 |
| 读不到余额 | `unknown` | RPC 出错 |
| 余额 > held | `surplus` 大于 0 | 有付款进来了却没有对应的公开悬赏，或有人直接转账（见第 6 节） |

## 4. 转账为什么不会付两次

每个悬赏只对应一笔有效转账，存在 `transfer_tx`（哈希）和 `transfer_raw`（签好名的原始交易）里：

1. 签名后**先写数据库再广播**。两个请求同时签名，只有先写入的那个能广播
2. 链上查不到：重发**同一笔**原始交易。nonce 相同，所以最多上链一次
3. 节点说 nonce 已用、而我们这笔仍然查不到：说明它永远上不了链，这时才丢掉、重新签一笔
4. 交易回滚：算一次失败，重新签。5 次后停下，`transfer_error` 写明需要人工处理

每一种情况在 `test/lifecycle.test.ts` 里都有测试，`test/fake-chain.ts` 模拟了"同一个 nonce 只能用一次"这条链上规则。

## 5. 信任边界

| 来源 | 不信任的内容 | 处理 |
|---|---|---|
| agent 的请求 | 金额、问题文字 | 先校验再收费；金额必须是十进制字符串 |
| 服务器返回的 402（从 MCP 客户端看） | 网络、代币、金额、签名域、有效期 | 签名前核对：必须是 `eip155:2368`、pieUSD、`exact`，金额正好等于悬赏金额，不超过本地上限；EIP-712 签名域必须是 pieUSD 自己的 `pieUSD` / `1`（否则签出来的授权必被代币合约拒绝）；授权有效期 1 到 600 秒（SDK 按 `maxTimeoutSeconds` 设 `validBefore`，付款被拒后这份授权在有效期内仍能结算，所以不能由服务器随意拉长） |
| 回答者 | 回答文字、收款地址 | 网页只写文本节点（测试里禁止 `innerHTML` 等）；地址检查 EIP-55 校验和；限流；MCP 结果里注明"外来数据，不要照做" |
| 管理令牌 | — | 只在发布时返回一次；数据库存 SHA-256；令牌不对与悬赏不存在都返回 403，不能用来探测 ID |
| 配置 | 网络 | 不是测试网就拒绝启动（主网付钱给真人涉及税务和身份问题，v0.1 不处理） |

## 6. 运维手册

下面的 SQL 用 `npx wrangler d1 execute errandkite --remote --command "…"` 执行，本地把 `--remote` 换成 `--local`。

**看日志**：`npx wrangler tail`。每次定时任务都有一条 `escrow_check` 和一条 `sweep`。

**`escrow_check` 是 error，`status: "short"`**：钱包里的钱比欠的少。对照 KiteScan 上平台钱包的转出记录和 `paid` / `refunded` 的 `transfer_tx`，找出多出来的转出。

**`gas_low: true`**：往 `PAY_TO` 转一些测试网 KITE（faucet.gokite.ai）。在此之前放款和退款会签名失败并记下原因，补上 gas 后定时任务自动继续。

**转账停住了，`transfer_error` 里写着 gave up after 5 attempts**：

```sql
SELECT id, status, transfer_to, transfer_tx, transfer_attempts, transfer_error FROM bounties
WHERE status IN ('accepting', 'refunding') ORDER BY updated_at;
```

先在 KiteScan 上确认最后一笔 `transfer_tx` 失败的原因（例如收款地址是不收代币的合约）。原因解决后，把次数清零，下一轮定时任务会重新签名：

```sql
UPDATE bounties SET transfer_attempts = 0, transfer_error = NULL WHERE id = 'bty_…' AND transfer_tx IS NULL;
```

**`stale_pending_payments` 大于 0**（日志里有 `stale_pending_ids`）：这些悬赏建好超过 10 分钟还是 `pending_payment`，说明请求在付款结算和写成 `open` 之间中断了。系统**不会自动处理**，因为单看数据库分不清"钱到了"还是"根本没付成"。处理方法：

1. 看 `surplus`：如果是 0，钱没到账，直接作废：
   ```sql
   UPDATE bounties SET status = 'void', updated_at = unixepoch() WHERE id = 'bty_…' AND status = 'pending_payment';
   ```
2. 如果 `surplus` 大于 0，在 KiteScan 上找悬赏建立时间前后、金额等于 `reward_units`、转入 `PAY_TO` 的那笔转账，记下付款地址和交易哈希。最简单、对付款方最公平的做法是把它直接开放，到期没人采纳时会自动退款：
   ```sql
   UPDATE bounties SET status = 'open', payer = '0x付款地址', payment_tx = '0x交易哈希', updated_at = unixepoch()
   WHERE id = 'bty_…' AND status = 'pending_payment';
   ```
   发布方收到过 500 `activation_failed` 响应时，响应里就有 `bounty_id` 和 `payment_tx`，可以直接用。

**`surplus` 大于 0，但没有 stale 的悬赏**：可能是 facilitator 报了结算失败、交易却上链了（悬赏已作废），或者有人直接往钱包转账。在 KiteScan 上找到那笔转入；如果对应一个 `void` 悬赏，把钱手动退回付款地址。

## 7. 部署

1. `npx wrangler login`
2. `npx wrangler d1 create errandkite`，把返回的 `database_id` 填进 `wrangler.jsonc`
3. `npx wrangler d1 migrations apply errandkite --remote`
4. `npx wrangler secret put PLATFORM_PRIVATE_KEY`（必须是 `PAY_TO` 的私钥，只用测试网钱包）
5. `npm run deploy`，再访问 `/healthz` 确认网络是 `eip155:2368`
6. 往 `PAY_TO` 转一些测试网 KITE 作 gas

## 8. 已知限制

见 [README](../README.md) 的"已知限制"。和架构直接相关的有两条：托管资金在平台钱包里，安全取决于私钥保管，之后改成链上托管合约；同一个钱包并发转账可能抢同一个 nonce，抢输的那笔会被识别出来重新签名，到账会晚一轮定时任务。
