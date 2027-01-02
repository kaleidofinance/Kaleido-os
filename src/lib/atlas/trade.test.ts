/**
 * Run: npm run test:atlastrade
 *
 * The money path: what an order costs, what a Relay quote may make a wallet do,
 * and what happens when ATLAS doesn't answer. No network.
 */
import { ethers } from "ethers";
import { createThirdwebClient, defineChain } from "thirdweb";
import { ethers6Adapter } from "thirdweb/adapters/ethers6";
import { privateKeyToAccount } from "thirdweb/wallets";
import type { AccountState, KeyList, Order, SymbolInfo } from "./api.generated";
import { atlasClient } from "./client";
import { cancelAllOrders, cancelOrder, placeOrder, transfer } from "./commands";
import { ATLAS_MAINNET, KALEIDO_BUILDER_ID } from "./config";
import { enableStatements, loadTerms } from "./enable";
import {
  FUNDING_ASSETS,
  RELAY_ATLAS_ACCOUNT,
  RELAY_DEPOSITORY,
  checkTopUp,
  checkWithdrawal,
  quoteBody,
  relayStatus,
  type FundingRequest,
} from "./funding";
import { FUNDING_PAUSED, fundingRoute } from "./fundingRoute";
import { perpAlerts, perpRows } from "./holdings";
import {
  LZ_ATLAS_ACCOUNT,
  LZ_SOLVER,
  lzDeposit,
  lzQuoteBody,
  lzQuotes,
  lzStatus,
  lzTopUp,
  lzTransferOut,
  lzWithdrawal,
  payFor,
} from "./layerzero";
import type { PerpMarket } from "./marketData";
import { sendCommand, sendEnable } from "./send";
import { buildTransaction, nextTimestampNonce, signAtlas } from "./signing";
import {
  cancelWaiting,
  closeOrder,
  maxLeverage,
  KALEIDO_FEE,
  KALEIDO_FEE_CAP,
  NO_ACCOUNT,
  needsEnabling,
  openOrder,
  planOpen,
  readAccount,
  type OpenPlan,
  type OpenRequest,
} from "./trade";

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, detail: unknown = "") => {
  if (cond) pass++;
  else fail++;
  console.log(`  ${cond ? "ok  " : "FAIL"} ${name}${cond ? "" : ` ${detail}`}`);
};
const eq = (name: string, got: unknown, want: unknown) =>
  check(name, got === want, `\n    got  ${got}\n    want ${want}`);
const near = (name: string, got: number, want: number, by: number) =>
  check(name, Math.abs(got - want) <= by, `got ${got}, want ${want}`);
const throws = (name: string, fn: () => unknown) => {
  try {
    fn();
    check(name, false, "accepted");
  } catch {
    check(name, true);
  }
};

/* A public test key from the ATLAS docs. Never fund it. */
const KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const W = new ethers.Wallet(KEY);
const ME = W.address;

const BTC = {
  symbol: "BTCUSDT-PERP", marketId: 4294967297, baseAsset: "BTC", quoteAsset: "USDT", kind: "perp",
  tickSize: "1", lotSize: "0.00001", minOrderSize: "0.00001", maxOrderSize: "800",
  minOrderNotional: "10", maxOrderNotional: "50000000", passiveCollarBps: 5000, aggressiveCollarBps: 125,
  baseDecimals: 8, quoteDecimals: 8, priceScale: 0, qtyScale: 5, multiplier: "1", status: "ACTIVE",
  mode: "NORMAL", imrBps: 250, mmrBps: 125,
  marginTiers: [{ notional_cap_usd: 50_000_000, imr_bps: 250, mmr_bps: 125 }],
} as SymbolInfo;
const q = (bid: number, ask: number, mark: number, size = 100) => ({
  bids: bid ? [{ price: bid, size }] : [],
  asks: ask ? [{ price: ask, size }] : [],
  mark,
});
const base: OpenRequest = {
  market: BTC, side: "long", margin: "50", leverage: 5, free: 0,
  quote: q(99_990, 100_000, 99_995),
};
const ok = (r: Partial<OpenRequest>): OpenPlan => {
  const p = planOpen({ ...base, ...r });
  if ("problem" in p) throw new Error(p.problem);
  return p;
};
const refused = (name: string, r: Partial<OpenRequest>) => check(name, "problem" in planOpen({ ...base, ...r }));

