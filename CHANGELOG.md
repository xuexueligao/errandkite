# Changelog

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

### Fixed
- MCP 的 `post_bounty` 不再把"已经付了钱的悬赏"报成发布失败（2026-12-12）。原来是先付款、后保存管理令牌：令牌文件损坏或写不进去时，保存抛错，agent 收到的是失败信息，既不知道悬赏编号，重试一次还会再付一笔。现在付款前先读一遍令牌文件，读不了就直接拒绝，一分钱不付；付款后保存失败时，照常返回悬赏，附 `warning`（已付款、不要重发），令牌暂存在内存里，MCP 服务重启前仍可查看、采纳和取消，重启后到期自动退款。
- 2 条新测试（共 167 条，`test/mcp-client.test.ts`）：令牌读不出时链上没有任何结算；令牌存不下时悬赏报告为已发布、只结算一次、返回里不含令牌、仍可取消（旧代码下 2 条都失败）。
- MCP 的 `accept_answer` / `cancel_bounty` 在重试时不再把正在进行的放款或退款报成失败（2026-12-10）。采纳最多等 20 秒回执，响应如果在路上丢了、agent 重试，服务端按约定返回 409（"只能采纳一次" / "只能取消没人回答的悬赏"），MCP 工具就把它当错误交给 agent，可这时放款或退款其实已经开始或完成。现在客户端遇到这两个 409 会先查一次：被采纳的正是同一个回答时，返回悬赏的当前状态并标 `already_accepted`；悬赏没人回答且已在退款或已退款时，标 `already_cancelled`。采纳别的回答、取消有人回答的悬赏，照旧报错。服务端接口不变。
- 3 条新测试（共 165 条，`test/mcp-client.test.ts`）：同一回答采纳两次，第二次返回 `paid` 且链上只付一次；取消两次，第二次返回 `refunded` 且只退一次（旧代码下这 2 条失败）；有人回答后取消仍然报 409。
- `/api/stats` 的 `distinct_payers` 不再把同一个钱包算成两个（2026-12-09）。统计用 `COUNT(DISTINCT payer)`，区分大小写；而付款人有两个来源：facilitator 回执里的 `payer`（原样存），和回执缺它时取自签名授权的 `from`（校验和写法）。同一个钱包在不同请求里可能是全小写和校验和两种写法，于是被数两次。现在统计时忽略大小写，新写入的付款人也统一成校验和写法。
- 2 条新测试（共 162 条，`test/stats.test.ts`）：同一地址的小写和校验和两行加另一个钱包，旧代码数出 3 个付款人、现在是 2 个；`paymentPayer` 把小写的回执 `payer` 统一成校验和写法（旧代码下这 2 条都失败）。
- 首页"正在收答案"视图不再漏掉较早发出、仍在收答案的悬赏（2026-12-08）。这个视图默认打开，只在已加载的最新 50 条里筛选。如果这 50 条都已关闭（例如 agent 连发了一批很快就采纳的悬赏），页面会显示"No bounty is taking answers right now"，可更早发出的悬赏有效期最长 72 小时，可能还开着，只能靠手动点"加载更多"才看得到。现在这个视图里一条可回答的都没有、还有更早的页、并且最旧一条发出不到 72 小时（更早的必然都已到期）时，页面会自动加载下一页；加载期间显示"正在查找更早的悬赏"，不再先闪出"没有"。
- 3 条新测试（共 160 条，`test/list-page.test.ts`）：用最小的假 DOM 实际运行 `public/list.js`，第一页 50 条全已关闭、第二页有 1 条开放，页面最终显示这条开放悬赏（旧代码只请求了第一页，这条失败）；另测自动翻页的判断条件，以及前端的 72 小时上限与 API 的 `ttl_seconds` 上限一致。
- facilitator 结算回执不带 `payer` 时，悬赏不再永远无法退款（2026-12-06）。x402 的 `SettleResponse.payer` 是可选字段，原来直接用它，缺了就以 `payer = NULL` 开出悬赏；而到期退款和取消都要求 `payer` 非空，于是这条悬赏既不过期退款也不能取消，赏金一直留在托管钱包。现在回执没给 `payer` 时，取 facilitator 刚验证并结算的 EIP-3009 授权里的 `from`；两者都拿不到时记 `bounty_payer_unknown` 错误日志，提醒人工处理。
- 3 条新测试（共 157 条）：回执不带 `payer` 时，到期后退款给真实付款人、发布者也能取消并退款（旧代码下这 2 条失败）；回执带 `payer` 时仍以它为准。
- MCP 工具并行发布悬赏时不再丢管理令牌（2026-12-05）。令牌文件的保存是"读整个文件、加一条、写回"，临时文件名固定为 `tokens.json.tmp`，几次保存同时进行时会互相干扰：先完成的把共用的临时文件改名走，后面的改名报 `ENOENT`，于是 `post_bounty` 已经付款成功却返回错误，令牌也没存下；就算不撞临时文件，后写回的副本里也没有先写入的那条。丢了令牌就不能采纳或取消，赏金只能等到期退款。现在同一进程内的保存排队执行，临时文件名唯一；读取会等待正在进行的保存。存储逻辑移到 `mcp/token-store.ts`，文件操作可注入，便于测试。
- 5 条新测试（共 154 条，`test/token-store.test.ts`）：并行发布 5 条后 5 个令牌都在、重启后仍能读到；旧逻辑下其中 3 条失败（`ENOENT: tokens.json.tmp`）。
- 每条悬赏最多 50 条回答的上限，在多人同时提交时也守得住（2026-12-04）。原来先 `COUNT` 一次、再单独插入，两步之间有空档：只剩最后一个名额时，同时到达的几条回答都会看到"还有空位"，全部插入成功。现在把数量检查放进插入语句本身，由数据库一次判断；插入失败后再区分"已满"（`too_many_answers`）和"已关闭"（`bounty_closed`）。
- 2 条新测试（共 149 条）：剩 1 个名额时 5 人同时提交，旧代码 5 条全部插入（共 54 条），现在只进 1 条，其余 4 条返回 409 `too_many_answers`；另确认过期的悬赏仍返回 `bounty_closed`。
- 公开列表翻页不再漏掉同一秒发出的悬赏（2026-12-03）。`GET /api/bounties` 按 `created_at`、`id` 倒序排，翻页游标却只有 `created_at`（秒），下一页取 `created_at < 游标`。同一秒发出的几条悬赏如果被分页边界隔开，后面那几条永远翻不到。agent 连续发悬赏时很容易在同一秒。现在多返回 `next_before_id`，传 `before` 和 `before_id` 时按 (`created_at`, `id`) 比较；只传 `before` 的旧用法照旧可用。网页"加载更多"改用新游标
- 4 条新测试（共 147 条）：同一秒 4 条加更早 1 条、每页 2 条，翻完 5 条一条不少、顺序正确；只传 `before` 仍可用；`before_id` 不带 `before` 或格式不对返回 400。改动前其中 3 条失败，翻页只拿到 5 条里的 3 条
- MCP 客户端签名前多核对两项（2026-12-02）。x402 SDK 签名时，EIP-712 签名域（`extra.name` / `extra.version`）和授权有效期（`validBefore = 现在 + maxTimeoutSeconds`）都直接取自服务器返回的 402，原来客户端对这两项不做检查：
  - 签名域不对时，签出的授权必被代币合约拒绝，agent 只会看到"付款未被接受"，原因不明
  - 服务器把有效期要成一年，agent 就签一份一年内都能结算的授权；付款被拒时客户端说 "nothing was paid"，这份授权却还有效
  - 现在签名域必须是 `pieUSD` / `1`，有效期必须是 1 到 600 秒的整数（Errandkite 自己用 120 秒），否则不签名、不联系 facilitator，并说明原因
