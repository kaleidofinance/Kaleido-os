import type { AccountState, KeyList, Order, SymbolInfo } from "./api.generated";
import type { AtlasError } from "./client";
import { toMantissa } from "./bytes";
import {
  cancelOrder,
  marketFromId,
  newClientOrderId,
  type BuilderFee,
  type PlaceOrder,
} from "./commands";
import { KALEIDO_BUILDER_ID, KALEIDO_PERP_FEE_BPS, KALEIDO_PERP_FEE_CAP_BPS } from "./config";

/**
 * What an ATLAS account can do and what an order would do to it, as plain
 * calculations. The form and Luca both use these, so they cannot disagree.
 *
 * Every position opens on isolated margin: it can lose what was put into it and
 * nothing else in the account.
 */

/* ------------------------------------------------------------- the account -- */

export interface OpenPosition {
  marketId: number;
  side: "long" | "short";
  /** Always positive, as ATLAS spells it. */
  size: string;
  entry: number | null;
  pnl: number | null;
  liquidation: number | null;
  mode: "cross" | "isolated";
  margin: number | null;
}
/** Profit or loss as a share of the margin put in, such as "-27.4%". Null on shared margin. */
export const pnlPercent = (p: Pick<OpenPosition, "pnl" | "margin">): string | null => {
  if (p.pnl === null || !p.margin || p.margin <= 0) return null;
  const v = ((p.pnl / p.margin) * 100).toFixed(1);
  return `${Number(v) > 0 ? "+" : ""}${Number(v) === 0 ? "0.0" : v}%`;
};
/** A limit order that hasn't fully filled yet. */
export interface WaitingOrder {
  marketId: number;
  /** ATLAS's number for it, which is what a cancel names. */
  seq: string;
  side: "long" | "short";
  size: string;
  filled: string;
  remaining: string;
  price: number | null;
  /** It can only close: what is left of a take profit or stop loss that fired. */
  closing?: boolean;
}
export interface Account {
  /** `none`: ATLAS has never seen this address. `pending`: funded, not enabled. */
  state: "none" | "pending" | "active" | "exit_only";
  /** USDT that can open a position or be withdrawn. */
  free: number;
  freeText: string;
  positions: OpenPosition[];
  /** Limit orders still waiting for their price, newest first. */
  orders: WaitingOrder[];
  /** USDT left behind by closed positions and cancelled orders, by market. */
  leftover: Record<number, string>;
  /** Every coin outside the market pools. */
  cash: { symbol: string; place: "cross" | "staked"; total: string }[];
  /** USDT in each market's own pool, before profit or loss. */
  pooled: Record<number, string>;
  /** Markets where a separate margin pool holds something, open or not. */
  pools: number[];
  owner: boolean;
  /** The wallet's own permission to trade, or null when it has none. */
  key: { mode: "gapless" | "increasing"; full: boolean; last: bigint; feeCapBps: number } | null;
  ownerNonce: bigint;
  /** Other keys allowed to act here. ATLAS's own is one once a take profit or stop loss was set. */
  helpers: { address: string; feeCapBps: number }[];
}

export const NO_ACCOUNT: Account = {
  state: "none",
  free: 0,
  freeText: "0",
  positions: [],
  orders: [],
  leftover: {},
  cash: [],
  pooled: {},
  pools: [],
  owner: true,
  key: null,
  ownerNonce: BigInt(0),
  helpers: [],
};

const USDT_ID = 1;
const num = (v: string | undefined | null) => (v === undefined || v === null ? null : Number(v));
/** Down to a cent, so a figure never promises more than there is. */
export const floorCents = (n: number) => Math.max(0, Math.floor(n * 100 + 1e-7) / 100);
export const ceilCents = (n: number) => Math.ceil(n * 100 - 1e-7) / 100;

