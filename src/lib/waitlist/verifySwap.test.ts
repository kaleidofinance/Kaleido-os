/** Run: npx tsx src/lib/waitlist/verifySwap.test.ts */
import { ethers } from "ethers";
import { judgeSwap, type SwapTxFacts } from "./verifySwap";
import { describeVerify, parseTxHashes } from "./verifyVolume";
import { findSwapsAcrossChains, type TxLogEntry } from "../v2/txLog";
import { TRANSFER_TOPIC } from "../points/swapCollector";

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, detail: unknown = "") => {
  if (cond) pass++;
  else fail++;
  console.log(`  ${cond ? "ok  " : "FAIL"} ${name}${cond ? "" : ` ${JSON.stringify(detail)}`}`);
};

const ME = "0x1111111111111111111111111111111111111111";
const OTHER = "0x2222222222222222222222222222222222222222";
const FEE = "0x3333333333333333333333333333333333333333";
const JUNK = "0x4444444444444444444444444444444444444444";
const USDT = "0x55d398326f99059fF775485246999027B3197955";
const USDC = "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d";
const ARC_USDC = "0x3600000000000000000000000000000000000000";
const ARC_LOG = "0xfffffffffffffffffffffffffffffffffffffffe";
const KYBER = "0x6131B5fae19EA4f9D964eAc0408E4408b66337b5";
const LIFI = "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE";
const FLY = "0x20f6ee51340adeed01a59b0e65cb3703f3dc860c";

const move = (token: string, from: string, to: string, value: bigint) => ({
  address: token,
  topics: [TRANSFER_TOPIC, ethers.zeroPadValue(from, 32), ethers.zeroPadValue(to, 32)],
  data: ethers.toBeHex(value, 32),
});
const e18 = (n: number) => ethers.parseUnits(String(n), 18);
const tag = "0xabcd" + Buffer.from("kaleido").toString("hex");
const prices = async (s: string) =>
  ["USDC", "USDT", "WUSDC"].includes(s) ? 1 : s === "BNB" ? 600 : null;

const base: SwapTxFacts = {
  chainId: 56,
  from: ME,
  to: LIFI,
  data: "0x5fd9ae2e",
  value: 0n,
  status: 1,
  logs: [move(USDT, ME, LIFI, e18(313)), move(USDC, LIFI, ME, e18(312.5))],
};
const judge = (over: Partial<SwapTxFacts>, wallet = ME, lifiOurs = true) =>
  judgeSwap({ ...base, ...over }, wallet, FEE, prices, async () => lifiOurs);
const outcome = (v: Awaited<ReturnType<typeof judge>>) => (v.ok ? v.usd : v.reason);