function orders() {
  console.log("\nOpening a position");
  const p = ok({});
  eq("size is margin times leverage at the offer", p.size, "0.00250");
  eq("a buy accepts at most 1% more", p.limit, "101000");
  near("needs the margin and a little for fees", p.need, 50.63, 0.001);
  eq("an empty account is short of all of it", p.shortfall, p.need);
  eq("a funded one is short of nothing", ok({ free: 60 }).shortfall, 0);
  near("part-funded asks only for the rest", ok({ free: 20 }).shortfall, 30.63, 0.001);
  eq("what it needs doesn't move with the price", ok({ quote: q(98_990, 99_000, 98_995) }).need, p.need);
  near("a 5x long is liquidated about 19% down", p.liquidation, 81_047, 5);
  const sh = ok({ side: "short" });
  near("a 5x short about 18% up", sh.liquidation, 118_456, 5);
  eq("a sell accepts at most 1% less", sh.limit, "98991");
  eq("never past ATLAS's own limit", ok({ quote: q(99_000, 101_000, 100_000) }).limit, "101187");
  refused("an offer far from the fair price", { quote: q(99_000, 102_000, 100_000) });
  refused("nobody offering", { quote: q(99_000, 0, 100_000) });
  refused("under the 10 USDT minimum", { margin: "2", leverage: 4 });
  refused("no amount", { margin: "" });
  refused("a zero amount", { margin: "0" });
  refused("three decimals", { margin: "1.005" });
  refused("too much leverage", { leverage: 11 });
  refused("a market that only closes", { market: { ...BTC, mode: "REDUCE_ONLY" } });
  eq("leverage stops at 10x", maxLeverage(BTC), 10);
  eq("and at half of ATLAS's maximum", maxLeverage({ imrBps: 1000 }), 5);

  const thin = {
    ...q(99_990, 100_000, 99_995, 0.001),
    asks: [{ price: 100_000, size: 0.001 }, { price: 100_500, size: 0.0015 }, { price: 102_000, size: 9 }],
  };
  near("the entry price averages the offers it would take", ok({ quote: thin }).entry, 100_300, 0.01);
  eq("and is the best price when that covers it", p.entry, 100_000);
  refused("offers past the 1% limit don't count", { quote: thin, margin: "60" });
  refused("a short with too few buyers", { quote: thin, side: "short" });
  const pump = { ...BTC, baseAsset: "PUMP", tickSize: "0.0000001", lotSize: "100", minOrderSize: "100", maxOrderSize: "9000000000", aggressiveCollarBps: 500, imrBps: 1000, marginTiers: undefined };
  const tiny = ok({ market: pump, quote: q(0.0034072, 0.0034147, 0.003411, 1e9) });
  check("a price of a fraction of a cent", tiny.size === "73200" && tiny.limit === "0.0034488", `${tiny.size} ${tiny.limit}`);

  const o = openOrder(ME, p);
  check("fills whole or not at all", o.timeInForce === "fok" && o.order.type === "limit");
  check("on its own margin only", o.margin.mode === "isolated" && o.margin.openingMargin === "50");
  check("it encodes", placeOrder(o).body.length > 0);
  const agreed = { ...NO_ACCOUNT, key: { mode: "increasing" as const, full: true, last: BigInt(0), feeCapBps: 2 } };
  const c = closeOrder(ME, { marketId: BTC.marketId!, side: "short", size: "0.0025", entry: 1, pnl: 0, liquidation: 1, mode: "isolated", margin: 1 }, agreed);
  for (const [name, order] of [["open", o], ["close", c]] as const) {
    eq(`the ${name} order names Kaleido and charges nothing`, JSON.stringify(order.builderFee), JSON.stringify({ appBuilderId: KALEIDO_BUILDER_ID, builderFeeBps: "0" }));
    // 01 = has a builder fee, then the id, then a zero rate.
    check(`the ${name} order is sent with that id`, JSON.stringify(placeOrder(order), (_, v) => (typeof v === "bigint" ? String(v) : v)).toLowerCase().includes("01" + KALEIDO_BUILDER_ID.slice(2) + "0".repeat(16)));
  }
  check("closing a short buys, reduce-only", c.side === "buy" && c.reduceOnly && c.timeInForce === "ioc");
  check("it encodes too", placeOrder(c).body.length > 0);
}

function limits() {
  console.log("\nWaiting for a price");
  const l = (limitPrice: string, r: Partial<OpenRequest> = {}) => ok({ limitPrice, ...r });
  const p = l("90000");
  check("it waits at exactly the price typed", p.type === "limit" && p.limit === "90000" && p.entry === 90_000 && !p.now);
  eq("size is margin times leverage at that price", p.size, "0.00277");
  near("liquidation is counted from that price", p.liquidation, 72_935, 60);
  const o = openOrder(ME, p);
  check("it rests until cancelled, on its own margin", o.timeInForce === "gtc" && o.margin.mode === "isolated" && o.margin.openingMargin === "50");
  check("at that price, free to trade on arrival", o.order.type === "limit" && o.order.price === "90000" && !o.order.postOnly);
  check("it encodes", placeOrder(o).body.length > 0);
  eq("a market order still fills whole or not at all", openOrder(ME, ok({})).timeInForce, "fok");
  check("fees are set aside at the mark, not the lower price", p.need > ok({}).need && p.need < 50.8);
  check("a short waits above", !l("110000", { side: "short" }).now);
  check("a long at the offer can fill now", l("100000").now && l("100900").now);
  check("a short at the bid can too", l("99990", { side: "short" }).now);
  check("inside the spread it waits", !l("99995").now);
  refused("a long far above the market", { limitPrice: "101100" });
  refused("a short far below it", { side: "short", limitPrice: "98000" });
  refused("further than ATLAS accepts", { limitPrice: "49000" });
  refused("the same for a short", { side: "short", limitPrice: "151000" });
  refused("no price", { limitPrice: "" });
  refused("a zero price", { limitPrice: "0" });
  refused("a price between two steps", { limitPrice: "90000.5" });
  refused("no fair price to compare with", { limitPrice: "90000", quote: q(1, 2, 0) });
  check("it needs nobody on the other side", !l("90000", { quote: q(0, 0, 100_000) }).now);
  const alt = { ...BTC, imrBps: 1000, marginTiers: undefined };
  check("5x at half the mark is under ATLAS's margin", "problem" in planOpen({ ...base, market: alt, limitPrice: "50000", quote: q(99_990, 100_000, 100_500) }));
  check("5x a little below it isn't", l("90000", { market: alt }).leverage === 5);
  const pump = { ...BTC, tickSize: "0.0000001", lotSize: "100", minOrderSize: "100", maxOrderSize: "9000000000", imrBps: 1000, marginTiers: undefined };
  eq("a price of a fraction of a cent", l("0.0030001", { market: pump, quote: q(0.0034072, 0.0034147, 0.003411, 1e9) }).limit, "0.0030001");
}