export function readAccount(
  wallet: string,
  s: AccountState,
  k: KeyList | null,
  resting: Order[] = [],
): Account {
  const me = wallet.toLowerCase();
  const cash = Number(s.cross.balances.find((b) => b.assetId === USDT_ID)?.available ?? 0);
  /* A loss elsewhere can make less of the cash usable than its balance says. */
  const free = floorCents(
    s.health ? Math.min(cash, Number(s.health.availableToTrade)) : cash,
  );
  const live = [
    ...s.cross.positions,
    ...s.isolated.flatMap((u) => (u.position ? [u.position] : [])),
  ].filter((p) => Number(p.size) !== 0);
  const open = new Set(live.map((p) => p.marketId));
  const orders = resting.flatMap((o): WaitingOrder[] => {
    const seq = o.orderId?.split(":")[2];
    if (!seq || !(Number(o.remainingSize) > 0) || o.accountAddress.toLowerCase() !== me) return [];
    return [
      {
        marketId: o.marketId,
        seq,
        side: o.side === "buy" ? "long" : "short",
        size: o.size,
        filled: o.filledSize,
        remaining: o.remainingSize,
        price: num(o.price),
        ...(o.reduceOnly ? { closing: true } : {}),
      },
    ];
  });
  /* A waiting order's margin already sits in the market's pool. It isn't left over. */
  const waiting = new Set(orders.map((o) => o.marketId));
  const binding = k?.keys
    .find((key) => key.instructionKey.toLowerCase() === me)
    ?.bindings.find((b) => b.accountAddress.toLowerCase() === me);
  return {
    state: s.walletState,
    free,
    freeText: free.toFixed(2),
    positions: live.map((p) => ({
      marketId: p.marketId,
      side: p.size.startsWith("-") ? "short" : "long",
      size: p.size.replace(/^-/, ""),
      entry: num(p.entryPrice),
      pnl: num(p.unrealizedPnl),
      /* ATLAS documents one name and its published types another. */
      liquidation: num(p.liquidationPrice ?? (p as { estLiquidationPrice?: string }).estLiquidationPrice),
      mode: p.marginMode,
      margin: num(p.isolatedMargin),
    })),
    orders,
    leftover: Object.fromEntries(
      s.isolated
        .filter(
          (u) => !open.has(u.marketId) && !waiting.has(u.marketId) && Number(u.balance.total) > 0,
        )
        .map((u) => [u.marketId, u.balance.total]),
    ),
    cash: [
      ...s.cross.balances.map((b) => ({ symbol: b.asset, place: "cross" as const, total: b.total })),
      ...s.staked.map((b) => ({ symbol: b.asset, place: "staked" as const, total: b.total })),
    ],
    pooled: Object.fromEntries(s.isolated.map((u) => [u.marketId, u.balance.total])),
    pools: s.isolated
      .filter((u) => open.has(u.marketId) || Number(u.balance.total) !== 0)
      .map((u) => u.marketId),
    owner: !k || k.ownerAddress?.toLowerCase() === me,
    key: binding
      ? {
          mode: binding.nonceMode === "GAPLESS" ? "gapless" : "increasing",
          full: binding.scope === "INSTRUCTION_KEY_SCOPE_FULL",
          last: BigInt(binding.lastGaplessNonce ?? 0),
          feeCapBps: Number(binding.builderFeeCap.perpBps),
        }
      : null,
    ownerNonce: BigInt(k?.ownerKeyNonce ?? 0),
    helpers: (k?.keys ?? []).flatMap((key) =>
      key.instructionKey.toLowerCase() === me
        ? []
        : key.bindings
            .filter((b) => b.accountAddress.toLowerCase() === me && b.nonceMode === "INCREASING")
            .map((b) => ({ address: key.instructionKey.toLowerCase(), feeCapBps: Number(b.builderFeeCap.perpBps) })),
    ),
  };
}

/** Whether the wallet agreed to a fee this high. ATLAS refuses an order above it. */
const agreed = (a: Account, bps: string): boolean => (a.key?.feeCapBps ?? 0) >= Number(bps);

/** Whether the wallet still has to sign Enable Trading before it opens a position. */
export const needsEnabling = (a: Account): boolean =>
  a.state === "none" || a.state === "pending" || !a.key?.full || !agreed(a, KALEIDO_PERP_FEE_CAP_BPS);

/* --------------------------------------------------------------- the order -- */

