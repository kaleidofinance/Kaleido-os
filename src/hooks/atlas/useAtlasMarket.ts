"use client";

import { useEffect, useState } from "react";
import {
  applyBook,
  applyCandles,
  applyTrades,
  viewBook,
  type Book,
  type BookView,
} from "@/lib/atlas/marketData";
import { marketFeed, type FeedStatus } from "@/lib/atlas/marketFeed";
import type { Candle, Interval, Ticker, Trade } from "@/lib/atlas/streams.generated";

/** The book can change 20 times a second. Nobody reads that fast. */
const PAINT_MS = 200;
/** Deep enough to price a large order. The page draws only the first few rows. */
const BOOK_DEPTH = 200;

/** Runs `paint` at most once per PAINT_MS, always ending on the latest state. */
function painter(paint: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    request: () => {
      timer ??= setTimeout(() => {
        timer = undefined;
        paint();
      }, PAINT_MS);
    },
    cancel: () => clearTimeout(timer),
  };
}

export function useFeedStatus(): FeedStatus {
  const [status, setStatus] = useState<FeedStatus>("idle");
  useEffect(() => marketFeed().onStatus(setStatus), []);
  return status;
}

/** The live ticker of the market on screen. */
export function useAtlasTicker(marketId: number): Ticker | null {
  const [state, setState] = useState<{ marketId: number; ticker: Ticker } | null>(null);
  useEffect(() => {
    let latest: Ticker | null = null;
    const p = painter(() => latest && setState({ marketId, ticker: latest }));
    const stop = marketFeed().subscribe({ stream: "ticker", marketId }, (t) => {
      latest = t;
      p.request();
    });
    return () => {
      p.cancel();
      stop();
    };
  }, [marketId]);
  return state?.marketId === marketId ? state.ticker : null;
}

export interface MarketDetail {
  marketId: number;
  book: BookView;
  /** Null until the first snapshot, which is not the same as no trades. */
  trades: Trade[] | null;
}

export function useAtlasDetail(marketId: number): MarketDetail | null {
  const [detail, setDetail] = useState<MarketDetail | null>(null);
  useEffect(() => {
    let book: Book | null = null;
    let trades: Trade[] | null = null;
    const p = painter(() => setDetail({ marketId, book: viewBook(book, BOOK_DEPTH), trades }));
    const stops = [
      marketFeed().subscribe({ stream: "order_book", marketId }, (frame, snapshot) => {
        book = applyBook(book, frame, snapshot);
        if (!book) return "resync";
        p.request();
      }),
      marketFeed().subscribe({ stream: "trades", marketId }, (frame, snapshot) => {
        trades = applyTrades(trades ?? [], frame, snapshot);
        p.request();
      }),
    ];
    return () => {
      p.cancel();
      stops.forEach((stop) => stop());
    };
  }, [marketId]);
  /* Never one market's book under another's name while the new one loads. */
  return detail?.marketId === marketId ? detail : null;
}

/**
 * Mark price candles. The mark is what decides liquidation, and it keeps moving
 * when nothing trades, so a quiet market still has a readable chart.
 */
export function useAtlasCandles(marketId: number, interval: Interval) {
  const key = `${marketId}:${interval}`;
  const [state, setState] = useState<{ key: string; candles: Candle[] }>({ key, candles: [] });
  useEffect(() => {
    let candles: Candle[] = [];
    const p = painter(() => setState({ key, candles }));
    const stop = marketFeed().subscribe(
      { stream: "mark_candles", marketId, interval },
      (frame, snapshot) => {
        candles = applyCandles(candles, frame, snapshot);
        p.request();
      },
    );
    return () => {
      p.cancel();
      stop();
    };
  }, [key, marketId, interval]);
  return { key, candles: state.key === key ? state.candles : null };
}
