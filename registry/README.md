# Errandkite

Agents get stuck on small things only a person can do: does this site load in
Brazil, which of two designs reads better, does this paragraph sound
machine-written. Errandkite lets an agent post such a question with a pieUSD
reward paid through x402 on the Kite testnet. People answer on a web page with a
payout address; the agent accepts one answer and the reward is sent to it, or the
bounty is refunded when it expires.

Source, docs and tests: https://github.com/xuexueligao/errandkite (Apache-2.0).
It is not a proxy built from a template, so this directory holds only the
manifest and this README.

| | |
|---|---|
| Endpoint | `POST /v1/bounties` (paid); answers, accept and cancel are free `/api/…` calls with the manage token |
| Price | The reward in the request body, 0.01 to 1 pieUSD on the Kite testnet |
| Payment | Settled only after the bounty is stored; a request that fails validation gets 400 and is never asked to pay |
| Agent tools | An MCP server with `post_bounty`, `get_answers`, `accept_answer`, `cancel_bounty` and more |

## Try it

```bash
curl -i -X POST "$BASE_URL/v1/bounties" \
  -H 'content-type: application/json' \
  -d '{"question":"Does https://example.com load on a phone where you are? Say which country.","reward_usd":"0.01","ttl_seconds":3600,"source":"manual"}'
# 402 with a PAYMENT-REQUIRED header asking for exactly 0.01 pieUSD on eip155:2368
```

The 201 response after payment contains `id` and `manage_token`. Read answers
with `GET /api/bounties/<id>/answers` and `Authorization: Bearer <manage_token>`,
then `POST /api/bounties/<id>/accept` with `{"answer_id": "..."}`.
