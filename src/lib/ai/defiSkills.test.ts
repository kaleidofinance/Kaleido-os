import assert from "node:assert/strict";
import { classifySecurityRisk, checkTokenSecurityData, getDefiLlamaData, scanDexMarketData } from "./defiSkills";

// 1. GoPlus risk classification
const honeypot = classifySecurityRisk({
  is_honeypot: "1",
  buy_tax: "0.02",
  sell_tax: "0.99",
  token_symbol: "SCAM",
});
assert.equal(honeypot.riskLevel, "high");
assert.ok(honeypot.flags.includes("HONEYPOT_DETECTED"));
assert.equal(honeypot.sellTaxPct, 99);

const medium = classifySecurityRisk({
  is_honeypot: "0",
  is_mintable: "1",
  is_proxy: "1",
  buy_tax: "0",
  sell_tax: "0",
  is_open_source: "1",
});
assert.equal(medium.riskLevel, "medium");
assert.ok(medium.flags.includes("MINTABLE"));
assert.ok(medium.flags.includes("UPGRADEABLE_PROXY"));

const low = classifySecurityRisk({
  is_honeypot: "0",
  is_open_source: "1",
  buy_tax: "0",
  sell_tax: "0",
  token_symbol: "USDC",
});
assert.equal(low.riskLevel, "low");
assert.equal(low.flags.length, 0);

// 2. Input validation fails closed without throwing
async function main() {
  const badProto = await getDefiLlamaData({ mode: "protocol", protocol: "../etc/passwd" });
  assert.equal(badProto.ok, false);

  const badDex = await scanDexMarketData({});
  assert.equal(badDex.ok, false);

  const badSec = await checkTokenSecurityData({ tokenAddress: "not-an-address" }, 8453);
  assert.equal(badSec.ok, false);

  console.log("defiSkills.test.ts PASSED (all assertions)");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
