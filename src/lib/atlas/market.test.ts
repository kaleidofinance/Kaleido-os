/** Run: npm run test:atlasmarket */
import {
  applyBook,
  applyCandles,
  applyTrades,
  compactUsd,
  funding,
  groupMarkets,
  percent,
  price,
  toMarkets,
  viewBook,
  type Book,
} from "./marketData";
import type { SymbolInfo } from "./api.generated";
import { createMarketFeed, type FeedStatus } from "./marketFeed";
import type { Candle, OrderBookUpdate, Trade } from "./streams.generated";

let pass = 0;
let fail = 0;
const eq = (name: string, got: unknown, want: unknown) => {
  const [g, w] = [got, want].map((v) => JSON.stringify(v));
  if (g === w) pass++;
  else fail++;
  console.log(
    `  ${g === w ? "ok  " : "FAIL"} ${name}${g === w ? "" : `\n    got  ${g}\n    want ${w}`}`,
  );
};

const frame = (updateId: string, bids: string[][], asks: string[][], prevUpdateId?: string) =>
  ({
    marketId: 1,
    symbol: "x",
    updateId,
    prevUpdateId,
    bids,
    asks,
    timestamp: 0,
  }) as OrderBookUpdate;

function book() {
  console.log("\nOrder book (the docs' own example)");
  const snap = frame(
    "1361883",
    [
      ["70100", "0.8"],
      ["70050", "1.5"],
    ],
    [
      ["70200", "0.3"],
      ["70280", "0.1"],
    ],
  );
  let b = applyBook(null, snap, true) as Book;
  b = applyBook(
    b,
    frame(
      "1362215",
      [],
      [
        ["70200", "0"],
        ["70400", "1.2"],
      ],
      "1361390",
    ),
    false,
  ) as Book;
  b = applyBook(b, frame("1362590", [["70150", "0.2"]], [], "1362215"), false) as Book;
  const v = viewBook(b, 10);
  eq(
    "asks, best first",
    v.asks.map((r) => [r.price, r.size]),
    [
      [70280, 0.1],
      [70400, 1.2],
    ],
  );
  eq(
    "bids, best first",
    v.bids.map((r) => [r.price, r.size]),
    [
      [70150, 0.2],
      [70100, 0.8],
      [70050, 1.5],
    ],
  );
  eq(
    "running totals",
    v.bids.map((r) => r.total),
    [0.2, 1, 2.5],
  );
  eq("spread", v.spread, 130);
  eq("depth is trimmed after sorting", viewBook(b, 1).bids[0].price, 70150);
  eq(
    "an old frame changes nothing",
    applyBook(b, frame("1362000", [["1", "1"]], [], "1"), false)?.bids.size,
    3,
  );
  eq(
    "a missing frame means start again",
    applyBook(b, frame("1363012", [], [], "1362874"), false),
    null,
  );
  eq("an update before any snapshot means start again", applyBook(null, snap, false), null);
  eq(
    "an empty side has no spread",
    viewBook(applyBook(null, frame("1", [["1", "1"]], []), true), 5).spread,
    null,
  );
  const nine = applyBook(
    null,
    frame(
      "1",
      [
        ["9", "1"],
        ["10", "1"],
      ],
      [],
    ),
    true,
  );
  eq("prices sort as numbers, not text", viewBook(nine, 1).bids[0].price, 10);
}

function series() {
  console.log("\nCandles and trades");
  const c = (t: number, close: string) => ({ t, c: close }) as Candle;
  const have = applyCandles([], [c(2, "b"), c(1, "a")], true);
  eq(
    "sorted by time",
    have.map((x) => x.t),
    [1, 2],
  );
  eq(
    "a later frame replaces its candle",
    applyCandles(have, [c(2, "B")], false).map((x) => x.c),
    ["a", "B"],
  );
  eq("a new candle is added", applyCandles(have, [c(3, "c")], false).length, 3);
  eq("a snapshot replaces everything", applyCandles(have, [c(9, "z")], true).length, 1);
  const tr = (tradeId: string) => ({ tradeId }) as Trade;
  eq(
    "new trades go first",
    applyTrades([tr("a")], [tr("b")], false).map((x) => x.tradeId),
    ["b", "a"],
  );
}

