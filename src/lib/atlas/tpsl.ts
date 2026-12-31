import { ethers } from "ethers";
import type { AdvancedOrder, OmsRejectReason, SlotPlan } from "./api.generated";
import { SCALE, address, bool, fixed, int, toMantissa, uint } from "./bytes";
import type { BuilderFee, EncodedCommand, Market, Types } from "./commands";
import { MAX_BUILDER_FEE_BPS } from "./config";
import type { OpenPosition } from "./trade";

/**
 * Take profit and stop loss. ATLAS holds these itself and closes the position when
 * its own mark price gets there, so they work with the browser closed. It does that
 * with a key of its own, which the user allows once and which can only close.
 *
 * One pair per position. What is set can only be read back with a signature, so
 * this also decides when our own note of it can be trusted.
 */
export interface Exits {
  tp?: string;
  sl?: string;
}
type Side = keyof Exits;

/* ------------------------------------------------------------ the commands -- */

const f = (type: string, name: string) => ({ type, name });
const SLOT_PLAN = [
  f("uint8", "triggerRef"),
  f("int64", "triggerPrice"),
  f("uint8", "orderType"),
  f("uint8", "timeInForce"),
  f("bool", "hasPrice"),
  f("int64", "price"),
];
const ENTRY_PLAN = [
  f("uint8", "side"),
  f("int64", "quantity"),
  f("uint8", "orderType"),
  f("uint8", "timeInForce"),
  f("bool", "hasPrice"),
  f("int64", "price"),
  f("bool", "postOnly"),
  f("bool", "hasOpeningMargin"),
  f("int128", "openingMargin"),
];
const ZERO = BigInt(0);
const NO_ENTRY = {
  side: 0, quantity: ZERO, orderType: 0, timeInForce: 0, hasPrice: false, price: ZERO,
  postOnly: false, hasOpeningMargin: false, openingMargin: ZERO,
};
const NO_ID = "0x" + "00".repeat(16);

/**
 * Watches the mark price, which one odd trade can't move, and closes at the market.
 * Good till cancelled, so if a crash leaves part unsold it stays on offer instead of
 * being dropped.
 */
function slot(price: string | undefined) {
  if (price === undefined)
    return {
      value: { triggerRef: 0, triggerPrice: ZERO, orderType: 0, timeInForce: 0, hasPrice: false, price: ZERO },
      bytes: "00",
    };
  const trigger = toMantissa(price, SCALE.price);
  if (trigger <= ZERO) throw new Error("The trigger price must be more than zero.");
  return {
    value: { triggerRef: 0, triggerPrice: trigger, orderType: 1, timeInForce: 1, hasPrice: false, price: ZERO },
    bytes: "01" + "00" + int(trigger, 8) + "01" + "01" + "00",
  };
}
const sides = (e: Exits) => {
  if (e.tp === undefined && e.sl === undefined) throw new Error("Set a take profit or a stop loss.");
  const tp = slot(e.tp);
  const sl = slot(e.sl);
  return {
    value: { hasTakeProfit: e.tp !== undefined, takeProfit: tp.value, hasStopLoss: e.sl !== undefined, stopLoss: sl.value },
    bytes: tp.bytes + sl.bytes,
  };
};
const SIDE_FIELDS = [
  f("bool", "hasTakeProfit"),
  f("SlotPlan", "takeProfit"),
  f("bool", "hasStopLoss"),
  f("SlotPlan", "stopLoss"),
];

const command = (name: string, selector: string, account: string, types: Types, value: Record<string, unknown>, body: string): EncodedCommand => ({
  name, selector, variants: [], types, value, body, account,
});