/** ATLAS's base taker rate. Volume or staked ZRO can only lower it. */
export const TAKER_FEE = 0.00045;
/** Kaleido's own fee, on top of ATLAS's, and the most a user agrees it can become. */
export const KALEIDO_FEE = Number(KALEIDO_PERP_FEE_BPS) / 10_000;
export const KALEIDO_FEE_CAP = Number(KALEIDO_PERP_FEE_CAP_BPS) / 10_000;
/** The most it costs to close, as a share of the position. */
export const closingFee = (a: Account): number => TAKER_FEE + (agreed(a, KALEIDO_PERP_FEE_BPS) ? KALEIDO_FEE : 0);
/** How far past the best price an order may fill. */
export const MAX_SLIPPAGE = 0.01;
/**
 * Kept free next to the margin, as a share of the position. ATLAS sets aside the
 * fee to open, the fee to close and room for the largest builder fee (0.19%); the
 * rest covers the price moving while the user signs.
 */
const RESERVE = 0.0025;
/** Half of ATLAS's own maximum, and never above 10x. */
export const maxLeverage = (m: Pick<SymbolInfo, "imrBps">): number =>
  Math.max(1, Math.min(10, Math.floor(10_000 / (m.imrBps ?? 10_000) / 2)));

export interface Level {
  price: number;
  size: number;
}
export interface Quote {
  /** Best price first. */
  bids: Level[];
  asks: Level[];
  mark: number;
}
export interface OpenRequest {
  market: SymbolInfo;
  side: "long" | "short";
  /** USDT put behind the position. */
  margin: string;
  leverage: number;
  /** The price to wait for. Left out, the order fills now at the market. */
  limitPrice?: string;
  quote: Quote;
  free: number;
}
export interface OpenPlan {
  type: "market" | "limit";
  /** Whether a limit order would start filling as soon as it is placed. */
  now: boolean;
  marketId: number;
  side: "long" | "short";
  margin: string;
  leverage: number;
  size: string;
  /** The average price it would fill at now, or the price it waits for; and the worst it accepts. */
  entry: number;
  limit: string;
  notional: number;
  /** Opening fee, at most: ATLAS's and Kaleido's together. */
  fee: number;
  liquidation: number;
  need: number;
  /** USDT that must come from the wallet first. Zero when the account covers it. */
  shortfall: number;
}

const places = (step: string) => (step.includes(".") ? step.split(".")[1].replace(/0+$/, "").length : 0);
function toStep(v: number, step: string, up: boolean): string {
  const n = v / Number(step);
  return ((up ? Math.ceil(n - 1e-9) : Math.floor(n + 1e-9)) * Number(step)).toFixed(places(step));
}

/** The average price of filling `size` at `limit` or better, or null if the offers run out. */
export function fillPrice(levels: Level[], size: number, limit: number, long: boolean): number | null {
  let left = size;
  let paid = 0;
  for (const l of levels) {
    if (long ? l.price > limit : l.price < limit) break;
    const take = Math.min(left, l.size);
    paid += take * l.price;
    left -= take;
    if (left <= size * 1e-9) return paid / (size - left);
  }
  return null;
}

type Priced = { price: number; limit: string; now: boolean };
/** The price to wait for, checked against what ATLAS accepts at the moment it is placed. */
function limitAt(text: string, m: SymbolInfo, q: Quote, long: boolean): Priced | { problem: string } {
  if (!/^\d+(\.\d{1,10})?$/.test(text) || !(Number(text) > 0)) return { problem: "Enter a price." };
  if (toMantissa(text, 10) % toMantissa(m.tickSize, 10) !== BigInt(0))
    return { problem: `${m.baseAsset} prices move in steps of ${m.tickSize}. Adjust yours to fit.` };
  if (!(q.mark > 0)) return { problem: `${m.baseAsset} has no price right now. Try again soon.` };
  const price = Number(text);
  const best = (long ? q.asks : q.bids)[0]?.price ?? 0;
  const now = best > 0 && (long ? price >= best : price <= best);
  const ahead = long ? 1 : -1;
  const collar = q.mark * (1 + ahead * (m.aggressiveCollarBps / 10_000) * 0.95);
  if ((now && ahead * (price / best - 1) > MAX_SLIPPAGE) || ahead * (price - collar) > 0)
    return {
      problem: long
        ? "That is well above the market. Enter a lower price, or use Market to buy now."
        : "That is well below the market. Enter a higher price, or use Market to sell now.",
    };
  const far = m.passiveCollarBps / 10_000;
  if (ahead * (q.mark * (1 - ahead * far * 0.99) - price) > 0)
    return { problem: `Choose a price within ${Math.floor(far * 100)}% of the market.` };
  return { price, limit: text, now };
}