function accounts() {
  console.log("\nReading an account");
  const bal = (assetId: number, available: string, place = "cross") =>
    ({ place, asset: "x", assetId, total: available, available, held: "0" }) as AccountState["cross"]["balances"][0];
  const state = {
    asOf: 0, staked: [], terms: null, walletState: "active", stpLevel: "account",
    cross: { balances: [bal(0, "5"), bal(1, "120.789")], positions: [] },
    isolated: [
      { marketId: 1, symbol: "A", balance: bal(1, "50", "isolated"), position: { marketId: 1, symbol: "A", size: "-0.5", marginMode: "isolated", isolatedMargin: "50" } },
      { marketId: 2, symbol: "B", balance: bal(1, "7.5", "isolated"), position: { marketId: 2, symbol: "B", size: "0", marginMode: "isolated" } },
      { marketId: 3, symbol: "C", balance: bal(1, "0", "isolated") },
    ],
    health: { availableToTrade: "100.5" },
  } as unknown as AccountState;
  const keys = (mode: string, scope = "FULL", cap = "2") =>
    ({ walletAddress: ME, ownerAddress: ME.toLowerCase(), ownerKeyNonce: "4", keys: [{ instructionKey: ME.toLowerCase(), bindings: [{ accountAddress: ME.toLowerCase(), scope: `INSTRUCTION_KEY_SCOPE_${scope}`, nonceMode: mode, lastGaplessNonce: "9", builderFeeCap: { perpBps: cap, spotBps: "0" } }] }] }) as unknown as KeyList;
  const a = readAccount(ME, state, keys("GAPLESS"));
  eq("free is the smaller of cash and what may be used", a.freeText, "100.50");
  eq("without that figure it is the cash, rounded down", readAccount(ME, { ...state, health: undefined }, null).freeText, "120.78");
  check("a minus sign is a short", a.positions.length === 1 && a.positions[0].side === "short" && a.positions[0].size === "0.5");
  eq("what isn't known isn't zero", a.positions[0].pnl, null);
  eq("money left by a closed position", a.leftover[2], "7.5");
  eq("an emptied pool is forgotten", a.pools.join(), "1,2");
  const order = (marketId: number, o: Partial<Order> = {}) =>
    ({ orderId: `perp:${marketId}:77`, accountAddress: ME.toLowerCase(), marketId, side: "buy", type: "limit", price: "90000", size: "2", filledSize: "0.5", remainingSize: "1.5", ...o }) as Order;
  const w = readAccount(ME, state, null, [order(2), order(1, { side: "sell" }), order(3, { remainingSize: "0" }), order(3, { accountAddress: "0x" + "11".repeat(20) })]);
  check("live orders of this account only", w.orders.length === 2 && w.orders[0].side === "long" && w.orders[1].side === "short");
  eq("a waiting order's margin isn't left over", w.leftover[2], undefined);
  const cw = cancelWaiting(ME, { ...w.orders[0], marketId: BTC.marketId! });
  eq("a cancel names that one order", cw.body, cancelOrder({ account: ME, clientOrderId: cw.value.clientOrderId as string, market: { kind: "perp", id: 1 }, target: { orderId: "77" } }).body);
  check("a bound wallet needs nothing more", !needsEnabling(a) && a.key!.last === BigInt(9));
  check("a close-only permission isn't enough", needsEnabling(readAccount(ME, state, keys("GAPLESS", "REDUCE_ONLY"))));
  check("nor is one that never agreed to a fee", needsEnabling(readAccount(ME, state, keys("GAPLESS", "FULL", "0"))));
  check("the fee charged is within what users approve", KALEIDO_FEE <= KALEIDO_FEE_CAP && KALEIDO_FEE_CAP === 0.0002);
  check("nor is a pending account", needsEnabling(readAccount(ME, { ...state, walletState: "pending" }, null)));
}