export function createTpSl(o: {
  account: string;
  market: Market;
  clientOrderId: string;
  mode: "cross" | "isolated";
  exits: Exits;
  builderFee?: BuilderFee;
}): EncodedCommand {
  const s = sides(o.exits);
  const mode = o.mode === "isolated" ? 1 : 0;
  const fee = o.builderFee ? toMantissa(o.builderFee.builderFeeBps, SCALE.feeBps) : ZERO;
  if (o.market.kind !== "perp") throw new Error("Only a perp can have a take profit or stop loss.");
  if (fee < ZERO || fee > toMantissa(MAX_BUILDER_FEE_BPS.perp, SCALE.feeBps)) throw new Error("That builder fee is out of range.");
  return command(
    "CreateTpSlOrderV2",
    "0x9032",
    o.account,
    {
      BuilderFee: [f("address", "appBuilderId"), f("int64", "builderFeeBps")],
      SlotPlan: SLOT_PLAN,
      EntryPlanV2: ENTRY_PLAN,
      CreateTpSlOrderV2: [
        f("address", "accountAddress"),
        f("uint8", "marketKind"),
        f("uint32", "marketId"),
        f("bytes16", "clOrdId"),
        f("uint8", "marginMode"),
        ...SIDE_FIELDS,
        f("bool", "hasEntry"),
        f("EntryPlanV2", "entry"),
        f("bool", "hasBuilderFee"),
        f("BuilderFee", "builderFee"),
      ],
    },
    {
      accountAddress: o.account,
      marketKind: 1,
      marketId: o.market.id,
      clOrdId: o.clientOrderId,
      marginMode: mode,
      ...s.value,
      hasEntry: false,
      entry: NO_ENTRY,
      hasBuilderFee: !!o.builderFee,
      builderFee: { appBuilderId: o.builderFee?.appBuilderId ?? ethers.ZeroAddress, builderFeeBps: fee },
    },
    address(o.account) +
      "01" +
      uint(o.market.id, 4) +
      fixed(o.clientOrderId, 16) +
      uint(mode, 1) +
      s.bytes +
      bool(false) +
      (o.builderFee ? "01" + address(o.builderFee.appBuilderId) + int(fee, 8) : "00"),
  );
}

const target = (parentOrderId: string) => {
  if (!/^\d+$/.test(parentOrderId)) throw new Error("Bad order number.");
  return {
    value: { targetKind: 0, parentOrderId: BigInt(parentOrderId), origClOrdId: NO_ID },
    bytes: "00" + uint(BigInt(parentOrderId), 8),
  };
};

/** Changes the sides named and leaves the other as it is. */
export function updateTpSl(o: { account: string; parentOrderId: string; clientOrderId: string; exits: Exits }): EncodedCommand {
  const t = target(o.parentOrderId);
  const s = sides(o.exits);
  return command(
    "UpdateTpSlOrder",
    "0xf9d9",
    o.account,
    {
      SlotPlan: SLOT_PLAN,
      UpdateTpSlOrder: [
        f("address", "accountAddress"),
        f("uint8", "targetKind"),
        f("uint64", "parentOrderId"),
        f("bytes16", "origClOrdId"),
        f("bytes16", "clOrdId"),
        ...SIDE_FIELDS,
      ],
    },
    { accountAddress: o.account, ...t.value, clOrdId: o.clientOrderId, ...s.value },
    address(o.account) + t.bytes + fixed(o.clientOrderId, 16) + s.bytes,
  );
}

export function cancelTpSl(o: { account: string; parentOrderId: string; clientOrderId: string; which: Side | "both" }): EncodedCommand {
  const t = target(o.parentOrderId);
  const which = { tp: 0, sl: 1, both: 2 }[o.which];
  return command(
    "CancelTpSlOrder",
    "0x846a",
    o.account,
    {
      CancelTpSlOrder: [
        f("address", "accountAddress"),
        f("uint8", "targetKind"),
        f("uint64", "parentOrderId"),
        f("bytes16", "origClOrdId"),
        f("uint8", "slot"),
        f("bytes16", "clOrdId"),
      ],
    },
    { accountAddress: o.account, ...t.value, slot: which, clOrdId: o.clientOrderId },
    address(o.account) + t.bytes + uint(which, 1) + fixed(o.clientOrderId, 16),
  );
}

/* --------------------------------------------------------- what it would do -- */

export interface ExitCheck {
  side: "long" | "short";
  size: string;
  entry: number;
  liquidation: number | null;
  mark: number;
  exits: Exits;
}
/** Profit or loss at each trigger before fees, or why the prices can't work. */
export function planExits(c: ExitCheck): { tp?: number; sl?: number } | { problem: string } {
  const long = c.side === "long";
  const out: { tp?: number; sl?: number } = {};
  if (!(c.mark > 0)) return { problem: "There is no market price right now. Try again soon." };
  for (const key of ["tp", "sl"] as const) {
    const text = c.exits[key];
    if (text === undefined) continue;
    const name = key === "tp" ? "take profit" : "stop loss";
    if (!/^\d{1,9}(\.\d{1,10})?$/.test(text) || !(Number(text) > 0)) return { problem: `Enter a price for your ${name}.` };
    const at = Number(text);
    const above = (key === "tp") === long;
    if (above ? at <= c.mark : at >= c.mark)
      return { problem: `Your ${name} has to be ${above ? "above" : "below"} the market price, or it would close right away.` };
    if (key === "sl" && c.liquidation && (long ? at <= c.liquidation : at >= c.liquidation))
      return { problem: `Your stop loss is past the liquidation price, so it would come too late. Move it closer to the market price.` };
    out[key] = (long ? 1 : -1) * (at - c.entry) * Number(c.size);
  }
  return out;
}

