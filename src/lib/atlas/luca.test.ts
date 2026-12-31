/** Run: npm run test:atlasluca. How Luca reads and checks a perp trade. No network. */
import { filterToolsForTurn, TOOL_CATALOG } from "../ai/toolCatalog";
import { TRADE_PERP } from "../ai/perpTools";
import type { SymbolInfo } from "./api.generated";
import { decidePerp, findMarket, isPerpTalk, parsePerp, perpCap, perpFromChat, perpRequest, type PerpFacts } from "./luca";
import { toMarkets } from "./marketData";
import { NO_ACCOUNT, pnlPercent, type Account } from "./trade";

let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, detail: unknown = "") => {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? "  ok  " : " FAIL "} ${name}${ok ? "" : ` ${JSON.stringify(detail)}`}`);
};
const same = (name: string, got: unknown, want: unknown) =>
  check(name, JSON.stringify(got) === JSON.stringify(want), got);

const open = (market: string, side: string, margin: string, more = {}) => ({ action: "open", market, side, margin, ...more });
same("full command", parsePerp("long BTC with $20 at 3x"), open("BTC", "long", "20", { leverage: 3 }));
same("name and limit", parsePerp("Short gold using 15 usdt 2x at 4,200."), open("XAU", "short", "15", { leverage: 2, limitPrice: "4200" }));
same("small price", parsePerp("go short on PUMP with 10 usdt 5x leverage at 0.0036"), open("PUMP", "short", "10", { leverage: 5, limitPrice: "0.0036" }));
same("no leverage said", parsePerp("please long nvidia with 25 usdc"), open("NVDA", "long", "25"));
same("name with a number", parsePerp("long us500 with $20 2x"), open("US500", "long", "20", { leverage: 2 }));
same("close", parsePerp("close my PUMP short"), { action: "close", market: "PUMP", side: "short" });
same("close by market", parsePerp("close my ETH position"), { action: "close", market: "ETH" });
same("close the only one", parsePerp("close my perp position"), { action: "close" });
same("cancel", parsePerp("cancel my ETH perp order"), { action: "cancel", market: "ETH" });
for (const s of [
  "long BTC", "long $20 BTC", "long BTC with $20 and set a stop loss at 60000", "should I long BTC with $20?",
  "close half my PUMP short", "close 50% of my PUMP short", "cancel my ETH order", "close my USDC/ETH position",
  "swap 20 usdc to eth", "long DOGE with $20", "long BTC and ETH with $20", "don't long BTC with $20",
  "long BTC with $20 at 3x 5x", "close my ETH position and my BTC position", "long BTC with 20",
]) same(`left to others: ${s}`, parsePerp(s), null);
for (const s of ["how are my perps doing", "what's the BTC funding rate", "can I go short on gold", "is my PUMP short safe", "long BTC"])
  check(`about perps: ${s}`, isPerpTalk(s));
for (const s of ["how long does a bridge take", "swap 20 usdc to eth", "what is my health factor", "stake 100 KLD", "remove position 42", "show me my ETH", "am I close to liquidation"])
  check(`not about perps: ${s}`, !isPerpTalk(s));

same("model's odd values are cleaned", perpRequest({ action: "open", market: "BTC", side: "long", margin: "$1,000", leverage: "3x" }), open("BTC", "long", "1000", { leverage: 3 }));
same("unknown action", perpRequest({ action: "add", market: "BTC" }), null);

const base = {
  kind: "perp", status: "ACTIVE", mode: "NORMAL", tickSize: "0.1", lotSize: "0.00001", minOrderSize: "0.00001", minOrderNotional: "10",
  maxOrderSize: "1000", maxOrderNotional: "1000000", imrBps: 250, mmrBps: 125, aggressiveCollarBps: 500, passiveCollarBps: 5000,
};
const symbols = [{ ...base, marketId: 1, baseAsset: "BTC" }, { ...base, marketId: 2, baseAsset: "ETH" }] as unknown as SymbolInfo[];
const facts = (account: Partial<Account> = {}, cap = 1000): PerpFacts => ({
  markets: toMarkets(symbols),
  info: { 1: symbols[0], 2: symbols[1] },
  account: { ...NO_ACCOUNT, state: "active", free: 100, freeText: "100.00", ...account },
  quote: async () => ({ bids: [{ price: 99_990, size: 50 }], asks: [{ price: 100_000, size: 50 }], mark: 99_995 }),
  cap,
});
const pos = (marketId: number, side: "long" | "short") => ({ marketId, side, size: "0.001", entry: 100_000, pnl: -1.5, liquidation: 90_000, mode: "isolated" as const, margin: 20 });
const order = (marketId: number) => ({ marketId, seq: "9", side: "long" as const, size: "0.001", filled: "0", remaining: "0.001", price: 90_000 });
const btc = { action: "open", market: "BTC", side: "long", margin: "20" } as const;

async function main() {
  check("finds BTC-PERP", findMarket(toMarkets(symbols), "BTC-PERP")?.id === 1);
  check("finds bitcoin", findMarket(toMarkets(symbols), "bitcoin")?.id === 1);
  let a = await decidePerp({ ...btc, leverage: 3 }, facts());
  same("proposal", a.proposal, { action: "open", marketId: 1, base: "BTC", side: "long", margin: "20", leverage: 3 });
  same("survives the trip to the browser", perpFromChat({ context: { perp: JSON.parse(JSON.stringify(a.proposal)) } }), { action: "open", side: "long", margin: "20", leverage: 3, base: "BTC", marketId: 1 });
  check("says what can be lost", a.text.includes("lose the $20.00"), a.text);
  a = await decidePerp(btc, facts());
  check("says it chose the leverage", a.proposal?.leverage === 2 && a.text.includes("2x"), a);
  a = await decidePerp({ action: "open", market: "BTC", side: "long", positionUsd: "100", leverage: 3 }, facts());
  check("position size becomes margin, never more", a.proposal?.margin === "33.33", a);
  a = await decidePerp({ ...btc, limitPrice: "90000" }, facts());
  check("limit order waits", a.proposal?.limitPrice === "90000" && a.text.includes("waits until BTC falls to 90000"), a);
  a = await decidePerp(btc, facts({ free: 0 }));
  check("tells them the wallet pays", /comes from your wallet/.test(a.text), a.text);

  const no = async (name: string, r: Parameters<typeof decidePerp>[0], f: PerpFacts, says: RegExp) => {
    const x = await decidePerp(r, f);
    check(name, !x.proposal && says.test(x.text), x);
  };
  await no("over the limit counts the whole position", { ...btc, margin: "50", leverage: 5 }, facts({}, 200), /above the \$200.00 limit/);
  await no("too much leverage", { ...btc, leverage: 50 }, facts(), /most leverage/);
  await no("too small", { ...btc, margin: "2" }, facts(), /smallest position/);
  await no("unknown market", { ...btc, market: "DOGE" }, facts(), /no DOGE perp/);
  await no("never picks a side", { action: "open", market: "BTC", margin: "20" }, facts(), /long or short/);
  await no("never picks an amount", { action: "open", market: "BTC", side: "long" }, facts(), /How much/);
  await no("already open", btc, facts({ positions: [pos(1, "short")] }), /already have a BTC short/);
  await no("already waiting", btc, facts({ orders: [order(1)] }), /already have a BTC order/);
  await no("money set aside", btc, facts({ pools: [1] }), /Move it back/);
  await no("another owner", btc, facts({ owner: false }), /another wallet/);
  await no("exit only", btc, facts({ state: "exit_only" }), /limited this wallet/);
  await no("nothing to close", { action: "close", market: "BTC" }, facts(), /don't have a BTC perp position/);
  await no("wrong side to close", { action: "close", market: "BTC", side: "long" }, facts({ positions: [pos(1, "short")] }), /don't have a long BTC/);
  await no("asks which to close", { action: "close" }, facts({ positions: [pos(1, "long"), pos(2, "short")] }), /BTC, ETH/);

  a = await decidePerp({ action: "close" }, facts({ positions: [pos(1, "short")], orders: [order(1)] }, 0));
  check("closing the only one is never capped", a.proposal?.marketId === 1 && a.proposal.action === "close" && /cancelled first/.test(a.text), a);
  a = await decidePerp({ action: "cancel", market: "BTC" }, facts({ orders: [order(1)] }));
  check("cancel", a.proposal?.action === "cancel" && a.text.includes("90,000"), a);

  check("loss as a share of margin", pnlPercent({ pnl: -4.14, margin: 15.12 }) === "-27.4%" && pnlPercent({ pnl: 1.5, margin: 15 }) === "+10.0%" && pnlPercent({ pnl: 1, margin: null }) === null && pnlPercent({ pnl: -0.001, margin: 15 }) === "0.0%");
  check("cap takes the lower limit", perpCap({ maxPerAction: 1000, maxPerDay: 300 }) === 300 && perpCap(undefined) === 25_000);
  check("a bad proposal is dropped", perpFromChat({ context: { perp: { action: "open", base: "BTC", marketId: 1 } } }) === undefined && perpFromChat({}) === undefined);
  const names = (o: object) => filterToolsForTurn(undefined, o).map((t) => t.name);
  check("others never see the tools", !names({}).includes(TRADE_PERP) && !TOOL_CATALOG.some((t) => t.name === TRADE_PERP));
  check("listed wallets do, except in research mode", names({ perps: true }).includes(TRADE_PERP) && !names({ perps: true, readOnly: true }).includes(TRADE_PERP));

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
void main();
