"use client";

import { useMemo, useState } from "react";
import { useAtlasAccount } from "@/hooks/atlas/useAtlasAccount";
import { useWalletAddress } from "@/lib/wallet";
import type { CandlestickData, UTCTimestamp } from "lightweight-charts";
import CandleCanvas from "@/components/v2/CandleCanvas";
import {
  useAtlasCandles,
  useAtlasDetail,
  useAtlasTickers,
  useFeedStatus,
} from "@/hooks/atlas/useAtlasMarket";
import {
  PERP_MARKETS,
  compactUsd,
  funding,
  percent,
  price,
  type BookRow,
} from "@/lib/atlas/marketData";
import type { Interval } from "@/lib/atlas/streams.generated";
import TradeTicket from "./TradeTicket";
import s from "../perps.module.css";

const INTERVALS: Interval[] = ["1m", "5m", "15m", "1h", "4h", "1d"];

const tone = (v: string | undefined) =>
  !v || Number(v) === 0 ? "" : Number(v) > 0 ? s.pos : s.neg;

export default function PerpsMarkets() {
  const [market, setMarket] = useState(PERP_MARKETS[0]);
  const [interval, setInterval] = useState<Interval>("15m");
  const [sideView, setSideView] = useState<"book" | "trades">("book");
  const status = useFeedStatus();
  const tickers = useAtlasTickers();
  const detail = useAtlasDetail(market.id);
  const { key, candles } = useAtlasCandles(market.id, interval);
  const t = tickers[market.id];
  const { data: account } = useAtlasAccount(useWalletAddress());

  /* The chart prints UTC. Shifting every candle by today's offset makes its clock
     agree with the trades list; one offset for all of them keeps times unique
     across a daylight saving change. */
  const data = useMemo<CandlestickData[]>(() => {
    const offset = interval === "1d" ? 0 : new Date().getTimezoneOffset() * 60;
    return (candles ?? []).map((c) => ({
      time: (c.t / 1000 - offset) as UTCTimestamp,
      open: Number(c.o),
      high: Number(c.h),
      low: Number(c.l),
      close: Number(c.c),
    }));
  }, [candles, interval]);

  const book = detail?.book;
  const deepest = Math.max(book?.bids.at(-1)?.total ?? 0, book?.asks.at(-1)?.total ?? 0);
  const rows = (side: BookRow[], className: string) =>
    side.map((r) => (
      <div key={r.price} className={`${s.row} ${className}`}>
        <span
          className={s.depth}
          style={{ width: `${deepest ? (r.total / deepest) * 100 : 0}%` }}
          aria-hidden
        />
        <span className={s.px}>{price(r.price, market.decimals)}</span>
        <span>{r.size.toLocaleString("en-US", { maximumFractionDigits: 4 })}</span>
      </div>
    ));

  return (
    <div className={s.screen} data-live={status === "live"}>
      <div className={s.markets} role="group" aria-label="Market">
        {PERP_MARKETS.map((m) => {
          const mt = tickers[m.id];
          return (
            <button
              key={m.id}
              type="button"
              className={`${s.market} ${m.id === market.id ? s.marketOn : ""}`}
              aria-pressed={m.id === market.id}
              onClick={() => setMarket(m)}
            >
              <span className={s.base}>
                {m.base}
                {account?.positions.some((p) => p.marketId === m.id) && (
                  <span className={s.held}>Open</span>
                )}
              </span>
              <span className={s.num}>{price(mt?.markPrice, m.decimals)}</span>
              <span className={`${s.num} ${tone(mt?.priceChangePct24h)}`}>
                {percent(mt?.priceChangePct24h)}
              </span>
            </button>
          );
        })}
      </div>

      <dl className={s.stats}>
        <Stat label="Mark price" value={price(t?.markPrice, market.decimals)} strong />
        <Stat label="Index price" value={price(t?.indexPrice, market.decimals)} />
        <Stat
          label="Funding, hourly"
          value={funding(t?.fundingRate)}
          title="Paid every hour. When it is positive, longs pay shorts."
        />
        <Stat label="24h volume" value={compactUsd(t?.volumeQuote24h)} />
        <Stat label="Open interest" value={compactUsd(t?.openInterestValue)} />
        <div className={s.status} role="status">
          <span className={`${s.dot} ${status === "live" ? s.dotLive : ""}`} aria-hidden />
          {status === "live" ? "Live" : "Connecting…"}
        </div>
      </dl>

      <div className={s.panels}>
        <section className={s.chart} aria-label={`${market.base} mark price chart`}>
          <header className={s.head}>
            <span className={s.title}>{market.base} mark price, USDT</span>
            <div className={s.intervals} role="group" aria-label="Candle interval">
              {INTERVALS.map((iv) => (
                <button
                  key={iv}
                  type="button"
                  className={`${s.iv} ${iv === interval ? s.ivOn : ""}`}
                  aria-pressed={iv === interval}
                  onClick={() => setInterval(iv)}
                >
                  {iv}
                </button>
              ))}
            </div>
          </header>
          <div className={s.plotWrap}>
            <CandleCanvas
              className={s.plot}
              data={data}
              fitKey={key}
              decimals={market.decimals}
              hidden={data.length === 0}
            />
            {data.length === 0 && (
              <p className={s.note}>
                {candles ? "No prices for this market yet." : "Loading chart…"}
              </p>
            )}
          </div>
        </section>

        <aside className={s.side} data-view={sideView}>
          <div className={s.switch} role="group" aria-label="Show">
            {(["book", "trades"] as const).map((v) => (
              <button
                key={v}
                type="button"
                className={`${s.iv} ${v === sideView ? s.ivOn : ""}`}
                aria-pressed={v === sideView}
                onClick={() => setSideView(v)}
              >
                {v === "book" ? "Order book" : "Trades"}
              </button>
            ))}
          </div>

          <section className={s.book} aria-label="Order book">
            <div className={s.cols}>
              <span>Price</span>
              <span>Size, {market.base}</span>
            </div>
            {!book ? (
              <p className={s.note}>Loading order book…</p>
            ) : book.bids.length + book.asks.length === 0 ? (
              <p className={s.note}>No open orders.</p>
            ) : (
              <>
                {/* Drawn upwards from the spread, so the best prices meet there. */}
                <div className={`${s.levels} ${s.up}`}>{rows(book.asks, s.ask)}</div>
                <div className={s.spread}>
                  <span>Spread</span>
                  <span className={s.num}>{price(book.spread, market.decimals)}</span>
                </div>
                <div className={s.levels}>{rows(book.bids, s.bid)}</div>
              </>
            )}
          </section>

          <section className={s.trades} aria-label="Recent trades">
            <div className={s.cols}>
              <span>Last trades</span>
              <span>Size, {market.base}</span>
              <span>Time</span>
            </div>
            <div className={s.tape}>
              {!detail?.trades ? (
                <p className={s.note}>Loading trades…</p>
              ) : detail.trades.length === 0 ? (
                <p className={s.note}>No trades yet.</p>
              ) : (
                detail.trades.map((tr) => (
                  <div key={tr.tradeId} className={`${s.row} ${tr.side === "buy" ? s.bid : s.ask}`}>
                    <span className={s.px}>{price(tr.price, market.decimals)}</span>
                    <span>
                      {Number(tr.size).toLocaleString("en-US", { maximumFractionDigits: 4 })}
                    </span>
                    <span className={s.time}>
                      {new Date(tr.timestamp).toLocaleTimeString("en-GB")}
                    </span>
                  </div>
                ))
              )}
            </div>
          </section>
        </aside>

        <TradeTicket
          market={market}
          quote={
            t?.markPrice && book?.bids[0] && book.asks[0]
              ? { bid: book.bids[0].price, ask: book.asks[0].price, mark: Number(t.markPrice) }
              : null
          }
          live={status === "live"}
        />
      </div>
    </div>
  );
}

function Stat({
  label,
  value,
  title,
  strong,
}: {
  label: string;
  value: string;
  title?: string;
  strong?: boolean;
}) {
  return (
    <div className={s.stat} title={title}>
      <dt>{label}</dt>
      <dd className={strong ? s.strong : ""}>{value}</dd>
    </div>
  );
}
