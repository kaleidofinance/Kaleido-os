import type { Candle, OrderBookUpdate, Trade } from "./streams.generated";

/**
 * The perps Kaleido shows. Stock, index and commodity perps are left out on
 * purpose: they can bring extra legal rules, so each is added by decision, not by
 * ATLAS listing it. IDs are ATLAS's market ids, never its display labels.
 */
export interface PerpMarket {
  id: number;
  base: string;
  /** Decimal places its prices are quoted in. */
  decimals: number;
}
export const PERP_MARKETS: PerpMarket[] = [
  { id: 4294967297, base: "BTC", decimals: 0 },
  { id: 4294967298, base: "ETH", decimals: 1 },
  { id: 4294967299, base: "SOL", decimals: 3 },
  { id: 4294967306, base: "ZRO", decimals: 4 },
];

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