const DEPOSIT = new ethers.Interface(["function depositErc20(address,address,uint256,bytes32)"]);
const USDC = FUNDING_ASSETS[1];
const ID = "0x" + "ab".repeat(32);
type Any = Record<string, any>;
function relayIn(usdt: string, pay: string): { req: FundingRequest; q: Any } {
  const req: FundingRequest = { direction: "in", user: ME, asset: USDC, usdt };
  return {
    req,
    q: {
      steps: [
        { id: "approve", items: [{}], requestId: ID },
        { id: "deposit", requestId: ID, items: [{ data: { chainId: 8453, to: RELAY_DEPOSITORY, value: "0", data: DEPOSIT.encodeFunctionData("depositErc20", [ME, USDC.address, pay, ID]) } }] },
      ],
      details: {
        sender: ME, recipient: ME.toLowerCase(),
        currencyIn: { amount: pay, currency: { chainId: 8453, address: USDC.address } },
        currencyOut: { amount: "5000000000", minimumAmount: "5000000000", currency: { chainId: 33003, address: "1" } },
      },
    },
  };
}
function relayOut(): { req: FundingRequest; q: Any } {
  return {
    req: { direction: "out", user: ME, asset: USDC, usdt: "10" },
    q: {
      steps: [{ id: "deposit", requestId: ID, items: [{ data: { atlasRawTransfer: { fromAccountAddress: ME, toAccountAddress: RELAY_ATLAS_ACCOUNT, assetId: 1, assetDecimals: 8, amount: "1000000000", memo: "0x" + "00".repeat(64) } } }] }],
      details: {
        sender: ME, recipient: ME,
        currencyIn: { amount: "1000000000", currency: { chainId: 33003, address: "1" } },
        currencyOut: { amount: "9950000", minimumAmount: "9750000", currency: { chainId: 8453, address: USDC.address } },
      },
    },
  };
}

/** The same quote as Relay's v3 writes it: data on the step, one request id on top. */
const v3 = (q: Any): Any => ({
  ...q,
  requestId: ID,
  steps: q.steps.map((s: Any) => ({ id: s.id, kind: "transaction", status: "incomplete", data: s.items[0].data })),
});

const flat = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? String(x) : x));

function money() {
  console.log("\nWhat a Relay quote may make a wallet do");
  const good = relayIn("50.00", "50120000");
  const t = checkTopUp(good.req, good.q);
  check("a matching quote passes", t.pay === BigInt(50120000) && t.payText === "50.12" && t.to === RELAY_DEPOSITORY);
  eq("Relay's v3 layout gives the same payment", flat(checkTopUp(good.req, v3(good.q))), flat(t));
  throws("v3 without a request id", () => checkTopUp(good.req, { ...v3(good.q), requestId: undefined }));
  const bad = (name: string, change: (q: Any) => void) => {
    const x = relayIn("50.00", "50120000");
    change(x.q);
    throws(name, () => checkTopUp(x.req, x.q));
    throws(`${name}, v3`, () => checkTopUp(x.req, v3(x.q)));
  };
  const call = (...a: unknown[]) => (q: Any) => (q.steps[1].items[0].data.data = DEPOSIT.encodeFunctionData("depositErc20", a));
  const stranger = "0x" + "11".repeat(20);
  bad("another recipient", (q) => (q.details.recipient = stranger));
  bad("another contract", (q) => (q.steps[1].items[0].data.to = stranger));
  bad("another chain", (q) => (q.steps[1].items[0].data.chainId = 1));
  bad("native money attached", (q) => (q.steps[1].items[0].data.value = "1"));
  bad("more than quoted in the call", call(ME, USDC.address, "99000000", ID));
  bad("another token in the call", call(ME, stranger, "50120000", ID));
  bad("refunds to someone else", call(stranger, USDC.address, "50120000", ID));
  bad("a call we don't know", (q) => (q.steps[1].items[0].data.data = "0xa9059cbb"));
  bad("an extra step", (q) => q.steps.unshift({ id: "swap", items: [{}] }));
  bad("less arriving than asked", (q) => (q.details.currencyOut.minimumAmount = "4900000000"));
  bad("nothing at all", (q) => (q.details = undefined));
  const dear = relayIn("50.00", "55000000");
  throws("a price 10% too high", () => checkTopUp(dear.req, dear.q));

  const out = relayOut();
  eq("a withdrawal passes", checkWithdrawal(out.req, out.q).receiveText, "9.95");
  eq("and the same from v3", flat(checkWithdrawal(out.req, v3(out.q))), flat(checkWithdrawal(out.req, out.q)));
  const badOut = (name: string, change: (t: Any, q: Any) => void) => {
    const x = relayOut();
    change(x.q.steps[0].items[0].data.atlasRawTransfer, x.q);
    throws(name, () => checkWithdrawal(x.req, x.q));
    throws(`${name}, v3`, () => checkWithdrawal(x.req, v3(x.q)));
  };
  badOut("sent to another ATLAS account", (x) => (x.toAccountAddress = stranger));
  badOut("a larger amount", (x) => (x.amount = "2000000000"));
  badOut("another coin", (x) => (x.assetId = 0));
  badOut("a short memo", (x) => (x.memo = "0x00"));
  badOut("paid out to a stranger", (_x, q) => (q.details.recipient = stranger));
  throws("under the minimum", () => quoteBody({ ...out.req, usdt: "0.99" }));
  check("the request always names the same wallet twice", quoteBody(good.req).recipient === ME && quoteBody(good.req).user === ME);
  check("only known words end a transfer", relayStatus("success") === "done" && relayStatus("refund") === "failed" && relayStatus("new-word") === "moving");
}

