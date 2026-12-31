import type { SymbolInfo } from "./api.generated";
import type { Candle, OrderBookUpdate, Trade } from "./streams.generated";

export const GROUPS = ["Crypto", "Stocks", "Funds", "Indexes", "Commodities", "Other"] as const;
export type Group = (typeof GROUPS)[number];

export interface PerpMarket {
  id: number;
  base: string;
  name: string;
  group: Group;
  /** Decimal places its prices are quoted in. */
  decimals: number;
}

/**
 * ATLAS sends a ticker and nothing to call it by. The names are from its contract
 * table. A market missing here still shows, under Other, by its ticker.
 */
const NAMES: Record<string, [string, Group]> = {
  BTC: ["Bitcoin", "Crypto"],
  ETH: ["Ethereum", "Crypto"],
  SOL: ["Solana", "Crypto"],
  XRP: ["XRP", "Crypto"],
  HYPE: ["Hyperliquid", "Crypto"],
  ZEC: ["Zcash", "Crypto"],
  PUMP: ["Pump.fun", "Crypto"],
  LIT: ["Lighter", "Crypto"],
  ZRO: ["LayerZero", "Crypto"],
  NVDA: ["NVIDIA", "Stocks"],
  MU: ["Micron", "Stocks"],
  SNDK: ["Sandisk", "Stocks"],
  SPCX: ["SpaceX", "Stocks"],
  INTC: ["Intel", "Stocks"],
  MRVL: ["Marvell", "Stocks"],
  SKHY: ["SK hynix", "Stocks"],
  ANT: ["Anthropic", "Stocks"],
  SMSN: ["Samsung", "Stocks"],
  OPENAI: ["OpenAI", "Stocks"],
  DRAM: ["Roundhill Memory ETF", "Funds"],
  EWY: ["South Korea ETF", "Funds"],
  US500: ["US 500", "Indexes"],
  US100: ["US Tech 100", "Indexes"],
  XAU: ["Gold", "Commodities"],
  XAG: ["Silver", "Commodities"],
  WTI: ["WTI crude oil", "Commodities"],
  BRENT: ["Brent crude oil", "Commodities"],
};

/** Other things people call them. */
const ALSO: Record<string, string> = {
  oil: "WTI", crude: "WTI", "crude oil": "WTI", wti: "WTI", brent: "BRENT", "s&p": "US500", "s&p 500": "US500",
  sp500: "US500", spx: "US500", nasdaq: "US100", "nasdaq 100": "US100", "us 100": "US100", hynix: "SKHY",
  layerzero: "ZRO", lighter: "LIT", pump: "PUMP", pumpfun: "PUMP",
};
/** The ticker for a market named in a sentence, or null when it isn't one we know. */
export function wellKnownMarket(said: string): string | null {
  const q = said.trim().toLowerCase();
  if (Object.hasOwn(ALSO, q)) return ALSO[q];
  return Object.keys(NAMES).find((k) => k.toLowerCase() === q || NAMES[k][0].toLowerCase() === q) ?? null;
}

const decimalsOf = (step: string) => step.split(".")[1]?.replace(/0+$/, "").length ?? 0;

/** Every perp ATLAS lists, so one it adds appears here without a release. */
export const toMarkets = (symbols: SymbolInfo[]): PerpMarket[] =>
  symbols.flatMap((m) => {
    if (m.marketId === undefined || m.kind !== "perp") return [];
    const [name, group] = Object.hasOwn(NAMES, m.baseAsset)
      ? NAMES[m.baseAsset]
      : ([m.baseAsset, "Other"] as const);
    return [{ id: m.marketId, base: m.baseAsset, name, group, decimals: decimalsOf(m.tickSize) }];
  });

/** The markets that match, in groups, the busiest first. Empty groups are left out. */
export function groupMarkets(
  markets: PerpMarket[],
  search: string,
  volume: (id: number) => number,
): { group: Group; markets: PerpMarket[] }[] {
  const q = search.trim().toLowerCase();
  const hits = markets.filter((m) =>
    [m.base, m.name, m.group].some((v) => v.toLowerCase().includes(q)),
  );
  return GROUPS.map((group) => ({
    group,
    markets: hits
      .filter((m) => m.group === group)
      .sort((a, b) => volume(b.id) - volume(a.id) || a.base.localeCompare(b.base)),
  })).filter((g) => g.markets.length > 0);
}

