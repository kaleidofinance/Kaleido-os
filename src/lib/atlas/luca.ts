import type { AgentCard, StatsCard } from "@/lib/v2/cards/types";
import type { SymbolInfo } from "./api.generated";
import { atlas, freshQuote, loadAccount } from "./account";
import { planExits, type Exits } from "./tpsl";
import { marketNote, price, toMarkets, wellKnownMarket, type PerpMarket } from "./marketData";
import { closingFee, maxLeverage, planOpen, pnlPercent, refusal, type Account, type Quote } from "./trade";

/**
 * How Luca trades perps. Luca reads the sentence and fills in the form; the user
 * checks it and signs there. Nothing here can sign or send anything, and the form
 * works everything out again from live prices.
 */

export interface PerpRequest {
  /** `protect` sets a take profit or stop loss on a position that is open. */
  action: "open" | "close" | "cancel" | "protect";
  /** As the user said it: "BTC", "gold". Left out, it means the only one they have. */
  market?: string;
  side?: "long" | "short";
  /** USDT to put in. */
  margin?: string;
  /** Or the size of the whole position, in USDT. */
  positionUsd?: string;
  leverage?: number;
  limitPrice?: string;
  takeProfit?: string;
  stopLoss?: string;
}
/** What the form is opened with. */
export interface PerpProposal {
  action: PerpRequest["action"];
  marketId: number;
  base: string;
  side?: "long" | "short";
  margin?: string;
  leverage?: number;
  limitPrice?: string;
  takeProfit?: string;
  stopLoss?: string;
}
export type PerpAnswer = { text: string; proposal?: PerpProposal; cards?: AgentCard[] };

const DEFAULT_LEVERAGE = 2;

/* ------------------------------------------------------------ the sentence -- */

const NUM = String.raw`(\d+(?:\.\d+)?|\.\d+)`;
const clean = (s: string) =>
  ` ${s.toLowerCase().replace(/(\d),(?=\d{3}(?!\d))/g, "$1").replace(/[?!,;]|\.(?=\s|$)/g, " ").replace(/\s+/g, " ")} `;

/** Words about perps, so the sentence isn't answered as if it were about swaps or loans. */
export function isPerpTalk(text: string): boolean {
  const t = clean(text);
  if (
    /\b(perps?|perpetuals?|leveraged?|atlas|funding rates?|liquidation price|shorting|longing|stop[- ]?loss(?:es)?|take[- ]?profits?)\b/.test(t) ||
    /\b(go|going|open|close|exit|be|am|my) (a |an |my |the |it )?(long|short)\b/.test(t)
  )
    return true;
  return t.split(" ").some((w, i, all) => {
    if (!wellKnownMarket(w)) return false;
    const near = [all[i - 1], all[i + 1]];
    return near.some((n) => n === "long" || n === "short") || (all[i + 1] === "position" && /\b(my|the|close)\b/.test(t));
  });
}

/**
 * A command that says everything: "long BTC with $20 at 3x", "short gold using 15
 * usdt 2x at 4200", "close my PUMP short". Every word has to be understood, or it
 * goes to the model, which can ask.
 */