/** The best price now, and the worst an order that fills at once may take. */
function marketAt(m: SymbolInfo, q: Quote, long: boolean): Priced | { problem: string } {
  const price = (long ? q.asks : q.bids)[0]?.price ?? 0;
  if (!(price > 0) || !(q.mark > 0)) return { problem: `Nobody is offering ${m.baseAsset} right now.` };
  /* ATLAS refuses a price too far from its own fair price. Stay just inside. */
  const collar = (m.aggressiveCollarBps / 10_000) * 0.95;
  const bound = long
    ? Math.min(price * (1 + MAX_SLIPPAGE), q.mark * (1 + collar))
    : Math.max(price * (1 - MAX_SLIPPAGE), q.mark * (1 - collar));
  if (long ? bound < price : bound > price)
    return { problem: `The best ${m.baseAsset} price is too far from its fair price. Try again soon.` };
  return { price, limit: toStep(bound, m.tickSize, !long), now: true };
}

/** The order, or the sentence that says why there can't be one. */
export function planOpen(r: OpenRequest): OpenPlan | { problem: string } {
  const { market: m, quote: q } = r;
  if (m.marketId === undefined) return { problem: "This market isn't available." };
  if (m.status !== "ACTIVE" || m.mode !== "NORMAL")
    return { problem: `${m.baseAsset} isn't taking new positions right now.` };
  if (!/^\d+(\.\d{1,2})?$/.test(r.margin) || !(Number(r.margin) > 0))
    return { problem: "Enter an amount." };
  if (!Number.isInteger(r.leverage) || r.leverage < 1 || r.leverage > maxLeverage(m))
    return { problem: "Choose a lower leverage." };
  const long = r.side === "long";
  const resting = r.limitPrice !== undefined;
  const at = resting ? limitAt(r.limitPrice!, m, q, long) : marketAt(m, q, long);
  if ("problem" in at) return at;
  const { price, limit, now } = at;

  const margin = Number(r.margin);
  const size = toStep((margin * r.leverage) / price, m.lotSize, false);
  /* Judged at the lower of the two prices, because ATLAS checks against its mark. */
  const least = Number(m.minOrderNotional);
  if (Number(size) < Number(m.minOrderSize) || Number(size) * Math.min(price, q.mark) < least * 1.01)
    return { problem: `The smallest position is ${least} USDT. Add more or raise the leverage.` };
  const entry = resting ? price : fillPrice(long ? q.asks : q.bids, Number(size), Number(limit), long);
  if (entry === null)
    return {
      problem: `There aren't enough ${m.baseAsset} offers within 1% of the price for a position this large. Try less.`,
    };
  const notional = Number(size) * entry;
  /* While it waits, ATLAS charges margin and fees on the size at its own mark. */
  const charged = resting ? Math.max(notional, Number(size) * q.mark) : notional;
  if (Number(size) > Number(m.maxOrderSize) || charged > Number(m.maxOrderNotional))
    return { problem: "That is above the largest order this market takes." };

  const tier = m.marginTiers?.find((t) => charged <= t.notional_cap_usd);
  const maintenance = (tier?.mmr_bps ?? m.mmrBps ?? 0) / 10_000;
  if (((tier?.imr_bps ?? m.imrBps ?? 0) / 10_000) * charged * r.leverage > notional)
    return {
      problem: resting
        ? "That price needs lower leverage."
        : "A position this large needs lower leverage.",
    };
  const sign = long ? 1 : -1;
  const liquidation = Math.max(
    0,
    (sign * notional - margin) /
      (sign * Number(size) * (1 - sign * (maintenance + TAKER_FEE))),
  );
  /* From the amounts typed, not the price, so it holds still while money is moving. */
  const need = ceilCents(margin * (1 + r.leverage * RESERVE * (charged / notional)));
  return {
    type: resting ? "limit" : "market",
    now,
    marketId: m.marketId,
    side: r.side,
    margin: r.margin,
    leverage: r.leverage,
    size,
    entry,
    limit,
    notional,
    fee: notional * (TAKER_FEE + KALEIDO_FEE),
    liquidation,
    need,
    shortfall: need > r.free ? ceilCents(need - r.free) : 0,
  };
}