const LZ_DEPOSIT = new ethers.Interface(["function deposit((bytes32,uint32,bytes32,address),address,uint256)"]);
/** A real payment on Base, 0x651f15822b0293b64d6a01f83850b83ffaf203348efddb26a46922df1dd2a261. */
const REAL_DEPOSIT =
  "0x05cd5be10000000000000000000000000000000001a2d166a7127a3c9bcdbd8cf1b028b90000000000000000000000000000000000000000000000000000000000000001000000000000000000000000e8e13a3fdddd6ccc1f49ada6d6c122060b4593a0000000000000000000000000e8e13a3fdddd6ccc1f49ada6d6c122060b4593a0000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda02913000000000000000000000000000000000000000000000000000000002245cdc0";
const LZ_ID = "0x" + "00".repeat(16) + "01a2d166a7127a3c9bcdbd8cf1b028b9";
const pad = (a: string) => ethers.zeroPadValue(a, 32);

function layerzero() {
  console.log("\nWhat a LayerZero answer may make a wallet do");
  const stranger = "0x" + "11".repeat(20);
  const inn: FundingRequest = { direction: "in", user: ME, asset: USDC, usdt: "50.00" };
  const quote = (o: Any = {}) => ({ id: LZ_ID, srcAmount: "50130000", dstAmount: "5002000000", dstAmountMin: "5000000000", ...o });
  const t = lzTopUp(inn, lzQuotes({ quotes: [quote()] }));
  check("a top-up is priced", t.payText === "50.13" && t.to === LZ_SOLVER && t.via === "layerzero");
  throws("less arriving than asked", () => lzTopUp(inn, lzQuotes({ quotes: [quote({ dstAmountMin: "4999999999" })] })));
  throws("a price 10% too high", () => lzTopUp(inn, lzQuotes({ quotes: [quote({ srcAmount: "55000000" })] })));
  throws("no routes", () => lzTopUp(inn, lzQuotes({ error: null, quotes: [] })));
  eq("broken routes are skipped", lzQuotes({ quotes: [{ id: "abc" }, quote({ dstAmount: "-1" }), null] }).length, 0);
  const more = "0x" + "22".repeat(32);
  eq("the best route comes first", lzTopUp(inn, lzQuotes({ quotes: [quote(), quote({ id: more, dstAmountMin: "5001000000" })] })).routes!.join(), [more, LZ_ID].join());

  const real = LZ_DEPOSIT.decodeFunctionData("deposit", REAL_DEPOSIT);
  const them = "0xe8e13a3fdddd6ccc1f49ada6d6c122060b4593a0";
  eq("the payment is read the way the chain has it", [real[0][0], String(real[0][1]), real[0][2], real[0][3].toLowerCase(), String(real[2])].join(), [LZ_ID, "1", pad(them), them, "575000000"].join());

  const call = (o: Any = {}) =>
    LZ_DEPOSIT.encodeFunctionData("deposit", [[o.id ?? LZ_ID, o.chain ?? 33003, o.recipient ?? pad(ME), o.depositor ?? ME], o.token ?? USDC.address, o.amount ?? "50130000"]);
  const approve = (spender: string) => new ethers.Interface(["function approve(address,uint256)"]).encodeFunctionData("approve", [spender, "50130000"]);
  const step = (to: string, data: string, o: Any = {}) => ({
    type: "TRANSACTION", chainType: "EVM", chainKey: "base", signerAddress: ME, transaction: { encoded: { chainId: 8453, to, data, from: ME, ...o } },
  });
  const ok = () => ({ userSteps: [step(USDC.address, approve(LZ_SOLVER)), step(LZ_SOLVER, call())] as Any[] });
  check("a matching payment passes", lzDeposit(inn, t, LZ_ID, ok()).data === call());
  check("also when nothing needs approving", lzDeposit(inn, t, LZ_ID, { userSteps: [ok().userSteps[1]] }).data === call());
  const bad = (name: string, ...userSteps: Any[]) => throws(name, () => lzDeposit(inn, t, LZ_ID, { userSteps }));
  const pays = (name: string, o: Any) => bad(name, step(LZ_SOLVER, call(o)));
  pays("another recipient", { recipient: pad(stranger) });
  pays("refunds to someone else", { depositor: stranger });
  pays("another destination", { chain: 1 });
  pays("another token", { token: stranger });
  pays("a larger amount", { amount: "99000000" });
  pays("another transfer's id", { id: more });
  bad("Relay's contract", step(RELAY_DEPOSITORY, call()));
  bad("approving Relay", step(USDC.address, approve(RELAY_DEPOSITORY)), step(LZ_SOLVER, call()));
  bad("native money attached", step(LZ_SOLVER, call(), { value: "1" }));
  bad("another chain", step(LZ_SOLVER, call(), { chainId: 1 }));
  bad("bytes added at the end", step(LZ_SOLVER, call() + "00".repeat(32)));
  bad("a call we don't know", step(LZ_SOLVER, "0xa9059cbb"));
  bad("a signature instead of a payment", { type: "SIGNATURE", signerAddress: ME });
  bad("nothing at all");

  const out: FundingRequest = { ...inn, direction: "out", usdt: "10" };
  const w = lzWithdrawal(out, lzQuotes({ quotes: [{ id: LZ_ID, srcAmount: "1000000000", dstAmount: "9960000", dstAmountMin: "9950000" }] }));
  check("a withdrawal is priced", w.receiveText === "9.96" && w.leastText === "9.95");
  const memo = "0x01a2d166a7127a3c9bcdbd8cf1b028b9" + "00000000000000000000000000002105" + pad(ME).slice(2);
  const at = { signingChainId: 5042, nowSeconds: 1_800_000_000 };
  const theirs = (o: Any = {}) => {
    const u = buildTransaction({
      atlasChainId: ATLAS_MAINNET.chainId, domainChainId: o.domain ?? 5042, signer: o.signer ?? ME, nonce: { value: 7, expiresAt: o.expires ?? 1_800_000_600 },
      command: transfer({ account: ME, toAccount: o.to ?? LZ_ATLAS_ACCOUNT, asset: o.asset ?? 1, amount: o.amount ?? "10", memo: o.memo ?? memo }),
    });
    const message = JSON.parse(JSON.stringify(u.typed.value, (_k, v) => (typeof v === "bigint" ? String(v) : v)));
    return { userSteps: [{ type: "SIGNATURE", signerAddress: ME, signature: { type: "EIP712", typedData: { domain: { ...u.typed.domain, chainId: Number(u.typed.domain.chainId) }, types: { EIP712Domain: [], ...u.typed.types }, primaryType: "AtlasTransaction", message } } }] as Any[] };
  };
  const signs = lzTransferOut(out, LZ_ID, theirs(), at);
  check("a matching transfer out passes", signs.nonce === BigInt(7) && signs.unsigned.typed.value.transaction !== undefined);
  const badOut = (name: string, o: Any) => throws(name, () => lzTransferOut(out, LZ_ID, theirs(o), at));
  badOut("sent to another ATLAS account", { to: stranger });
  badOut("sent to Relay's ATLAS account", { to: RELAY_ATLAS_ACCOUNT });
  badOut("a larger withdrawal", { amount: "11" });
  badOut("another coin out", { asset: 0 });
  badOut("paid out to a stranger", { memo: memo.slice(0, 66) + pad(stranger).slice(2) });
  badOut("paid out on another chain", { memo: memo.replace("2105", "0001") });
  badOut("a signature good for a month", { expires: 1_802_600_000 });
  badOut("another network's signature", { domain: 1 });
  badOut("another signer", { signer: stranger });
  const two = theirs();
  two.userSteps.push(two.userSteps[0]);
  throws("two signatures", () => lzTransferOut(out, LZ_ID, two, at));
  const sly = theirs();
  sly.userSteps[0].signature.typedData.types.Transfer.push({ type: "address", name: "extra" });
  sly.userSteps[0].signature.typedData.message.transaction.command.extra = stranger;
  throws("a field we don't know", () => lzTransferOut(out, LZ_ID, sly, at));

  const body = lzQuoteBody(out, BigInt("1000000000"), 5042);
  check("the request names the same wallet twice", body.srcWalletAddress === ME && body.dstWalletAddress === ME && body.dstChainKey === "base" && body.options.signatureChainId === 5042);
  eq("the second price covers what was missing", String(payFor(BigInt("5000000000"), BigInt("50000000"), BigInt("4990000000"), 6)), "50120000");
  throws("nothing arriving", () => payFor(BigInt(1), BigInt(1), BigInt(0), 6));
  check("a refund is not a success", lzStatus({ status: "SUCCEEDED", executionHistory: [{ event: "REFUNDED" }] }).state === "failed");
  check("only known words end a transfer", lzStatus({ status: "SUCCEEDED" }).state === "done" && lzStatus({ status: "UNKNOWN" }).state === "moving" && !lzStatus({}).seen);

  console.log("\nWhich service moves the money");
  const keep = { k: process.env.LAYERZERO_API_KEY, l: process.env.ATLAS_LAYERZERO, r: process.env.ATLAS_RELAY };
  const set = (k: string, l: string, r: string) => Object.assign(process.env, { LAYERZERO_API_KEY: k, ATLAS_LAYERZERO: l, ATLAS_RELAY: r });
  set("", "", "");
  check("nobody, by default", fundingRoute(ME) === null && FUNDING_PAUSED.length > 0);
  set("", "all", "");
  check("LayerZero needs its key", fundingRoute(ME) === null);
  set("key", "", "");
  check("the key alone turns nothing on", fundingRoute(ME) === null);
  set("key", `${stranger}, ${ME}`, "");
  check("listed wallets can try it first", fundingRoute(ME) === "layerzero" && fundingRoute("0x" + "33".repeat(20)) === null);
  set("key", "all", "1");
  check("then everyone", fundingRoute("0x" + "33".repeat(20)) === "layerzero");
  set("", "", "1");
  check("Relay only when switched on", fundingRoute(ME) === "relay");
  for (const [n, v] of Object.entries({ LAYERZERO_API_KEY: keep.k, ATLAS_LAYERZERO: keep.l, ATLAS_RELAY: keep.r })) v === undefined ? delete process.env[n] : (process.env[n] = v);
}