export function parsePerp(text: string): PerpRequest | null {
  if (text.includes("?")) return null;
  let t = clean(text).replace(/^ (please|luca|ok|okay|can you|could you) /, " ");
  const take = (re: RegExp): RegExpMatchArray | null => {
    const m = t.match(re);
    if (m) t = t.replace(re, " ").replace(/\s+/g, " ");
    return m;
  };
  const rest = (noise: RegExp) => t.replace(noise, " ").replace(/\s+/g, " ").trim();
  const FILL = /\b(please|now|on|whole|atlas|perps?|perpetuals?|futures?|my|the|a|an)\b/g;

  if (/^ (close|exit|cancel) /.test(t)) {
    const cancel = /^ cancel /.test(t);
    const said = /\b(long|short|perps?|perpetuals?|atlas)\b/.test(t);
    const position = /\bposition\b/.test(t);
    const side = t.match(/\b(long|short)\b/)?.[1] as "long" | "short" | undefined;
    if (/\band\b|%|\bhalf\b|\d/.test(t.replace(/\bus ?\d+\b/, ""))) return null;
    const name = rest(/\b(close|exit|cancel|long|short|position|order|limit)\b/g).replace(FILL, " ").replace(/\s+/g, " ").trim();
    const market = name ? wellKnownMarket(name) : null;
    if (name && !market) return null;
    /* "cancel my ETH order" could be one of Kaleido's own limit orders. */
    if (!said && !(position && market && !cancel)) return null;
    if (cancel && !/\border\b/.test(t)) return null;
    return { action: cancel ? "cancel" : "close", ...(market ? { market } : {}), ...(side ? { side } : {}) };
  }

  const both = ["profit", "loss"].map((w) =>
    take(new RegExp(` (?:and |with |plus )?(?:set |put )?(?:a |my |the )?${w === "profit" ? "(?:take[- ]?profit|tp)" : "(?:stop[- ]?loss|sl)"} (?:at |to |of |@ ?)?\\$?${NUM}(?: usdt| usd)? `))?.[1],
  );
  const exits = { ...(both[0] ? { takeProfit: both[0] } : {}), ...(both[1] ? { stopLoss: both[1] } : {}) };
  if ((both[0] || both[1]) && !/ (long|short) .*\d/.test(t)) {
    /* What is left has to be the position it is for, and nothing else. */
    const on = t.match(/^ (?:(?:and |set |put |add )*)(?:on|for|to) (?:my |the )?(.+?) $/)?.[1] ?? "";
    const about = t.match(/\b(long|short)\b/)?.[1] as "long" | "short" | undefined;
    const market = wellKnownMarket(on.replace(/\b(long|short|position|perps?|atlas)\b/g, " ").replace(/\s+/g, " ").trim());
    return market ? { action: "protect", market, ...(about ? { side: about } : {}), ...exits } : null;
  }

  const lead = take(/^ (?:i want to |i'd like to |let's |lets )?(?:go |open |open a |open an |take a |place a |buy a |market |limit )*(long|short) /);
  if (!lead) return null;
  const side = lead[1] as "long" | "short";
  const lev = take(new RegExp(` (?:at |with |using )?${NUM} ?x(?: leverage)? `));
  const put = take(new RegExp(` (?:with|using|putting in|putting|margin(?: of)?) (?:\\$ ?${NUM}(?: usdt| usdc| usd| dollars)?|${NUM} ?(?:usdt|usdc|usd|dollars|bucks))(?: margin)? `));
  const at = take(new RegExp(` (?:at|@|when it (?:hits|reaches)|limit(?: at)?) \\$?${NUM}(?: usdt| usd)? `));
  const market = wellKnownMarket(rest(/\b(position|order)\b/g).replace(FILL, " ").replace(/\s+/g, " ").trim());
  if (!put || !market) return null;
  return {
    action: "open",
    market,
    side,
    margin: put[1] ?? put[2],
    ...(lev ? { leverage: Number(lev[1]) } : {}),
    ...(at ? { limitPrice: at[1] } : {}),
    ...exits,
  };
}

const text = (v: unknown, max = 24) =>
  typeof v === "string" || typeof v === "number" ? String(v).replace(/[$,\s]/g, "").slice(0, max) || undefined : undefined;

/** The model's version of the same thing. Anything malformed is dropped, not guessed. */
export function perpRequest(raw: Record<string, unknown>): PerpRequest | null {
  const { action, side } = raw;
  if (action !== "open" && action !== "close" && action !== "cancel" && action !== "protect") return null;
  const leverage = raw.leverage === undefined ? undefined : Number(String(raw.leverage).replace(/x$/i, ""));
  return {
    action,
    ...(typeof raw.market === "string" && raw.market.trim() ? { market: raw.market.trim().slice(0, 40) } : {}),
    ...(side === "long" || side === "short" ? { side } : {}),
    ...(text(raw.margin) ? { margin: text(raw.margin) } : {}),
    ...(text(raw.positionUsd) ? { positionUsd: text(raw.positionUsd) } : {}),
    ...(leverage !== undefined ? { leverage } : {}),
    ...(text(raw.limitPrice) ? { limitPrice: text(raw.limitPrice) } : {}),
    ...(text(raw.takeProfit) ? { takeProfit: text(raw.takeProfit) } : {}),
    ...(text(raw.stopLoss) ? { stopLoss: text(raw.stopLoss) } : {}),
  };
}