- 9 条新测试（共 143 条）：别的代币名、别的版本、没有签名域、有效期为一年 / 601 / 0 / -1 / 1.5 秒都不签名；正常情况下签的是 pieUSD 签名域，`validBefore` 正好是 120 秒后。改动前其中 8 条失败

### Added
- 服务目录登记清单（2026-11-30）：`registry/service.yaml` 和 `registry/README.md`，就是给 `gokite-ai/kite-x402-services` 提登记 PR 时放进 `services/errandkite/` 的两个文件。状态先写 `draft`，官方规则要求部署上线并真实付款一次后才能改成 `testnet`
- `npm run registry:check`（CI 也会跑）：用官方 schema（`registry/service.schema.json`，原样复制自 893a275）和官方 CI 在 schema 之外的规则检查清单；同一份清单也用官方 `scripts/validate.mjs` 实跑通过
- 3 条新测试（共 134 条，`test/registry.test.ts`）：清单里的网络、收款地址和 `wrangler.jsonc` 一致；价格等于最低悬赏；示例请求能通过校验，并且服务器真的为它返回 0.01 pieUSD 的 402。把清单价格改成 0.02 时有 2 条测试失败，所以代码和清单不一致时会被发现
- 开发依赖：`ajv` 8.17.1、`ajv-formats` 3.0.1、`yaml` 2.8.1（和官方目录仓库用的同一组）
- 对账能发现"付款结算了却没开出悬赏"的情况（2026-11-29）：请求如果在付款结算之后、悬赏写成 `open` 之前中断，这条记录会一直停在 `pending_payment`，钱已进托管钱包，但原来的对账只在钱包余额少于欠款时报警，钱多出来时不会提示。现在 `/api/stats` 和定时任务多报两项：`surplus`（钱包比托管欠款多出的金额）和 `stale_pending_payments`（超过 10 分钟仍是 `pending_payment` 的悬赏数）；定时任务日志附上这些悬赏的 ID（最多 20 个）并用 warn 级别。这些记录不会被自动修改，处理步骤见 `docs/ARCHITECTURE.md` 运维手册
- 2 条新测试（共 131 条）：模拟请求中断后留下的 `pending_payment`，宽限期内不报、超过后报出且记录保持原样，ID 不出现在公开接口里；余额读不到时 `surplus` 为 null
- 文档：`docs/ARCHITECTURE.md`（组成、状态图、资金流、不重复付款、信任边界、运维手册、部署步骤）、`CONTRIBUTING.md`
- MCP 工具（`mcp/server.ts`，stdio，Node 22.18+ 直接运行）：`post_bounty`、`get_bounty`、`get_answers`、`accept_answer`、`cancel_bounty`、`list_my_bounties`
- `mcp/client.ts`：用官方 x402 SDK（`@x402/core/client` + `@x402/evm/exact/client`）在本地签 EIP-3009 付款；签名前核对网络、代币、方案和金额（必须等于悬赏金额），SDK 花费上限设为该金额，另有客户端总上限 `ERRANDKITE_MAX_REWARD_USD`；管理令牌存本机文件（600 权限）；`get_answers` 结果标注回答为外来数据
- 依赖：`@modelcontextprotocol/sdk` 1.32.2、`zod` 4.6.6
- 18 条新测试（共 129 条）：用真实测试私钥签名，假 facilitator 真的验证 EIP-3009 签名（签名者、收款方、金额、Kite 链参数）；签名不对被拒、超上限和非法金额不联系服务器、参数错误不付款、服务器要的金额和悬赏不符时不签名、读回答、采纳放款、取消退款、管不了别人的悬赏
- 真实环境验证（2026-11-28）：本地 `wrangler dev` 连真实 pieverse facilitator，用 MCP 官方客户端通过 stdio 调用 6 个工具；用没有余额的临时钱包付费发布，真实 facilitator 返回 `insufficient_funds`（不是签名错误），说明付款格式和签名已被接受，只差 pieUSD；付款失败没有生成悬赏
- 网页（`public/`，Workers 静态资源，不用构建）：悬赏列表（"正在收回答 / 全部"筛选、加载更早的）、详情（金额、状态、回答数、截止时间、付款 / 放款 / 退款交易链接到 KiteScan）、回答表单（先在前端校验，再显示服务端的字段错误、重复回答、限流等提示）；加载中、没数据、出错三种状态；手机宽度和深色模式；所有外来文字用文本节点渲染，测试保证页面脚本不用 innerHTML 等写 HTML 的接口
- `npm run db:seed:local`：本地演示数据（标为人工测试，没有真实付款）
- 24 条新测试（共 111 条）：页面辅助函数、错误提示、防 XSS、静态资源可访问、接口仍由 Worker 处理、页面读取的字段在接口里都有
- 本地联调（2026-11-27）：`wrangler dev` + 无头 Edge 在 375 像素宽度下实际填写并提交表单，校验错误、提交成功（状态变为 Answered、回答数 +1）、重复回答、无效链接、不存在的悬赏、空列表、深色模式都截图确认
- `GET /api/stats`：公开使用统计（悬赏按来源和状态分开、回答数、不同回答者和付款方数、首个回答用时中位数）和托管对账（已收、已放款、已退款、托管中、在途金额，平台钱包链上 pieUSD 和 KITE 余额，状态 ok / settling / short / unknown，gas 不足标记）
- 定时任务每次运行都做托管对账并写 `escrow_check` 日志，同时清理一天以前的限流记录
- 回答限流：每个 IP 10 分钟 10 个、每个收款地址 1 小时 20 个，超限返回 429 和 `Retry-After`；D1 迁移 `0003_rate_hits.sql`，只存哈希
- 19 条新测试（共 87 条）：账目跟着放款、退款、在途转账走，未结算悬赏不计入，超过 SQLite 整数范围的金额精确相加，钱包读不到，gas 不足，限流窗口、跨 IP、跨悬赏、只计成功回答、哈希存储与清理
- 真实链上验证：本地 `wrangler dev` 下 `/api/stats` 读到平台钱包的链上余额（0 pieUSD、0.4997 KITE，与直接调用 RPC 结果一致），`/__scheduled` 触发定时任务写出 `escrow_check` 日志（2026-11-26）
- 回答：`POST /api/bounties/:id/answers`，不用登录，答案 + 收款地址（EIP-55 校验和、同地址每悬赏一次、每悬赏最多 50 个、到期不收）
- 发布方接口（要管理令牌）：`GET /api/bounties/:id/answers` 读回答，`POST /api/bounties/:id/accept` 采纳并放款，`POST /api/bounties/:id/cancel` 无人回答时取消并退款
- 放款 / 退款状态机 `src/transfers.ts`：先存签名交易再广播，重试只重发同一笔，确认 nonce 被占用且本笔不在链上才重签，5 次失败后停下等人工
- `src/chain.ts`：用 viem 从平台钱包签名 pieUSD 转账；私钥必须对应 `PAY_TO`
- 定时任务（每 5 分钟）：到期悬赏转入退款，推进未确认的放款和退款
- D1 迁移 `0002_answers_transfers.sql`：`answers` 表和转账字段
- 28 条新测试（共 68 条），用假区块链覆盖并发采纳、广播失败、节点未收到、nonce 被占、回滚、钱包没钱、超过重试上限、超时退款、取消
- 真实链上验证：平台钱包在 Kite 测试网发出 0 pieUSD 转账 `0x46d7cfee46af91bbb20acd429b84238cb812c32f4766c3f64efc664743f5e023`
- Cloudflare Workers 服务骨架（Hono + D1）：`POST /v1/bounties` 用 x402 在 Kite 测试网按悬赏金额收 pieUSD；参数校验在付费之前；结算成功才把悬赏设为 `open`，失败作废
- 管理令牌：发布时返回一次，只存哈希
- 公开接口 `GET /api/bounties`、`GET /api/bounties/:id`、`GET /healthz`
- D1 迁移 `0001_bounties.sql`
- 40 条测试（在 Workers 运行环境里跑，用假 facilitator）；GitHub Actions CI：类型检查、测试、打包
- `src/kite.ts` 原样复用官方模板，`NOTICE` 写明来源；`.dev.vars.example`；`docs/API.md`
- 仓库初始化：README（项目目标与计划，标明尚未实现）、Apache-2.0 许可证、CHANGELOG
- `docs/REFERENCE_STUDY.md`：五个参考仓库与官方模板的研究，写明实际读取范围
- `docs/PROPOSAL.md`：项目提案（用户、场景、KiteAI 关联点、功能、技术方案、验收标准）
