"use client";

import { useEffect, useRef } from "react";
import type { CandlestickData, IChartApi, ISeriesApi } from "lightweight-charts";

/**
 * A candlestick canvas and nothing else: no header, no states, no fetching.
 *
 * ── Why the library loads inside the effect ─────────────────────────────────
 *
 * lightweight-charts needs the DOM: `createChart` measures a container and draws
 * to a canvas. A client component still renders once on the SERVER for the
 * initial HTML, so a top-level import would run the library there. Importing it
 * inside the mount effect — which never runs on the server — keeps it off the
 * server path entirely, without an ssr:false wrapper the codebase has no other
 * instance of. The chart is absent from the first paint and appears on hydration,
 * which for a data view behind a fetch is what happens anyway.
 *
 * ── Why colours are read, not passed ────────────────────────────────────────
 *
 * The canvas cannot use a CSS variable, so the theme tokens are read off the
 * root with getComputedStyle at setup and re-read when the theme toggles — a
 * MutationObserver on the root's `data-theme`, the same attribute ThemeToggle
 * writes. Without that the candles keep their light-theme colours after a switch
 * to dark, on the one surface the rest of the page's `var()` colours cannot reach.
 */
/* From the chart's own element: the tokens are set on `.kaleido-v2`, below <html>. */
function readTheme(el: HTMLElement) {
  const v = (name: string, fallback: string) =>
    getComputedStyle(el).getPropertyValue(name).trim() || fallback;
  return {
    up: v("--k-pos", "#4cc46a"),
    down: v("--k-neg", "#ff5f52"),
    text: v("--k-t2", "#a8a49b"),
    grid: v("--k-line", "rgba(255,255,255,0.075)"),
  };
}

const chartColors = (t: ReturnType<typeof readTheme>) => ({
  grid: { vertLines: { color: t.grid }, horzLines: { color: t.grid } },
  rightPriceScale: { borderColor: t.grid },
});
const seriesColors = (t: ReturnType<typeof readTheme>) => ({
  upColor: t.up,
  downColor: t.down,
  wickUpColor: t.up,
  wickDownColor: t.down,
});

export default function CandleCanvas({
  data,
  fitKey,
  decimals = 2,
  className,
  hidden = false,
}: {
  /** Ascending, unique times. */
  data: CandlestickData[];
  /** The view zooms to fit when this changes, and otherwise stays where the user left it. */
  fitKey: unknown;
  decimals?: number;
  className?: string;
  hidden?: boolean;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const seriesRef = useRef<ISeriesApi<"Candlestick"> | null>(null);
  const fitted = useRef<unknown>(undefined);

  /* The chart arrives after the first paint, so drawing goes through a ref that
     always holds this render's data and is called from both effects. */
  const draw = useRef(() => {});
  draw.current = () => {
    const series = seriesRef.current;
    if (!series) return;
    series.applyOptions({
      priceFormat: { type: "price", precision: decimals, minMove: 10 ** -decimals },
    });
    series.setData(data);
    if (data.length > 0 && fitted.current !== fitKey) {
      fitted.current = fitKey;
      chartRef.current?.timeScale().fitContent();
    }
  };

  /* Create the chart once, on mount, in the browser only. */
  useEffect(() => {
    let disposed = false;
    let observer: MutationObserver | null = null;
    let resize: ResizeObserver | null = null;

    (async () => {
      const { createChart, ColorType, CrosshairMode } = await import("lightweight-charts");
      const el = containerRef.current;
      if (disposed || !el) return;

      const theme = readTheme(el);
      const chart = createChart(el, {
        layout: {
          background: { type: ColorType.Solid, color: "transparent" },
          textColor: theme.text,
          fontFamily: "inherit",
          attributionLogo: false,
        },
        ...chartColors(theme),
        crosshair: { mode: CrosshairMode.Normal },
        timeScale: { borderColor: theme.grid, timeVisible: true, secondsVisible: false, fixLeftEdge: true, fixRightEdge: true },
        width: el.clientWidth,
        height: el.clientHeight,
        autoSize: false,
      });
      chartRef.current = chart;
      seriesRef.current = chart.addCandlestickSeries({
        ...seriesColors(theme),
        borderVisible: false,
      });
      draw.current();

      /* Follow the container's size — the panel is flex and can be any width. */
      resize = new ResizeObserver(() => {
        const c = containerRef.current;
        if (!c) return;
        const changed = c.clientWidth !== chart.options().width;
        chart.resize(c.clientWidth, c.clientHeight);
        /* A new width otherwise keeps the candle size, which leaves half the chart
           empty or pushes the latest candles out of sight. */
        if (changed) chart.timeScale().fitContent();
      });
      resize.observe(el);

      /* Re-read the tokens when the theme toggles; the canvas cannot do it itself. */
      observer = new MutationObserver(() => {
        const t = readTheme(el);
        chart.applyOptions({
          ...chartColors(t),
          layout: { textColor: t.text },
          timeScale: { borderColor: t.grid },
        });
        seriesRef.current?.applyOptions(seriesColors(t));
      });
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme", "class"],
      });
    })();

    return () => {
      disposed = true;
      observer?.disconnect();
      resize?.disconnect();
      chartRef.current?.remove();
      chartRef.current = null;
      seriesRef.current = null;
      fitted.current = undefined;
    };
  }, []);

  /* New data goes to the existing chart, so a refresh does not rebuild it. */
  useEffect(() => draw.current(), [data, fitKey, decimals]);

  return <div ref={containerRef} className={className} aria-hidden={hidden} />;
}