async function signing() {
  console.log("\nSigning through the app's wallet library");
  const command = cancelAllOrders({ account: ME, clientOrderId: "0x" + "00".repeat(16), market: { kind: "perp", id: 1 } });
  const build = (nonce: Parameters<typeof buildTransaction>[0]["nonce"]) =>
    buildTransaction({ atlasChainId: ATLAS_MAINNET.chainId, domainChainId: 5042, signer: ME, nonce, command });
  const client = createThirdwebClient({ clientId: "test" });
  const viaApp = ethers6Adapter.signer.toEthers({
    client,
    chain: defineChain(5042),
    account: privateKeyToAccount({ client, privateKey: KEY }),
  }) as unknown as ethers.Signer;
  for (const nonce of [{ value: 1, expiresAt: 1_900_000_000 }, { timestamp: BigInt("469555114762567680") }]) {
    const plain = await signAtlas(W, build(nonce));
    const app = await signAtlas(viaApp, build(nonce)).catch((e) => ({ raw: String(e.message) }));
    eq("the same bytes as a plain signer", app.raw, plain.raw);
  }
  const typed = build({ timestamp: BigInt(1) }).typed;
  eq(
    "the timestamp form's published type",
    ethers.TypedDataEncoder.from(typed.types).encodeType("AtlasTransaction"),
    "AtlasTransaction(uint8 txType,bytes1 sigSuite,Transaction_Increasing_Perp transaction)CancelAllOrders_Perp(address account,bytes16 clientOrderId,MarketId_Perp marketId)MarketId_Perp(bool Perp,uint32 value)Nonce_Increasing(bool Increasing,uint64 time_stamp_nonce)Transaction_Increasing_Perp(uint32 chainId,address authority,address signer,Nonce_Increasing nonce,bytes2 selector,CancelAllOrders_Perp command)",
  );
  const raw = (await signAtlas(W, build({ timestamp: BigInt("469555114762567680") }))).raw;
  eq("its bytes: a 01 tag and one number", raw.slice(2 + 92, 2 + 92 + 18), "01" + BigInt("469555114762567680").toString(16).padStart(16, "0"));
  const n = nextTimestampNonce(1791210612345);
  eq("the documented nonce", n, BigInt("469555114762567680"));
  eq("and the next in the same millisecond", nextTimestampNonce(1791210612345, n), BigInt("469555114762567936"));
}