async function main() {
  let v = await judge({});
  check("a $313 USDT→USDC swap off Arc counts, at the smaller side", outcome(v) === 312.5, v);
  v = await judge({
    to: FLY,
    data: "0x",
    logs: [move(USDT, ME, FLY, e18(20)), move(USDC, FLY, ME, e18(20))],
  });
  check("a Fly swap counts", outcome(v) === 20, v);
  v = await judge({}, ME, false);
  check("a LI.FI swap made elsewhere is refused", outcome(v) === "not made through Kaleido", v);
  v = await judge({
    to: KYBER,
    data: "0x",
    logs: [...base.logs, move(USDC, KYBER, FEE, e18(0.6))],
  });
  check(
    "a KyberSwap swap that paid our fee counts",
    v.ok && v.feePaid && v.venue === "aggregator",
    v,
  );

  const kyber = { to: KYBER, logs: [move(USDT, ME, KYBER, e18(9)), move(USDC, KYBER, ME, e18(9))] };
  v = await judge({ ...kyber, data: tag });
  check("a KyberSwap swap tagged as ours counts without a fee", outcome(v) === 9, v);
  v = await judge({ ...kyber, data: "0xabcd" });
  check("an untagged KyberSwap swap is refused", outcome(v) === "not made through Kaleido", v);
  const down = await judgeSwap(base, ME, FEE, prices, async () => {
    throw new Error("down");
  }).catch(() => "unknown");
  check("a LI.FI outage is not a refusal", down === "unknown", down);

  v = await judge({ status: 0 });
  check("a failed transaction is refused", outcome(v) === "transaction failed", v);
  v = await judge({}, OTHER);
  check("someone else's swap is refused", outcome(v) === "sent by a different wallet", v);
  v = await judge({
    to: JUNK,
    logs: [move(USDT, ME, JUNK, e18(313)), move(USDC, JUNK, ME, e18(313))],
  });
  check("an unknown router is refused", outcome(v) === "not a Kaleido swap", v);
  v = await judge({ logs: [move(USDT, ME, LIFI, e18(313))] });
  check(
    "sending tokens to a router is not a swap",
    outcome(v) === "no swap found in this transaction",
    v,
  );
  const bridge = ethers.id(
    "LiFiTransferStarted((bytes32,string,string,address,address,address,uint256,uint256,bool,bool))",
  );
  v = await judge({ logs: [...base.logs, { address: LIFI, topics: [bridge], data: "0x" }] });
  check("a bridge is refused", outcome(v) === "this is a bridge, not a swap", v);
  v = await judge({ logs: [...base.logs, move(USDT, LIFI, ME, e18(303))] });
  check("a refund is netted off", v.ok && Math.abs(v.usd - 10) < 1e-9, v);
  v = await judge({ logs: [move(USDT, ME, LIFI, e18(1)), move(USDC, LIFI, ME, e18(500))] });
  check("a lopsided trade counts the smaller side", outcome(v) === 1, v);
  v = await judge({
    logs: [move(JUNK, ME, LIFI, e18(1000)), move(OTHER, LIFI, ME, e18(1000))],
  });
  check("two unknown tokens are not priced", outcome(v) === "couldn't price these tokens", v);
  v = await judge({ value: e18(0.5), logs: [move(USDC, LIFI, ME, e18(299))] });
  check("a native-coin input is priced", outcome(v) === 299, v);

  v = await judge({
    chainId: 5042,
    to: FLY,
    data: "0x",
    value: e18(50),
    logs: [
      move(ARC_LOG, ME, FLY, e18(50)),
      move(ARC_USDC, ME, FLY, 50_000_000n),
      move(JUNK, FLY, ME, 5n),
    ],
  });
  check("Arc's three views of one USDC payment count once", outcome(v) === 50, v);
  v = await judge({
    from: OTHER,
    to: ME,
    logs: [move(USDT, ME, FLY, e18(40)), move(USDC, FLY, ME, e18(40))],
  });
  check("a bundled trade from the wallet's own account counts", outcome(v) === 40, v);

  const h = (c: string) => "0x" + c.repeat(64);
  check(
    "links and bare hashes are read, repeats dropped",
    parseTxHashes(`https://bscscan.com/tx/${h("a")} ${h("b")}, ${h("A")}`).join() ===
      [h("a"), h("b")].join(),
  );
  check("a wallet address is not a hash", parseTxHashes(ME).length === 0);

  const entry = (hash: string, kind: string, at: number, status = "confirmed") =>
    ({ hash, kind, at, status, title: "" }) as TxLogEntry;
  const log: Record<number, TxLogEntry[]> = {
    56: [
      entry(h("a"), "aggregatorSwap", 5),
      entry(h("c"), "approve", 6),
      entry(h("d"), "swap", 7, "reverted"),
    ],
    5042: [entry(h("b"), "swap", 9), entry(h("b"), "swap", 9)],
  };
  check(
    "logged swaps from every chain, newest first, without approvals or failures",
    findSwapsAcrossChains([56, 5042], ME, (c) => log[c] ?? [])
      .map((t) => `${t.chainId}${t.hash[2]}`)
      .join() === "5042b,56a",
  );
  const line = describeVerify([
    { hash: "", status: "counted", usd: 312 },
    { hash: "", status: "rejected", reason: "transaction not found" },
  ]);
  check(
    "the result line says what counted and what did not",
    line ===
      "Added $312 from 1 swap. Your tasks update in about a minute. 1 not counted: transaction not found.",
    line,
  );

  console.log(`\n${pass} passed, ${fail} failed\n`);
  if (fail > 0) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