/* ------------------------------------------------------------ the proposal -- */

const usd = (n: number) =>
  `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const signed = (n: number | null) => (n === null ? "unknown" : `${n < 0 ? "-" : "+"}${usd(Math.abs(n))}`);

export const findMarket = (list: PerpMarket[], said: string): PerpMarket | undefined => {
  const q = said.trim().toLowerCase().replace(/[-/ ]?(usdt|usd|usdc)?[- ]?(perps?)?$/, "") || said.toLowerCase();
  const known = wellKnownMarket(q)?.toLowerCase();
  return list.find((m) => m.base.toLowerCase() === q || m.name.toLowerCase() === q || m.base.toLowerCase() === known);
};

export interface PerpFacts {
  markets: PerpMarket[];
  info: Record<number, SymbolInfo>;
  account: Account;
  /** Asked for only once the market is known. */
  quote: (marketId: number) => Promise<Quote>;
  /** The most Luca may propose at once, in dollars. */
  cap: number;
}

export async function decidePerp(r: PerpRequest, f: PerpFacts): Promise<PerpAnswer> {
  const { account: a, markets } = f;
  const nameOf = (id: number) => markets.find((m) => m.id === id)?.base ?? "unknown";
  if (!a.owner) return { text: "This ATLAS account is controlled by another wallet, so I can't trade from it." };

  const wanted = r.market ? findMarket(markets, r.market) : undefined;
  if (r.market && !wanted) return { text: `ATLAS has no ${r.market} perp. Nothing was prepared.` };

  if (r.action !== "open") {
    const closing = r.action !== "cancel";
    const rows = (closing ? a.positions : a.orders).filter(
      (p) => (!wanted || p.marketId === wanted.id) && (!r.side || p.side === r.side),
    );
    const what = closing ? "open position" : "waiting order";
    const about = `${r.side ? `${r.side} ` : ""}${wanted ? `${wanted.base} ` : ""}perp ${closing ? "position" : "order"}`;
    if (rows.length === 0) return { text: `You don't have a ${about} to ${r.action === "protect" ? "set that on" : r.action}.` };
    const ids = [...new Set(rows.map((p) => p.marketId))];
    if (ids.length > 1)
      return { text: `You have ${rows.length} ${what}s: ${ids.map(nameOf).join(", ")}. Which one ${r.action === "protect" ? "is this for" : `should I ${r.action}`}?` };
    const m = markets.find((x) => x.id === ids[0]);
    if (!m) return { text: "ATLAS isn't listing that market right now. Try again soon." };
    const proposal: PerpProposal = { action: r.action, marketId: m.id, base: m.base };
    if (!closing) {
      const o = a.orders.filter((x) => x.marketId === m.id);
      return {
        proposal,
        text:
          o.length === 1
            ? `Your ${m.base} ${o[0].side} order for ${Number(o[0].size)} is waiting at ${price(o[0].price, m.decimals)}. Review it below to cancel.`
            : `You have ${o.length} ${m.base} orders waiting. Review them below and cancel the ones you want.`,
      };
    }
    const p = a.positions.find((x) => x.marketId === m.id)!;
    const mark = (await f.quote(m.id)).mark || p.entry || 0;
    if (r.action === "protect") {
      const exits = exitsOf(r);
      const plan = planExits({ side: p.side, size: p.size, entry: p.entry ?? mark, liquidation: p.liquidation, mark, exits });
      if ("problem" in plan) return { text: `${m.base} is at ${price(mark, m.decimals)}. ${plan.problem}` };
      return {
        proposal: { ...proposal, ...only(r) },
        text: exits.tp || exits.sl ? `Review it below to set it on your ${m.base} ${p.side}. ${HOW}` : `Set, change or remove them on your ${m.base} ${p.side} below. ${HOW}`,
        cards: [
          stats(`${m.base} ${p.side}`, [
            ["Entry price", price(p.entry, m.decimals)],
            ["Price now", price(mark, m.decimals)],
            ...exitRows(exits, plan, m.decimals),
          ]),
        ],
      };
    }
    const waiting = a.orders.some((o) => o.marketId === m.id);
    return {
      proposal,
      text: `This closes your whole ${m.base} ${p.side} at the market price.${waiting ? ` Your waiting ${m.base} order is cancelled first.` : ""}`,
      cards: [
        stats(`Close ${m.base} ${p.side}`, [
          ["Size", `${Number(p.size)} ${m.base}`],
          ["Entry price", price(p.entry, m.decimals)],
          ["Price now", price(mark, m.decimals)],
          ["Profit or loss", `${signed(p.pnl)}${pnlPercent(p) ? ` (${pnlPercent(p)})` : ""}`, (p.pnl ?? 0) < 0 ? "bad" : "good"],
          ["Closing fee, up to", usd(Math.max(0.01, Number(p.size) * mark * closingFee(a)))],
        ]),
      ],
    };
  }

  if (!wanted) return { text: "Which market do you want to trade?" };
  if (!r.side) return { text: `Do you want to go long or short on ${wanted.base}?` };
  if (a.state === "exit_only") return { text: refusal({ code: 219 }) };
  const market = f.info[wanted.id];
  if (!market) return { text: "ATLAS isn't listing that market right now. Try again soon." };
  const held = a.positions.find((p) => p.marketId === wanted.id);
  if (held) return { text: `You already have a ${wanted.base} ${held.side} open. Close it before opening another one there.` };
  if (a.orders.some((o) => o.marketId === wanted.id))
    return { text: `You already have a ${wanted.base} order waiting. Cancel it before placing another one.` };
  if (a.pools.includes(wanted.id))
    return { text: `Some USDT from your last ${wanted.base} trade is still set aside. Move it back on the Perps tab first.` };

  const top = maxLeverage(market);
  const leverage = r.leverage ?? Math.min(DEFAULT_LEVERAGE, top);
  if (!Number.isInteger(leverage) || leverage < 1) return { text: "Leverage has to be a whole number, such as 2x." };
  if (leverage > top) return { text: `The most leverage you can use on ${wanted.base} here is ${top}x.` };
  /* Rounded down, so a size the user named is never exceeded. */
  const margin = r.margin ?? (Number(r.positionUsd) > 0 ? (Math.floor((Number(r.positionUsd) / leverage) * 100) / 100).toFixed(2) : undefined);
  if (!margin) return { text: `How much USDT do you want to put into the ${wanted.base} ${r.side}?` };

  const plan = planOpen({
    market,
    side: r.side,
    margin,
    leverage,
    limitPrice: r.limitPrice,
    quote: await f.quote(wanted.id),
    free: a.free,
  });
  if ("problem" in plan) return { text: plan.problem };
  if (plan.notional > f.cap)
    return {
      text: `That position is ${usd(plan.notional)}, above the ${usd(f.cap)} limit you set for me. Use a smaller amount, or raise the limit in my settings.`,
    };

  const exits = exitsOf(r);
  const wantsExits = !!exits.tp || !!exits.sl;
  if (wantsExits && plan.type === "limit")
    return { text: "A take profit or stop loss can only be set once a limit order has filled. Trade at the market price to set it now, or place the order without it." };
  const outs = planExits({ side: r.side, size: plan.size, entry: plan.entry, liquidation: plan.liquidation, mark: (await f.quote(wanted.id)).mark, exits });
  if ("problem" in outs) return { text: `${wanted.base} is at about ${price(plan.entry, wanted.decimals)}. ${outs.problem}` };

  const long = r.side === "long";
  const said = [
    plan.type === "limit"
      ? plan.now
        ? `The market is already at ${r.limitPrice}, so this can fill right away.`
        : `This waits until ${wanted.base} ${long ? "falls" : "rises"} to ${r.limitPrice}. It may never fill.`
      : `This goes ${r.side} on ${wanted.base} at the market price.`,
    plan.liquidation > 0
      ? `If ${wanted.base} ${long ? "falls" : "rises"} to about ${price(plan.liquidation, wanted.decimals)}, you lose the ${usd(Number(margin))} you put in.`
      : `You can lose the ${usd(Number(margin))} you put in.`,
    r.leverage === undefined ? `You didn't pick a leverage, so I used ${leverage}x.` : "",
    plan.shortfall > 0 ? `About ${usd(plan.shortfall)} of it comes from your wallet first.` : "",
    wantsExits ? HOW : "",
    marketNote(wanted) ?? "",
  ];
  return {
    proposal: {
      action: "open",
      marketId: wanted.id,
      base: wanted.base,
      side: r.side,
      margin,
      leverage,
      ...(r.limitPrice !== undefined ? { limitPrice: r.limitPrice } : {}),
      ...only(r),
    },
    text: said.filter(Boolean).join(" "),
    cards: [
      stats(`${long ? "Long" : "Short"} ${wanted.base} at ${leverage}x`, [
        ["You put in", usd(Number(margin))],
        ["Position size", usd(plan.notional)],
        [plan.type === "limit" ? "Waits for" : "Entry price, about", price(plan.entry, wanted.decimals)],
        ["Liquidation, about", price(plan.liquidation, wanted.decimals), "warn"],
        ...exitRows(exits, outs, wanted.decimals),
        ["Opening fee, up to", usd(Math.max(0.01, plan.fee))],
      ]),
    ],
  };
}