const REJECTED: Partial<Record<OmsRejectReason, string>> = {
  occupied: "This position already has a take profit or stop loss set somewhere else. Press Check to load it.",
  notOpen: "That take profit or stop loss has already ended. Press Check to see what is set now.",
  unknownTarget: "ATLAS can't find that take profit or stop loss. Press Check to see what is set now.",
  underWork: "This position is being liquidated.",
  reduceOnly: "ATLAS has limited this wallet, so it can't set these.",
  account: "This ATLAS account can't have a take profit or stop loss.",
  instrument: "This market doesn't offer a take profit or stop loss.",
  malformed: "ATLAS didn't accept these prices, or the position has already closed.",
};
export const rejection = (r: OmsRejectReason): string => `${REJECTED[r] ?? `ATLAS refused this (${r}).`} Nothing was changed.`;

/* ----------------------------------------------------------- what is set now -- */

/** One position's pair, with enough about the position to notice it is no longer the same one. */
export interface SetExits extends Exits {
  parentOrderId: string;
  side: "long" | "short";
  size: string;
  entry: number | null;
  /** ATLAS's key at the time. Without it nothing fires. */
  key: string;
}
/**
 * Our note, by market. `nonce` counts the wallet's take-profit and stop-loss requests.
 * ATLAS publishes that count, so if it hasn't moved, nothing was changed elsewhere.
 */
export interface ExitNote {
  nonce: string;
  set: Record<string, SetExits>;
}
export type ExitState = { state: "none" } | { state: "unknown" } | ({ state: "set" } & SetExits);

export function exitsFor(note: ExitNote | null, nonce: string | undefined, p: OpenPosition, keys: string[]): ExitState {
  if (nonce === undefined) return { state: "unknown" };
  if (BigInt(nonce) > BigInt(note?.nonce ?? 0)) return { state: "unknown" };
  const s = note?.set[p.marketId];
  if (!s) return { state: "none" };
  const same = s.side === p.side && Number(s.size) === Number(p.size) && s.entry === p.entry && keys.includes(s.key);
  return same ? { state: "set", ...s } : { state: "unknown" };
}

/** The note rebuilt from ATLAS's own list. A side that has ended or already fired isn't set any more. */
export function noteFrom(nonce: string, orders: AdvancedOrder[], positions: OpenPosition[], key: string): ExitNote {
  const set: ExitNote["set"] = {};
  for (const o of orders) {
    const p = positions.find((x) => x.marketId === o.marketId && x.mode === o.marginMode);
    if (!p || o.strategy.type !== "tpSl") continue;
    const at = (x: { plan: SlotPlan; state: unknown } | null) =>
      x && (x.state === "armed" || x.state === "pending" || (typeof x.state === "object" && x.state !== null && "faulted" in x.state))
        ? x.plan.triggerPrice
        : undefined;
    const tp = at(o.strategy.takeProfit);
    const sl = at(o.strategy.stopLoss);
    if (tp === undefined && sl === undefined) continue;
    set[p.marketId] = {
      ...(tp !== undefined ? { tp } : {}),
      ...(sl !== undefined ? { sl } : {}),
      parentOrderId: o.parentOrderId,
      side: p.side,
      size: p.size,
      entry: p.entry,
      key,
    };
  }
  return { nonce, set };
}

/** What has to be sent to get from one pair to the other. */
export function changes(before: Exits, after: Exits): { set: Exits; drop: Side | "both" | null } {
  const set: Exits = {};
  for (const k of ["tp", "sl"] as const)
    if (after[k] !== undefined && (before[k] === undefined || Number(after[k]) !== Number(before[k]))) set[k] = after[k];
  const gone = (["tp", "sl"] as const).filter((k) => before[k] !== undefined && after[k] === undefined);
  return { set, drop: gone.length === 0 ? null : after.tp === undefined && after.sl === undefined ? "both" : gone[0] };
}
