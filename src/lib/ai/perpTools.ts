import { atlas, loadAccount } from "@/lib/atlas/account";
import { KALEIDO_FEE, TAKER_FEE, maxLeverage, pnlPercent } from "@/lib/atlas/trade";
import { findMarket, loadMarkets } from "@/lib/atlas/luca";
import type { ToolSpec } from "./types";

/**
 * Luca's ATLAS tools. Kept out of TOOL_CATALOG on purpose: that list is mirrored
 * on the public landing page, and these are only for wallets that may see Perps.
 */
export const TRADE_PERP = "tradePerp";

const market = {
  type: "string",
  description: 'The market as the user said it, e.g. "BTC", "gold", "NVDA".',
} as const;

export const PERP_TOOLS: ToolSpec[] = [
  {
    name: TRADE_PERP,
    kind: "execute",
    description:
      "Prepare one perp trade on ATLAS for the user to review and sign: open a long or short, close a whole position, cancel a waiting order, or set, change or remove the take profit and stop loss on an open position. Call it as soon as the user has clearly asked for a trade and given what it needs; the server prices it, checks it and writes the figures. To open, you need the market, the side and an amount. If one of those is missing, ask for it. Never choose a side or an amount for the user.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        action: { type: "string", enum: ["open", "close", "cancel", "protect"], description: "protect is for take profit and stop loss on a position that is already open. To remove one, use protect without a price; the user clears it in the form." },
        market,
        side: { type: "string", enum: ["long", "short"], description: "Needed to open." },
        margin: { type: "string", description: 'USDT the user puts in, e.g. "20" for "long BTC with $20". Give this or positionUsd, not both.' },
        positionUsd: { type: "string", description: 'The full position size in USDT, only when the user describes it that way, e.g. "a $100 BTC position" or "$100 worth".' },
        leverage: { type: "number", description: "Whole number. Leave out when the user didn't say one." },
        limitPrice: { type: "string", description: "Only when the user names a price to wait for. Leave out to trade now." },
        takeProfit: { type: "string", description: "Price that closes the position in profit. Works with open (market price only) and protect. A price, never a percentage." },
        stopLoss: { type: "string", description: "Price that closes the position to limit a loss. Works with open (market price only) and protect. A price, never a percentage." },
      },
      required: ["action"],
    },
  },
  {
    name: "getPerpMarkets",
    kind: "read",
    description:
      "Live ATLAS perp markets: price, 24h change, hourly funding rate, volume and the most leverage allowed here. Covers crypto, stocks, funds, indexes and commodities. Give a market for one, or leave it out for all.",
    parameters: { type: "object", additionalProperties: false, properties: { market }, required: [] },
  },
  {
    name: "getPerpAccount",
    kind: "read",
    description:
      "The user's ATLAS account: free USDT, open perp positions with profit or loss and liquidation price, and limit orders still waiting. Use it for any question about their perps, longs, shorts or perp liquidation.",
    parameters: { type: "object", additionalProperties: false, properties: {}, required: [] },
  },
];

export const PERP_PROMPT = [
  "This user can also trade perpetuals on ATLAS through you, with leverage, long or short. This replaces anything above that says leverage, perpetuals or short selling aren't offered. It works whichever network the wallet is on, and money for a trade is taken from the wallet as part of signing.",
  "Perps can open at the market price or wait at a limit price. They close whole, at the market price. A take profit and a stop loss can be set when opening at the market price, or later on an open position. ATLAS itself watches the price and closes the position, so they work with the browser closed. They are not on-chain orders. They are prices, and can fill at a worse price in a fast market. If the user gives a percentage or a dollar loss, ask which price they want. Never suggest a price yourself. You can't see which ones are already set; the Perps form shows them. Kaleido doesn't offer these for perps yet, so say so, without blaming ATLAS: closing part of a position, adding to an open position. Kaleido's own fee on perps is 0% now; ATLAS charges its own fee.",
  "A perp's liquidation price has nothing to do with the lending health factor. Never tell the user which way a price will go or which side to take.",
].join("\n");

const num = (v: string | undefined) => (v === undefined ? null : Number(v));

export const isPerpTool = (name: string) => PERP_TOOLS.some((t) => t.name === name);

/** Runs one of the reads above. Never throws. */
export async function runPerpRead(
  name: string,
  args: Record<string, unknown>,
  wallet: string | undefined,
): Promise<Record<string, unknown>> {
  try {
    const { list, info } = await loadMarkets();
    if (name === "getPerpMarkets") {
      const one = typeof args.market === "string" && args.market.trim() ? args.market : null;
      const hit = one ? findMarket(list, one) : undefined;
      if (one && !hit) return { error: `ATLAS has no ${one.slice(0, 40)} perp.`, available: list.map((m) => m.base) };
      const tickers = await atlas.call("atlas.getTickers", {});
      return {
        asOf: new Date().toISOString(),
        markets: (hit ? [hit] : list).map((m) => {
          const t = tickers.find((x) => x.marketId === m.id);
          const s = info[m.id];
          return {
            market: m.base,
            name: m.name,
            group: m.group,
            markPrice: num(t?.markPrice),
            change24hPct: num(t?.priceChangePct24h),
            fundingHourlyPct: t?.fundingRate === undefined ? null : Number((Number(t.fundingRate) * 100).toFixed(6)),
            volume24hUsd: num(t?.volumeQuote24h),
            maxLeverageHere: s ? maxLeverage(s) : null,
            smallestPositionUsd: num(s?.minOrderNotional),
            takingNewPositions: s?.status === "ACTIVE" && s?.mode === "NORMAL",
          };
        }),
        note: "Positive funding means longs pay shorts, every hour.",
        feePctOfPosition: Number(((TAKER_FEE + KALEIDO_FEE) * 100).toFixed(4)),
      };
    }
    if (name === "getPerpAccount") {
      if (!wallet) return { error: "No wallet is connected." };
      const a = await loadAccount(wallet);
      const base = (id: number) => list.find((m) => m.id === id)?.base ?? "unknown";
      return {
        asOf: new Date().toISOString(),
        used: a.state !== "none",
        freeUsdt: a.free,
        positions: a.positions.map((p) => ({
          market: base(p.marketId),
          side: p.side,
          size: Number(p.size),
          entryPrice: p.entry,
          profitOrLossUsd: p.pnl,
          profitOrLossOfMargin: pnlPercent(p),
          liquidationPrice: p.liquidation,
          marginUsd: p.margin,
        })),
        takeProfitAndStopLoss: "Not visible to you. The user can see and change them on the Perps tab.",
        waitingOrders: a.orders.map((o) => ({
          market: base(o.marketId),
          side: o.side,
          size: Number(o.size),
          filled: Number(o.filled),
          price: o.price,
        })),
        usdtSetAsideFromEndedTrades: Object.entries(a.leftover).map(([id, v]) => ({ market: base(Number(id)), usdt: Number(v) })),
      };
    }
    return { error: `Unknown read tool: ${name}` };
  } catch {
    return { error: "ATLAS isn't answering right now." };
  }
}