const HOW = "ATLAS closes the whole position at the market price when it gets there, even with your browser closed. The price you get can be worse in a fast market.";
const exitsOf = (r: PerpRequest): Exits => ({ ...(r.takeProfit ? { tp: r.takeProfit } : {}), ...(r.stopLoss ? { sl: r.stopLoss } : {}) });
const only = (r: PerpRequest) => ({ ...(r.takeProfit ? { takeProfit: r.takeProfit } : {}), ...(r.stopLoss ? { stopLoss: r.stopLoss } : {}) });
type Row = [string, string, StatsCard["rows"][number]["tone"]?];
const exitRows = (e: Exits, gains: { tp?: number; sl?: number }, decimals: number): Row[] =>
  (["tp", "sl"] as const).flatMap((k): Row[] =>
    e[k] ? [[k === "tp" ? "Take profit" : "Stop loss", `${price(Number(e[k]), decimals)} (about ${signed(gains[k] ?? null)})`, (gains[k] ?? 0) < 0 ? "bad" : "good"]] : [],
  );

function stats(title: string, rows: [string, string, StatsCard["rows"][number]["tone"]?][]): StatsCard {
  return { kind: "stats", title, rows: rows.map(([label, value, tone]) => ({ label, value, ...(tone ? { tone } : {}) })) };
}

