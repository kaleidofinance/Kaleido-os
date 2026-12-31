"use client";

import { useEffect, useRef, useState } from "react";
import { useAtlasPrices } from "@/hooks/atlas/useAtlasAccount";
import { groupMarkets, percent, price, type PerpMarket } from "@/lib/atlas/marketData";
import MarketIcon from "./MarketIcon";
import s from "../perps.module.css";

const tone = (v: string | undefined) =>
  !v || Number(v) === 0 ? "" : Number(v) > 0 ? s.pos : s.neg;

/** The market on screen, and a searchable list of all the others. */
export default function MarketPicker({
  markets,
  market,
  change,
  held,
  onPick,
}: {
  markets: PerpMarket[];
  market: PerpMarket;
  change: string | undefined;
  /** Markets with an open position. */
  held: number[];
  onPick: (id: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const { data: prices } = useAtlasPrices(open);

  const close = () => {
    setOpen(false);
    setSearch("");
  };
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) close();
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);

  const pick = (id: number) => {
    onPick(id);
    close();
    button.current?.focus();
  };

  const mine = search ? [] : markets.filter((m) => held.includes(m.id));
  const groups = groupMarkets(
    markets.filter((m) => !mine.includes(m)),
    search,
    (id) => Number(prices?.[id]?.volumeQuote24h ?? 0),
  );
  const sections = [
    ...(mine.length ? [{ group: "Your positions", markets: mine }] : []),
    ...groups,
  ];

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      close();
      button.current?.focus();
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const stops = [...(root.current?.querySelectorAll<HTMLElement>("[data-stop]") ?? [])];
    const at = stops.indexOf(document.activeElement as HTMLElement);
    e.preventDefault();
    stops[Math.min(stops.length - 1, Math.max(0, at + (e.key === "ArrowDown" ? 1 : -1)))]?.focus();
  };

  return (
    <div className={s.picker} ref={root} onKeyDown={open ? onKeyDown : undefined}>
      <button
        ref={button}
        type="button"
        className={s.pick}
        aria-expanded={open}
        aria-label={`Market: ${market.name}. Change market`}
        onClick={() => (open ? close() : setOpen(true))}
      >
        <MarketIcon base={market.base} />
        <span className={s.base}>{market.base}</span>
        <span className={`${s.num} ${tone(change)}`}>{percent(change)}</span>
        {held.length > 0 && <span>{held.length} open</span>}
        <svg width="10" height="6" viewBox="0 0 10 6" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden>
          <path d="m1 1 4 4 4-4" />
        </svg>
      </button>

      {open && (
        <div className={s.menu} role="dialog" aria-label="Choose a market">
          <input
            className={s.search}
            data-stop
            autoFocus
            placeholder="Search name or ticker"
            aria-label="Search markets"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => {
              const first = sections[0]?.markets[0];
              if (e.key === "Enter" && search.trim() && first) pick(first.id);
            }}
          />
          <div className={s.list}>
            {sections.map((g) => (
              <section key={g.group} aria-label={g.group}>
                <h3 className={s.group}>{g.group}</h3>
                {g.markets.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    data-stop
                    className={`${s.market} ${m.id === market.id ? s.marketOn : ""}`}
                    aria-current={m.id === market.id}
                    onClick={() => pick(m.id)}
                  >
                    <MarketIcon base={m.base} />
                    <span className={s.label}>
                      <span className={s.base}>{m.base}</span>
                      {m.name !== m.base && <span className={s.sub}>{m.name}</span>}
                    </span>
                    <span className={s.num}>{price(prices?.[m.id]?.markPrice, m.decimals)}</span>
                    <span className={`${s.num} ${tone(prices?.[m.id]?.priceChangePct24h)}`}>
                      {percent(prices?.[m.id]?.priceChangePct24h)}
                    </span>
                  </button>
                ))}
              </section>
            ))}
            {sections.length === 0 && <p className={s.note}>No market matches “{search}”.</p>}
          </div>
        </div>
      )}
    </div>
  );
}