async function sending() {
  console.log("\nWhen ATLAS doesn't answer");
  const signed = { raw: "0xabcd", digest: "0x" + "cd".repeat(32) };
  const run = async (script: Record<string, unknown[]>) => {
    let clock = 0;
    const sent: string[] = [];
    const client = atlasClient({
      fetch: (async (_u: string, init: RequestInit) => {
        const { method, params } = JSON.parse(init.body as string);
        if (method.startsWith("atlas.send")) sent.push(params[0]);
        const list = script[method] ?? [];
        const next = list.length > 1 ? list.shift() : list[0];
        if (next === undefined || next === "lost") throw new Error("timeout");
        return new Response(JSON.stringify(next));
      }) as unknown as typeof fetch,
    });
    const o = { until: 20_000, now: () => clock, sleep: async (ms: number) => void (clock += ms) };
    return { client, o, sent };
  };
  const SEND = "atlas.sendRawTransaction";
  const err = (code: number) => ({ error: { code, message: "x" } });
  const go = async (script: Record<string, unknown[]>) => {
    const x = await run(script);
    return { r: await sendCommand(x.client, ME, signed, x.o), sent: x.sent };
  };
  const none = { "atlas.getTransactionReceipt": [{ result: null }], "atlas.getTransactions": [{ result: { rows: [], nextCursor: null } }] };
  const row = (o: Any) => ({ "atlas.getTransactions": [{ result: { rows: [{ txId: signed.digest, result: null, error: null, ...o }], nextCursor: null } }] });

  let x = await go({ [SEND]: [{ result: { type: "a" } }] });
  check("an answer is taken as is", x.r.status === "applied" && x.sent.length === 1);
  x = await go({ [SEND]: [err(61)] });
  check("a refusal is final and sent once", x.r.status === "refused" && x.sent.length === 1);
  x = await go({ ...none, [SEND]: ["lost"], ...row({ result: { type: "placeOrderAccepted" } }) });
  check("a lost answer is looked up, not sent again", x.r.status === "applied" && x.sent.length === 1);
  x = await go({ ...none, [SEND]: ["lost"], ...row({ error: { code: 61, message: "x" } }) });
  check("a recorded refusal is a refusal", x.r.status === "refused");
  x = await go({ ...none, [SEND]: ["lost", { result: { type: "b" } }] });
  check("with no record the same bytes go again", x.r.status === "applied" && x.sent.length === 2 && x.sent[0] === x.sent[1]);
  x = await go({ ...none, [SEND]: ["lost", err(290)], "atlas.getTransactionReceipt": [{ result: null }, { result: { status: "committed" } }] });
  check("a used number on the resend isn't a refusal", x.r.status === "applied");
  x = await go({ ...none, [SEND]: ["lost"] });
  check("still nothing: it says so and stops", x.r.status === "unknown" && x.sent.length < 15);
  x = await go({ [SEND]: [err(-20001), { result: { type: "c" } }] });
  check("told to slow down, it waits and resends", x.r.status === "applied" && x.sent.length === 2);

  const e = await run({ "atlas.sendWalletReadyRequest": ["lost", { result: { type: "enableTradingApplied" } }] });
  check("Enable Trading is simply repeated", (await sendEnable(e.client, "0x00", [], e.o)).status === "applied");
}