export const loadMarkets = async (): Promise<{ list: PerpMarket[]; info: Record<number, SymbolInfo> }> => {
  const symbols = await atlas.call("atlas.getSymbols", { kind: "perp" });
  const info: Record<number, SymbolInfo> = {};
  for (const m of symbols) if (m.marketId !== undefined) info[m.marketId] = m;
  return { list: toMarkets(symbols), info };
};

/** Luca's own limits, whichever is lower. */
export const perpCap = (l: { maxPerAction?: unknown; maxPerDay?: unknown } | undefined): number =>
  Math.min(...[l?.maxPerAction, l?.maxPerDay].map((v) => (typeof v === "number" && v >= 0 ? v : Infinity)), 25_000);

/** Checks a request against the live account and market. Never throws. */
export async function proposePerp(r: PerpRequest, wallet: string | undefined, limits?: Parameters<typeof perpCap>[0]): Promise<PerpAnswer> {
  if (!wallet) return { text: "Connect your wallet first, then I can prepare that." };
  try {
    const [markets, account] = await Promise.all([loadMarkets(), loadAccount(wallet)]);
    return await decidePerp(r, { markets: markets.list, info: markets.info, account, quote: freshQuote, cap: perpCap(limits) });
  } catch {
    return { text: "ATLAS isn't answering right now, so I haven't prepared anything. Try again in a moment." };
  }
}

/** The proposal in a reply from our server, rebuilt field by field. */
export function perpFromChat(data: unknown): PerpProposal | undefined {
  const p = (data as { context?: { perp?: Record<string, unknown> } } | null)?.context?.perp;
  if (!p || typeof p !== "object") return undefined;
  const r = perpRequest({ ...p, market: p.base });
  if (!r?.market || !Number.isSafeInteger(p.marketId)) return undefined;
  if (r.action === "open" && !(r.side && r.margin && r.leverage)) return undefined;
  const { market, positionUsd: _, ...rest } = r;
  return { ...rest, base: market, marketId: p.marketId as number };
}
