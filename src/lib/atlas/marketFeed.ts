import { ATLAS_MAINNET, type AtlasNetwork } from "./config";
import type { Candle, Interval, OrderBookUpdate, Ticker, Trade } from "./streams.generated";

/**
 * Live market data over one shared WebSocket.
 *
 * ATLAS replays nothing. If a message is missed the only correct move is to drop
 * what we hold and subscribe again for a fresh snapshot, so that is what happens
 * on a skipped sequence number, a stream the server closes, or a lost connection.
 * Callers only ever see a snapshot followed by updates in order.
 */
export type MarketStream =
  | { stream: "ticker" | "order_book" | "trades"; marketId: number }
  | { stream: "candles" | "mark_candles"; marketId: number; interval: Interval };

export interface StreamData {
  ticker: Ticker;
  order_book: OrderBookUpdate;
  trades: Trade[];
  candles: Candle[];
  mark_candles: Candle[];
}

/** Return "resync" to throw the stream away and start from a new snapshot. */
export type OnFrame<S extends MarketStream> = (
  data: StreamData[S["stream"]],
  snapshot: boolean,
) => void | "resync";

export type FeedStatus = "idle" | "connecting" | "live";

interface Sub {
  params: MarketStream;
  onFrame: (data: never, snapshot: boolean) => void | "resync";
  subscriptionId: string | null;
  lastSeq: number;
  retry?: ReturnType<typeof setTimeout>;
}

type Socket = Pick<WebSocket, "send" | "close" | "readyState"> & {
  onopen: ((e: never) => void) | null;
  onmessage: ((e: { data: string }) => void) | null;
  onclose: ((e: never) => void) | null;
  onerror: ((e: never) => void) | null;
};

const OPEN = 1;
/** Tickers restate far more often than this, so silence means a dead connection. */
const SILENCE_MS = 45_000;
const RETRY_SUBSCRIBE_MS = 5_000;
/** Outlives a page switching markets, so that does not cost a reconnect. */
const LINGER_MS = 3_000;

export function createMarketFeed(
  options: { network?: AtlasNetwork; open?: (url: string) => Socket } = {},
) {
  const url = `${(options.network ?? ATLAS_MAINNET).ws}/market/ws`;
  const open = options.open ?? ((u: string) => new WebSocket(u) as unknown as Socket);

  const subs = new Set<Sub>();
  const pending = new Map<number, Sub>();
  const active = new Map<string, Sub>();
  const listeners = new Set<(s: FeedStatus) => void>();
  let socket: Socket | null = null;
  let status: FeedStatus = "idle";
  let nextId = 1;
  let failures = 0;
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  let linger: ReturnType<typeof setTimeout> | undefined;
  let silence: ReturnType<typeof setTimeout> | undefined;

  const setStatus = (s: FeedStatus) => {
    if (s === status) return;
    status = s;
    listeners.forEach((l) => l(s));
  };

  const send = (method: string, params: unknown): number => {
    const id = nextId++;
    socket?.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    return id;
  };

  function start(sub: Sub) {
    sub.lastSeq = 0;
    sub.subscriptionId = null;
    if (socket?.readyState === OPEN) pending.set(send("atlas.subscribe", sub.params), sub);
  }

  function restart(sub: Sub) {
    if (sub.subscriptionId) {
      active.delete(sub.subscriptionId);
      send("atlas.unsubscribe", { subscriptionId: sub.subscriptionId });
    }
    start(sub);
  }

  function heard() {
    clearTimeout(silence);
    silence = setTimeout(drop, SILENCE_MS);
  }

  /** Forgets the connection and, if anyone still needs it, dials again. */
  function drop() {
    const old = socket;
    socket = null;
    clearTimeout(silence);
    pending.clear();
    active.clear();
    for (const sub of subs) {
      clearTimeout(sub.retry);
      sub.subscriptionId = null;
    }
    if (old) {
      old.onopen = old.onmessage = old.onclose = old.onerror = null;
      try {
        old.close();
      } catch {
        /* already gone */
      }
    }
    clearTimeout(reconnect);
    if (subs.size === 0) return setStatus("idle");
    setStatus("connecting");
    const wait = Math.min(30_000, 1_000 * 2 ** failures++);
    reconnect = setTimeout(connect, wait / 2 + (Math.random() * wait) / 2);
  }

  function connect() {
    if (socket || subs.size === 0) return;
    clearTimeout(reconnect);
    setStatus("connecting");
    let ws: Socket;
    try {
      ws = open(url);
    } catch {
      return drop();
    }
    socket = ws;
    heard();
    ws.onopen = () => subs.forEach(start);
    ws.onclose = drop;
    ws.onerror = drop;
    ws.onmessage = (e) => {
      heard();
      let msg: {
        id?: number;
        method?: string;
        result?: { subscriptionId?: string };
        error?: { data?: { retryAfterMs?: number } };
        params?: { subscriptionId: string; seq: string; snapshot: boolean; data: never };
      };
      try {
        msg = JSON.parse(e.data);
      } catch {
        return;
      }
      if (msg.id !== undefined) return answered(msg.id, msg.result?.subscriptionId, msg.error);
      const p = msg.params;
      const sub = p && active.get(p.subscriptionId);
      if (!sub) return;
      if (msg.method === "stream.closed") {
        active.delete(p.subscriptionId);
        return start(sub);
      }
      const seq = Number(p.seq);
      if (seq !== sub.lastSeq + 1) return restart(sub);
      sub.lastSeq = seq;
      failures = 0;
      setStatus("live");
      if (sub.onFrame(p.data, p.snapshot) === "resync") restart(sub);
    };
  }

  function answered(
    id: number,
    subscriptionId: string | undefined,
    error: { data?: { retryAfterMs?: number } } | undefined,
  ) {
    const sub = pending.get(id);
    if (!sub) return;
    pending.delete(id);
    if (subscriptionId) {
      if (!subs.has(sub)) return void send("atlas.unsubscribe", { subscriptionId });
      sub.subscriptionId = subscriptionId;
      active.set(subscriptionId, sub);
    } else if (subs.has(sub)) {
      const wait = Math.max(RETRY_SUBSCRIBE_MS, error?.data?.retryAfterMs ?? 0);
      sub.retry = setTimeout(() => subs.has(sub) && start(sub), wait);
    }
  }

  function subscribe<S extends MarketStream>(params: S, onFrame: OnFrame<S>): () => void {
    const sub: Sub = {
      params,
      onFrame: onFrame as Sub["onFrame"],
      subscriptionId: null,
      lastSeq: 0,
    };
    subs.add(sub);
    clearTimeout(linger);
    if (socket) start(sub);
    else if (status === "idle") connect();
    return () => {
      if (!subs.delete(sub)) return;
      clearTimeout(sub.retry);
      if (sub.subscriptionId) {
        active.delete(sub.subscriptionId);
        if (socket?.readyState === OPEN)
          send("atlas.unsubscribe", { subscriptionId: sub.subscriptionId });
      }
      if (subs.size === 0) linger = setTimeout(() => subs.size === 0 && drop(), LINGER_MS);
    };
  }

  function onStatus(listener: (s: FeedStatus) => void): () => void {
    listeners.add(listener);
    listener(status);
    return () => void listeners.delete(listener);
  }

  return { subscribe, onStatus };
}

export type MarketFeed = ReturnType<typeof createMarketFeed>;

let shared: MarketFeed | null = null;
/** The one connection this browser tab uses. */
export const marketFeed = (): MarketFeed => (shared ??= createMarketFeed());
