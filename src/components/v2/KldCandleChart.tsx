"use client";

import { useMemo, useState } from "react";
import type { CandlestickData, UTCTimestamp } from "lightweight-charts";

import { INTERVALS, type Interval } from "@/lib/v2/prices/candles";
import { useKldCandles } from "@/hooks/v2/useKldCandles";
import CandleCanvas from "./CandleCanvas";
import s from "./KldCandleChart.module.css";

/**
 * KLD's candlestick chart, drawn from our own pool.
 *
 * The last piece of the candle stack, and the first that is worth seeing. It is
 * a separate component from PriceChart on purpose: PriceChart is a close-only
 * line over a CoinGecko feed keyed by SYMBOL, and KLD has no CoinGecko feed and
 * no single price — its market is per chain. So this is chain-scoped, reads
 * useKldCandles, and renders real OHLC through lightweight-charts, the library
 * PriceChart's own comment said to reach for once "a second, richer chart —
 * depth, candles, volume" arrived. This is that chart.
 *
 * The drawing itself lives in CandleCanvas, shared with the Perps tab.
 */

export default function KldCandleChart({
  chainId,
  className,
}: {
  chainId: number | undefined;
  className?: string;
}) {
  const [interval, setInterval] = useState<Interval>("1h");
  const { candles, loading, error, unsupported } = useKldCandles(chainId, interval);

  /* candle.t is unix seconds, which is exactly lightweight-charts' UTCTimestamp;
     the series wants ascending, unique time, which the store's bucket_start key
     already guarantees. */
  const data = useMemo<CandlestickData[]>(
    () =>
      candles.map((c) => ({
        time: c.t as UTCTimestamp,
        open: c.o,
        high: c.h,
        low: c.l,
        close: c.c,
      })),
    [candles],
  );

  const showEmptyState = !!unsupported || error || (!loading && candles.length === 0);

  return (
    <section className={`${s.panel} ${className ?? ""}`} aria-label="KLD price chart">
      <header className={s.head}>
        <span className={s.title}>KLD / USDC</span>
        <div className={s.intervals} role="group" aria-label="Candle interval">
          {(Object.keys(INTERVALS) as Interval[]).map((iv) => (
            <button
              key={iv}
              type="button"
              className={`${s.iv} ${iv === interval ? s.ivOn : ""}`}
              onClick={() => setInterval(iv)}
              aria-pressed={iv === interval}
            >
              {iv}
            </button>
          ))}
        </div>
      </header>

      <div className={s.plotWrap}>
        {/* Kept in the tree even in an empty state so the chart is not torn down
            and rebuilt every time a chain with no trades is selected — the
            overlay simply covers it. */}
        <CandleCanvas className={s.plot} data={data} fitKey={data} hidden={showEmptyState} />

        {showEmptyState && (
          <div className={s.empty}>
            {unsupported ? (
              <p className={s.emptyText}>
                No KLD market on this chain yet.
                <span className={s.emptySub}>
                  KLD is priced from its own pool, and this network doesn&apos;t have one.
                </span>
              </p>
            ) : error ? (
              <p className={s.emptyText}>
                Couldn&apos;t load the price series.
                <span className={s.emptySub}>The read failed — try again shortly.</span>
              </p>
            ) : (
              <p className={s.emptyText}>
                No trades in this window yet.
                <span className={s.emptySub}>
                  The chart fills in as KLD trades on this chain.
                </span>
              </p>
            )}
          </div>
        )}

        {loading && candles.length === 0 && !unsupported && !error && (
          <div className={s.loading}>
            <span className={s.loadingText}>Loading candles…</span>
          </div>
        )}
      </div>
    </section>
  );
}
