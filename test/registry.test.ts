import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import manifestText from "../registry/service.yaml?raw";
import { loadConfig } from "../src/config.js";
import { parseBountyInput } from "../src/validation.js";
import { makeApp } from "./helpers.js";

// The catalog entry must describe the service that actually runs. These checks
// fail when the code or wrangler.jsonc changes and the manifest does not.
const manifest = parse(manifestText);
const config = loadConfig(env);
const [endpoint] = manifest.endpoints;

describe("registry/service.yaml agrees with the code", () => {
  it("names the network and escrow wallet the Worker is configured with", () => {
    expect(manifest.network).toBe(config.chain.network);
    expect(manifest.pay_to).toBe(config.payTo);
  });

  it("lists the one paid route, priced at the minimum reward", () => {
    expect(manifest.endpoints).toHaveLength(1);
    expect(endpoint).toMatchObject({ method: "POST", path: "/v1/bounties", price_usd: config.minRewardUsd });
    expect(endpoint.pitfalls.join(" ")).toContain(`${config.minRewardUsd} to ${config.maxRewardUsd} pieUSD`);
  });

  it("has an example request the server accepts and prices at price_usd", async () => {
    const { body, headers } = endpoint.example_request;
    expect(parseBountyInput(body, config)).toMatchObject({ ok: true, value: { rewardUsd: endpoint.price_usd } });

    const res = await makeApp().request(endpoint.path, { method: endpoint.method, headers, body: JSON.stringify(body) });
    expect(res.status).toBe(402);
    const required = JSON.parse(atob(res.headers.get("PAYMENT-REQUIRED")!));
    expect(required.accepts[0]).toMatchObject({
      network: manifest.network,
      payTo: manifest.pay_to,
      asset: config.chain.assetAddress,
      amount: (10n ** 16n).toString(), // 0.01 pieUSD in 18-decimal units
    });
  });
});