/** What someone used to owning shares should know before trading one of these. */
export const marketNote = (m: PerpMarket): string | null =>
  m.group === "Stocks" || m.group === "Funds"
    ? "Follows the price only. You won't own shares or receive dividends."
    : m.group === "Indexes"
      ? "Priced on the scale of its fund, not the index level. No dividends."
      : null;

/* ---------------------------------------------------------------- the book -- */

export interface Book {
  updateId: bigint;
  bids: Map<string, string>;
  asks: Map<string, string>;
}

/** The book after a frame. Null means an update went missing: subscribe again. */
export function applyBook(
  book: Book | null,
  frame: OrderBookUpdate,
  snapshot: boolean,
): Book | null {
  const id = BigInt(frame.updateId);
  if (snapshot)
    return {
      updateId: id,
      bids: new Map(frame.bids as [string, string][]),
      asks: new Map(frame.asks as [string, string][]),
    };
  if (!book) return null;
  if (id <= book.updateId) return book;
  if (frame.prevUpdateId !== undefined && BigInt(frame.prevUpdateId) > book.updateId) return null;
  for (const [side, levels] of [
    [book.bids, frame.bids],
    [book.asks, frame.asks],
  ] as const)
    for (const [price, size] of levels)
      if (Number(size) === 0) side.delete(price);
      else side.set(price, size);
  book.updateId = id;
  return book;
}

export interface BookRow {
  price: number;
  size: number;
  /** Size from the best price down to this row. */
  total: number;
}
export interface BookView {
  bids: BookRow[];
  asks: BookRow[];
  spread: number | null;
}

/** The best `depth` levels a side, best first. */
export function viewBook(book: Book | null, depth: number): BookView {
  const side = (levels: Map<string, string> | undefined, direction: 1 | -1): BookRow[] => {
    let total = 0;
    return [...(levels ?? [])]
      .map(([p, s]) => ({ price: Number(p), size: Number(s) }))
      .sort((a, b) => direction * (a.price - b.price))
      .slice(0, depth)
      .map((r) => ({ ...r, total: (total += r.size) }));
  };
  const bids = side(book?.bids, -1);
  const asks = side(book?.asks, 1);
  return { bids, asks, spread: bids[0] && asks[0] ? asks[0].price - bids[0].price : null };
}

/* ------------------------------------------------------- candles and trades -- */

export const MAX_CANDLES = 600;
export const MAX_TRADES = 30;

/** Candles are keyed by start time, and a later frame for one replaces it. */
export function applyCandles(have: Candle[], frame: Candle[], snapshot: boolean): Candle[] {
  const byStart = new Map((snapshot ? [] : have).map((c) => [c.t, c]));
  for (const c of frame) byStart.set(c.t, c);
  return [...byStart.values()].sort((a, b) => a.t - b.t).slice(-MAX_CANDLES);
}

/** Newest first. */
export function applyTrades(have: Trade[], frame: Trade[], snapshot: boolean): Trade[] {
  return (snapshot ? frame : [...frame, ...have]).slice(0, MAX_TRADES);
}

/* ------------------------------------------------------------------- words -- */

const DASH = "–";
const parse = (v: string | number | undefined | null): number | null => {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** ATLAS leaves a figure out when it has none, so absent is a dash and never zero. */
export function price(v: string | number | undefined | null, decimals: number): string {
  const n = parse(v);
  return n === null
    ? DASH
    : n.toLocaleString("en-US", {
        minimumFractionDigits: decimals,
        maximumFractionDigits: decimals,
      });
}

export function compactUsd(v: string | undefined): string {
  const n = parse(v);
  return n === null
    ? DASH
    : `$${n.toLocaleString("en-US", { notation: "compact", maximumFractionDigits: 2 })}`;
}

export function percent(v: string | undefined, decimals = 2): string {
  const n = parse(v);
  if (n === null) return DASH;
  const text = Math.abs(n).toFixed(decimals);
  const sign = Number(text) === 0 ? "" : n > 0 ? "+" : "-";
  return `${sign}${text}%`;
}

/** The hourly funding rate. ATLAS sends a fraction: "0.0001" is 0.01%. */
export function funding(v: string | undefined): string {
  const n = parse(v);
  return n === null ? DASH : percent(String(n * 100), 4);
}