function markets() {
  console.log("\nThe market list");
  const sym = (marketId: number, baseAsset: string, tickSize: string, kind = "perp") =>
    ({ marketId, baseAsset, tickSize, kind }) as SymbolInfo;
  const list = toMarkets([
    sym(1, "BTC", "1"),
    sym(2, "NVDA", "0.01"),
    sym(3, "NEWCO", "0.0000001"),
    sym(4, "ZRO", "0.0001", "spot"),
    sym(5, "SOL", "0.001"),
  ]);
  eq("perps only", list.map((m) => m.base), ["BTC", "NVDA", "NEWCO", "SOL"]);
  eq("decimals come from the tick", list.map((m) => m.decimals), [0, 2, 7, 3]);
  eq("one we have no name for still shows", [list[2].name, list[2].group], ["NEWCO", "Other"]);
  const volume = (id: number) => (id === 5 ? 9 : 0);
  const shape = (q: string) => groupMarkets(list, q, volume).map((g) => [g.group, ...g.markets.map((m) => m.base)]);
  eq("grouped, busiest first", shape(""), [["Crypto", "SOL", "BTC"], ["Stocks", "NVDA"], ["Other", "NEWCO"]]);
  eq("found by name", shape(" nvid"), [["Stocks", "NVDA"]]);
  eq("found by ticker", shape("sol"), [["Crypto", "SOL"]]);
  eq("nothing found", shape("xyz"), []);
}

function words() {
  console.log("\nFigures");
  eq(
    "absent is a dash, never zero",
    [price(undefined, 2), percent(undefined), funding(undefined), compactUsd(undefined)],
    ["–", "–", "–", "–"],
  );
  eq("price", price("48290.0000000000", 0), "48,290");
  eq("0.0001 is 0.01% an hour", funding("0.0001"), "+0.0100%");
  eq("a negative change", percent("-0.44508"), "-0.45%");
  eq("rounds to zero without a sign", percent("-0.001"), "0.00%");
  eq("volume", compactUsd("239050.75831"), "$239.05K");
}

/* A stand-in for the browser's WebSocket that the test drives by hand. */
class FakeSocket {
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: { id: number; method: string; params: Record<string, unknown> }[] = [];
  onopen: ((e: never) => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: never) => void) | null = null;
  onerror: ((e: never) => void) | null = null;
  closed = false;
  constructor() {
    FakeSocket.all.push(this);
  }
  send(d: string) {
    this.sent.push(JSON.parse(d));
  }
  close() {
    this.closed = true;
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.(undefined as never);
  }
  say(m: unknown) {
    this.onmessage?.({ data: JSON.stringify(m) });
  }
  accept(subscriptionId: string) {
    this.say({ id: this.last("atlas.subscribe").id, result: { subscriptionId } });
  }
  push(
    subscriptionId: string,
    seq: number,
    snapshot: boolean,
    data: unknown,
    method = "stream.ticker",
  ) {
    this.say({ method, params: { subscriptionId, seq: String(seq), snapshot, data } });
  }
  last(method: string) {
    return this.sent.filter((s) => s.method === method).at(-1)!;
  }
  count(method: string) {
    return this.sent.filter((s) => s.method === method).length;
  }
}

/* Timers run only when the test says so. */
function fakeTimers() {
  const real = [globalThis.setTimeout, globalThis.clearTimeout] as const;
  let now = 0;
  let id = 0;
  const queue = new Map<number, { at: number; fn: () => void }>();
  globalThis.setTimeout = ((fn: () => void, ms = 0) => {
    queue.set(++id, { at: now + ms, fn });
    return id;
  }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((t: number) => void queue.delete(t)) as unknown as typeof clearTimeout;
  return {
    advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const next = [...queue].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        now = next[1].at;
        queue.delete(next[0]);
        next[1].fn();
      }
      now = end;
    },
    restore() {
      [globalThis.setTimeout, globalThis.clearTimeout] = real;
    },
  };
}