/** Credits the order to Kaleido, with its fee. */
export const viaKaleido = (builderFeeBps: string): BuilderFee => ({
  appBuilderId: KALEIDO_BUILDER_ID,
  builderFeeBps,
});

/**
 * A market-style order fills whole or not at all, so a miss leaves no part-filled
 * position and no margin stranded in an empty pool. A limit order waits until it
 * fills or is cancelled.
 */
export const openOrder = (account: string, p: OpenPlan): PlaceOrder => ({
  account,
  market: marketFromId(p.marketId),
  clientOrderId: newClientOrderId(),
  side: p.side === "long" ? "buy" : "sell",
  quantity: p.size,
  order: { type: "limit", price: p.limit, postOnly: false },
  timeInForce: p.type === "limit" ? "gtc" : "fok",
  margin: { mode: "isolated", openingMargin: p.margin },
  reduceOnly: false,
  builderFee: viaKaleido(KALEIDO_PERP_FEE_BPS),
});

export const cancelWaiting = (account: string, o: WaitingOrder) =>
  cancelOrder({
    account,
    market: marketFromId(o.marketId),
    clientOrderId: newClientOrderId(),
    target: { orderId: o.seq },
  });

/**
 * Getting out matters more than the last bit of price, so a close is a market
 * order. ATLAS still bounds it by its own fair price. A wallet that never agreed
 * to a fee this high closes without it, since ATLAS would refuse the order.
 */
export const closeOrder = (account: string, p: OpenPosition, a: Account): PlaceOrder => ({
  account,
  market: marketFromId(p.marketId),
  clientOrderId: newClientOrderId(),
  side: p.side === "long" ? "sell" : "buy",
  quantity: p.size,
  order: { type: "market" },
  timeInForce: "ioc",
  margin: { mode: p.mode },
  reduceOnly: true,
  builderFee: viaKaleido(agreed(a, KALEIDO_PERP_FEE_BPS) ? KALEIDO_PERP_FEE_BPS : "0"),
});

/* ------------------------------------------------------------- the refusals -- */

const REASONS: Record<number, string> = {
  22: "The signature took too long and expired. Try again.",
  23: "Your device's clock is wrong. Correct it and try again.",
  30: "Trading isn't enabled for this wallet yet.",
  44: "This order has already filled or been cancelled.",
  50: "You have an order or position here in another margin mode. Close it first.",
  54: "This position is being liquidated.",
  55: "The price moved too far while you were signing. Try again.",
  61: "There isn't enough free USDT for this position.",
  62: "There isn't enough free USDT for this.",
  65: "You have too many orders waiting. Cancel one first.",
  132: "There isn't enough free USDT for this.",
  157: "ATLAS has limited this wallet to closing positions and withdrawing.",
  219: "ATLAS has limited this wallet to closing positions and withdrawing.",
  288: "This position is already closed.",
  290: "ATLAS hasn't caught up with your last action yet. Wait a few seconds and try again.",
  180: "Some of that USDT is still in use. Check your orders and positions.",
  302: "This market still holds margin from an earlier position or order. Move it back first.",
  303: "That leverage is too high for this market.",
  318: "That is above the largest position this market allows.",
  98: "This account already has the most keys ATLAS allows. Remove one on ATLAS first.",
  [-10022]: "This market isn't taking new orders right now.",
  [-11111]: "ATLAS hasn't finished turning on automatic closing. Try again in a moment.",
  [-20001]: "Too many requests. Wait a moment and try again.",
  [-20015]: "ATLAS is busy. Try again in a moment.",
};
/** A sentence for a refusal. Every one of these means nothing changed. */
export const refusal = (e: Pick<AtlasError, "code">): string =>
  (e.code !== null && REASONS[e.code]) ||
  `ATLAS refused this${e.code === null ? "" : ` (code ${e.code})`}. Nothing changed.`;
