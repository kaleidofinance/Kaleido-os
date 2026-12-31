import type { Alert, Position } from "@/hooks/usePortfolio";
import { atlas, loadAccount } from "./account";
import { loadMarkets } from "./luca";
import { price, type PerpMarket } from "./marketData";
import { pnlPercent, type Account, type OpenPosition } from "./trade";

/**
 * What a wallet has on ATLAS, as Portfolio rows. Every dollar is in one row only:
 * a position counts its margin plus its profit or loss, never its full size, and
 * margin set aside for an order or left from a closed trade has a row of its own.
 */
const amount = (v: string | number) => Number(v).toLocaleString("en-US", { maximumFractionDigits: 6 });
const cents = (v: string) => Number(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const DOLLARS = new Set(["USDT", "USDC"]);

/** Share of the margin a position has lost, 0 when it is ahead or unknown. */
const lost = (p: OpenPosition) => (p.pnl !== null && p.margin ? Math.max(0, -p.pnl / p.margin) : 0);
const WARN = 0.6;
const CRITICAL = 0.8;

export function perpRows(a: Account, markets: PerpMarket[], coin: Record<string, number>): Position[] {
  const market = (id: number) => markets.find((m) => m.id === id);
  const base = (id: number) => market(id)?.base ?? "Perp";
  const rows: Position[] = a.positions.map((p) => {
    const m = market(p.marketId);
    /* Shared margin is already in the cash rows, so only the profit or loss is added. */
    const margin = p.mode === "isolated" ? Number(a.pooled[p.marketId] ?? p.margin ?? 0) : 0;
    const risk = lost(p);
    return {
      id: `perp-${p.marketId}`,
      kind: "perp",
      label: base(p.marketId),
      sublabel: `${p.side === "long" ? "Long" : "Short"} from ${price(p.entry, m?.decimals ?? 2)}`,
      amount: `${amount(p.size)} ${base(p.marketId)}`,
      valueUsd: p.pnl === null ? null : margin + p.pnl,
      apy: null,
      pnl: p.pnl === null ? null : { usd: p.pnl, share: pnlPercent(p) },
      state:
        risk >= CRITICAL ? { tone: "bad", text: "Near liquidation" } : risk >= WARN ? { tone: "warn", text: "Losing" } : { tone: "ok", text: "Open" },
      href: `/trade/perps?market=${p.marketId}`,
    };
  });
  const held = new Set(a.positions.filter((p) => p.mode === "isolated").map((p) => p.marketId));
  for (const [key, total] of Object.entries(a.pooled)) {
    const id = Number(key);
    if (held.has(id) || !(Number(total) > 0)) continue;
    const waiting = a.orders.some((o) => o.marketId === id);
    rows.push({
      id: `perp-margin-${id}`,
      kind: "perp",
      label: base(id),
      sublabel: waiting ? "Set aside for a waiting order" : "Left from your last trade",
      amount: `${cents(total)} USDT`,
      valueUsd: Number(total),
      apy: null,
      pnl: null,
      state: waiting ? { tone: "ok", text: "Waiting" } : { tone: "warn", text: "Move it back" },
      href: `/trade/perps?market=${id}`,
    });
  }
  for (const c of a.cash) {
    const n = Number(c.total);
    if (n === 0) continue;
    const each = DOLLARS.has(c.symbol) ? 1 : coin[c.symbol];
    rows.push({
      id: `perp-cash-${c.place}-${c.symbol}`,
      kind: "perp",
      label: c.symbol,
      sublabel: c.place === "staked" ? "Staked on ATLAS" : "ATLAS balance",
      amount: `${DOLLARS.has(c.symbol) ? cents(c.total) : amount(c.total)} ${c.symbol}`,
      valueUsd: each === undefined ? null : n * each,
      apy: null,
      pnl: null,
      state: { tone: "ok", text: c.place === "staked" ? "Staked" : "Free" },
      href: "/trade/perps",
    });
  }
  return rows;
}

export function perpAlerts(a: Account, markets: PerpMarket[]): Alert[] {
  return a.positions.flatMap((p): Alert[] => {
    const risk = lost(p);
    if (risk < WARN) return [];
    const name = `${markets.find((m) => m.id === p.marketId)?.base ?? "perp"} ${p.side}`;
    return [
      {
        id: `perp-${p.marketId}`,
        severity: risk >= CRITICAL ? "critical" : "warning",
        title: risk >= CRITICAL ? `Your ${name} is close to liquidation` : `Your ${name} is losing`,
        detail: `It has lost ${Math.round(risk * 100)}% of the margin you put in. ATLAS liquidates it before that reaches 100%.`,
        href: `/trade/perps?market=${p.marketId}`,
      },
    ];
  });
}

export interface PerpHoldings {
  rows: Position[];
  alerts: Alert[];
}
export async function loadHoldings(wallet: string): Promise<PerpHoldings> {
  const [account, markets] = await Promise.all([loadAccount(wallet), loadMarkets()]);
  const coins = [...new Set(account.cash.filter((c) => Number(c.total) !== 0 && !DOLLARS.has(c.symbol)).map((c) => c.symbol))];
  const coin: Record<string, number> = {};
  if (coins.length) {
    /* Not ATLAS's own account total: that counts coins below their price, as collateral. */
    const tickers = await atlas.call("atlas.getTickers", {}).catch(() => []);
    for (const c of coins) {
      const mark = Number(tickers.find((t) => t.symbol === `${c}/USDT`)?.markPrice);
      if (mark > 0) coin[c] = mark;
    }
  }
  return { rows: perpRows(account, markets.list, coin), alerts: perpAlerts(account, markets.list) };
}