function feedTests() {
  console.log("\nConnection");
  const clock = fakeTimers();
  try {
    const feed = createMarketFeed({ open: () => new FakeSocket() });
    let status: FeedStatus = "idle";
    feed.onStatus((x) => (status = x));
    const got: unknown[] = [];
    let answer: void | "resync" = undefined;
    const stop = feed.subscribe({ stream: "ticker", marketId: 7 }, (d, snap) => {
      got.push([d, snap]);
      return answer;
    });
    const a = FakeSocket.all[0];
    eq("nothing is sent before the connection opens", a.sent.length, 0);
    eq("status while dialling", status, "connecting");
    a.open();
    eq("asks for the stream", a.last("atlas.subscribe").params, { stream: "ticker", marketId: 7 });
    a.accept("s1");
    a.push("s1", 1, true, "A");
    a.push("s1", 2, false, "B");
    eq("frames arrive in order", got, [
      ["A", true],
      ["B", false],
    ]);
    eq("status once data flows", status, "live");

    a.push("s1", 4, false, "SKIPPED");
    eq("a gap is never shown", got.length, 2);
    eq("a gap drops the old stream", a.last("atlas.unsubscribe").params, { subscriptionId: "s1" });
    eq("and asks for a new one", a.count("atlas.subscribe"), 2);
    a.push("s1", 5, false, "LATE");
    eq("leftovers from the old stream are ignored", got.length, 2);
    a.accept("s2");
    a.push("s2", 1, true, "C");
    eq("then carries on from a new snapshot", got.at(-1), ["C", true]);

    answer = "resync";
    a.push("s2", 2, false, "D");
    answer = undefined;
    eq("the reader can ask to start again", a.count("atlas.subscribe"), 3);
    a.accept("s3");

    a.push("s3", 1, false, undefined, "stream.closed");
    eq("a stream the server closes is reopened", a.count("atlas.subscribe"), 4);
    a.say({ id: a.last("atlas.subscribe").id, error: { data: { retryAfterMs: 9000 } } });
    clock.advance(8000);
    eq("a rate limit is waited out", a.count("atlas.subscribe"), 4);
    clock.advance(1500);
    eq("then tried again", a.count("atlas.subscribe"), 5);
    a.accept("s4");
    a.push("s4", 1, true, "E");

    a.onclose?.(undefined as never);
    eq("a lost connection shows", status, "connecting");
    clock.advance(1000);
    const b = FakeSocket.all[1];
    b.open();
    eq("reconnects and asks again", b.count("atlas.subscribe"), 1);
    b.accept("t1");
    b.push("t1", 1, true, "F");
    eq("and is live again", [status, got.at(-1)], ["live", ["F", true]]);

    clock.advance(46_000);
    eq("a silent connection is replaced", [b.closed, FakeSocket.all.length], [true, 3]);
    const c = FakeSocket.all[2];
    c.open();

    const stop2 = feed.subscribe({ stream: "trades", marketId: 7 }, () => {});
    stop2();
    c.accept("u2");
    eq("leaving before the answer still unsubscribes", c.last("atlas.unsubscribe").params, {
      subscriptionId: "u2",
    });
    stop();
    stop();
    clock.advance(1000);
    eq("the connection outlives a quick switch", c.closed, false);
    clock.advance(3000);
    eq("and closes when nobody is watching", [c.closed, status], [true, "idle"]);
    clock.advance(120_000);
    eq("and stays closed", FakeSocket.all.length, 3);
  } finally {
    clock.restore();
  }
}

book();
series();
markets();
words();
feedTests();
console.log(`\n${pass} passed, ${fail} failed\n`);
if (fail > 0) process.exit(1);
