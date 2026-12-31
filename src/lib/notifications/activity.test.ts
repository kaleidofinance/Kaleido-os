/**
 * describePlan / newFills. Run: npx tsx src/lib/notifications/activity.test.ts
 */
import { describePlan, newFills, isRepeat, isStaleUpdate, newPerpEvents, type PerpFill } from "./activity";
import { categorise } from "./taxonomy";
import type { Intent } from "@/lib/v2/intents/types";

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) {
    passed++;
    console.log(`  ok   ${name}`);
  } else {
    failed++;
    console.log(`  FAIL ${name}${detail ? " — " + detail : ""}`);
  }
}

const I = (kind: string) => ({ kind }) as unknown as Intent;
const step = (title: string, skipped = false) => ({ title, skipped });

{
  const n = describePlan([I("approve"), I("aggregatorSwap")], [step("Approve USDC", true), step("Swap 50 USDC → EURC")]);
  check("swap after approve is a swap", n?.title === "Swap confirmed" && n.actionType === "trade_executed", JSON.stringify(n));
  check("body is the swap step, approve dropped", n?.body === "Swap 50 USDC → EURC", n?.body);
  check("swap files under Orders", categorise("trade_executed") === "orders");
}
{
  const n = describePlan([I("placeOrder")], [step("Place limit order")]);
  check("placeOrder → order_placed", n?.actionType === "order_placed" && n.title === "Limit order placed", JSON.stringify(n));
}
{
  const n = describePlan([I("cancelAllOrders")], [step("Cancel 3 orders")]);
  check("cancel all → order_cancelled", n?.actionType === "order_cancelled", JSON.stringify(n));
}
{
  const n = describePlan([I("approve"), I("bridge")], [step("Approve USDC"), step("Bridge 20 USDC to Arc")]);
  check("bridge → bridge_executed", n?.actionType === "bridge_executed" && n.title === "Bridge sent", JSON.stringify(n));
  check("a non-skipped approve is still left out of the body", n?.body === "Bridge 20 USDC to Arc", n?.body);
}
{
  const n = describePlan([I("swap")], [step("Swap 1 WUSDC → EURC")], "agent");
  check("agent plan → agent_action under Agent", n?.actionType === "agent_action" && categorise("agent_action") === "agent", JSON.stringify(n));
  check("agent title is prefixed Luca", n?.title === "Luca: swap confirmed", n?.title);
}
check("an approve-only plan says nothing", describePlan([I("approve")], [step("Approve")]) === null);
check("order_filled is an Orders category", categorise("order_filled") === "orders");

const row = (hash: string, fills: number, interval = 0) => ({ hash, fills, tokenIn: "0xa", tokenOut: "0xb", interval });
{
  const r = newFills([row("0xAA", 2)], null);
  check("first read is a baseline: nothing announced", r.filled.length === 0);
  check("baseline records current fills (lowercased key)", r.next["0xaa"] === 2, JSON.stringify(r.next));
}
{
  const r = newFills([row("0xaa", 3), row("0xbb", 1)], { "0xaa": 2, "0xbb": 1 });
  check("a fill count that went up is announced once", r.filled.length === 1 && r.filled[0].hash === "0xaa");
  const again = newFills([row("0xaa", 3), row("0xbb", 1)], r.next);
  check("the same state again announces nothing", again.filled.length === 0);
}
{
  const r = newFills([row("0xcc", 1)], { "0xaa": 2 });
  check("a new order already filled since baseline is announced", r.filled.length === 1 && r.filled[0].hash === "0xcc");
}
{
  const r = newFills([row("0xaa", 0)], { "0xaa": 0 });
  check("an unfilled order is not announced", r.filled.length === 0);
}

const HOUR = 3_600_000;
const said = (id: string, timestamp: number, body = "Swap 1 USDC → EURC") => ({ id, title: "Swap confirmed", body, timestamp });
check("the same words moments apart are one event", isRepeat(said("a", 0), said("b", 5_000)));
check("the same swap an hour later is a new one", !isRepeat(said("a", 0), said("b", HOUR)));
check("the same id is always the same one", isRepeat(said("a", 0), said("a", HOUR)));
check("a two-month-old product update is stale", isStaleUpdate({ actionType: "product_update", timestamp: 0 }, 60 * 24 * HOUR));
check("a fresh one is not", !isStaleUpdate({ actionType: "product_update", timestamp: 0 }, 24 * HOUR));
check("an old liquidation is kept", !isStaleUpdate({ actionType: "liquidation", timestamp: 0 }, 60 * 24 * HOUR));

const fill = (timestamp: number, extra: Partial<PerpFill> = {}): PerpFill => ({ marketId: 1, orderId: `o${timestamp}`, timestamp, liquidity: "taker", ...extra });
{
  const r = newPerpEvents([fill(5, { liquidation: true })], null);
  check("a wallet's first look at ATLAS announces nothing", r.events.length === 0 && r.next === 5);
}
{
  const r = newPerpEvents([fill(5, { liquidation: true }), fill(6, { liquidation: true }), fill(3, { marketId: 2, liquidation: true })], 4);
  check("a liquidation in pieces is announced once", r.events.length === 1 && r.events[0].kind === "liquidated" && r.next === 6);
}
{
  const m = { liquidity: "maker" as const, orderId: "x" };
  const r = newPerpEvents([fill(5, m), fill(6, m), fill(7)], 4);
  check("a waiting order that filled is announced once, a market trade isn't", r.events.length === 1 && r.events[0].kind === "filled");
  check("nothing new, nothing said", newPerpEvents([fill(5, m), fill(7)], r.next).events.length === 0);
}
{
  const r = newPerpEvents([fill(5, { origin: "stop_loss", liquidity: "taker", orderId: "s" }), fill(6, { origin: "stop_loss", liquidity: "maker", orderId: "s" })], 4);
  check("a stop loss that fired is announced once, as one", r.events.length === 1 && r.events[0].kind === "stop_loss");
}
check("no fills yet starts the count at zero", newPerpEvents([], null).next === 0);

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