async function terms() {
  console.log("\nThe terms");
  const text = new TextEncoder().encode("# Terms");
  const hash = ethers.keccak256(text);
  const client = (contentHash: string, documentUrl = "https://docs.atlas.layerzero.network/terms/1.md") =>
    atlasClient({
      fetch: (async () => new Response(JSON.stringify({ result: [{ terms: { id: "t", version: "1", contentHash }, effectiveAt: 0, documentUrl }] }))) as unknown as typeof fetch,
    });
  const get = async () => text.buffer as ArrayBuffer;
  const t = await loadTerms(client(hash), get);
  eq("the text matches its hash", t.text, "# Terms");
  eq("the accepted line", enableStatements(t)[0].value, `t@1 ${hash}`);
  const no = async (name: string, c: ReturnType<typeof atlasClient>) =>
    check(name, await loadTerms(c, get).then(() => false, () => true));
  await no("changed text is refused", client("0x" + "00".repeat(32)));
  await no("another site is refused", client(hash, "https://example.com/terms.md"));
}

function holdings() {
  console.log("\nWhat Portfolio shows");
  const cash = (total: string, asset = "USDT", place = "cross") => ({ place, asset, assetId: asset === "USDT" ? 1 : 9, total, available: total, held: "0" });
  const pos = (marketId: number, size: string, pnl: string | undefined, margin: string | undefined, marginMode = "isolated") => ({ marketId, symbol: "X", size, entryPrice: "98000", marginMode, unrealizedPnl: pnl, isolatedMargin: margin });
  const state = (over: object) =>
    ({ asOf: 0, staked: [], terms: null, walletState: "active", stpLevel: "account", cross: { balances: [cash("100")], positions: [] }, isolated: [], ...over }) as unknown as AccountState;
  const unit = (marketId: number, total: string, position?: object) => ({ marketId, symbol: "X", balance: cash(total, "USDT", "isolated"), ...(position ? { position } : {}) });
  const markets = [{ id: 1, base: "BTC", decimals: 0 }, { id: 2, base: "ETH", decimals: 1 }] as PerpMarket[];
  const sum = (rows: { valueUsd: number | null }[]) => rows.reduce((t, r) => t + (r.valueUsd ?? 0), 0);
  const order = { orderId: "perp:2:9", accountAddress: ME, marketId: 2, side: "buy", price: "1", size: "1", filledSize: "0", remainingSize: "1" } as unknown as Order;

  const open = readAccount(ME, state({ isolated: [unit(1, "50", pos(1, "0.0025", "-3.21", "50")), unit(2, "20")] }), null);
  const rows = perpRows(open, markets, {});
  near("the rows add up to cash, margin and profit or loss", sum(rows), 100 + 50 - 3.21 + 20, 1e-9);
  eq("a position counts its margin, not its full size", rows[0].valueUsd, 50 - 3.21);
  check("it names the side and entry", rows[0].sublabel === "Long from 98,000" && rows[0].amount === "0.0025 BTC", `${rows[0].sublabel} ${rows[0].amount}`);
  check("with its loss", rows[0].pnl?.usd === -3.21 && rows[0].pnl.share === "-6.4%", JSON.stringify(rows[0].pnl));
  check("money left behind has its own row", rows[1].label === "ETH" && rows[1].state.text === "Move it back");
  eq("a waiting order's margin says so", perpRows(readAccount(ME, state({ isolated: [unit(2, "20")] }), null, [order]), markets, {})[0].state.text, "Waiting");
  const both = perpRows(readAccount(ME, state({ isolated: [unit(1, "50", pos(1, "-1", "2", "50")), unit(2, "0")] }), null, [{ ...order, marketId: 1 }]), markets, {});
  near("an order beside a position isn't counted twice", sum(both), 152, 1e-9);
  check("a short says short", both[0].sublabel.startsWith("Short"));
  near("shared margin isn't counted twice", sum(perpRows(readAccount(ME, state({ cross: { balances: [cash("100")], positions: [pos(1, "1", "5", undefined, "cross")] } }), null), markets, {})), 105, 1e-9);
  const dark = perpRows(readAccount(ME, state({ isolated: [unit(1, "50", pos(1, "1", undefined, "50"))] }), null), markets, {})[0];
  check("an unknown profit is unknown, not zero", dark.valueUsd === null && dark.pnl === null);
  const zro = readAccount(ME, state({ staked: [cash("10", "ZRO", "staked")] }), null);
  near("a staked coin counts at its price", sum(perpRows(zro, markets, { ZRO: 0.5 })), 105, 1e-9);
  eq("without a price it is unknown", perpRows(zro, markets, {})[1].valueUsd, null);
  eq("a wallet ATLAS never saw has no rows", perpRows(NO_ACCOUNT, markets, {}).length, 0);
  const at = (pnl: string) => perpAlerts(readAccount(ME, state({ isolated: [unit(1, "50", pos(1, "1", pnl, "50"))] }), null), markets)[0]?.severity;
  check("it warns as the margin runs out", at("-29") === undefined && at("-30") === "warning" && at("-40") === "critical" && at("40") === undefined);
}

async function main() {
  orders();
  limits();
  accounts();
  money();
  layerzero();
  holdings();
  await signing();
  await sending();
  await terms();
  console.log(`\n${pass} passed, ${fail} failed\n`);
  process.exit(fail > 0 ? 1 : 0);
}
main();
