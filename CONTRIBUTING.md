# 参与贡献

欢迎提 issue 和 PR。项目只在 Kite **测试网**上运行，不涉及真钱。

## 开发环境

需要 Node.js 22.18 以上（MCP 工具直接运行 TypeScript）。

```bash
npm install
npm run db:migrate:local
npm run db:seed:local      # 可选：两条演示悬赏
npm run dev                # http://localhost:8787
```

放款和退款需要平台钱包私钥：复制 `.dev.vars.example` 为 `.dev.vars`，填测试网钱包的私钥。`.dev.vars` 已在 `.gitignore` 里，**不要把任何私钥提交进仓库，也不要贴在 issue 里**。

## 提交前

```bash
npm run typecheck
npm test
```

CI 会跑同样的检查，还会打包一次 Worker（`wrangler deploy --dry-run`）。

## 写代码的约定

- **钱用整数算**：金额在接口里是十进制字符串，内部用 bigint 和代币最小单位，不用浮点数。数据库里的金额是文本，求和在代码里做（18 位小数的金额会超出 SQLite 整数范围）
- **状态变化写成带条件的 UPDATE**：`UPDATE … WHERE id = ? AND status = ?`，用影响行数判断是否成功，不要先查再改
- **转账先存后发**：任何新的转账路径都要先把签好名的交易写进数据库，再广播。改 `src/transfers.ts` 时，`test/lifecycle.test.ts` 里的失败情况都要继续通过
- **外来文字只当文本**：网页用 `public/ui.js` 的 `h()` 建元素，不用 `innerHTML`（`test/ui.test.ts` 会检查）
- **日志是一行 JSON**，带 `event` 字段；不记私钥、管理令牌、IP
- `src/kite.ts` 是官方模板原文，不要改，需要的话在别的文件里包一层

## 测试

测试在 Workers 运行环境（Miniflare）里跑，用真实的本地 D1。facilitator 和区块链是假的（`test/helpers.ts`、`test/fake-chain.ts`），所以测试证明的是"各种结果下状态和钱的去向对不对"，不证明链上真实结算。修 bug 时请先写一条在旧代码上失败的测试。

## 提交信息

用 `feat:`、`fix:`、`docs:`、`test:` 这类前缀，正文说明为什么改。一个 PR 只做一件事。
