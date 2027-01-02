"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  useAtlasAccount,
  useAtlasMarkets,
  useAtlasTerms,
  useWalletFunds,
} from "@/hooks/atlas/useAtlasAccount";
import { priceTopUp, useAtlasTrading, useFundingNotice, type Outcome } from "@/hooks/atlas/useAtlasTrading";
import { MIN_MOVE, type FundingRequest, type TopUp } from "@/lib/atlas/funding";
import type { PerpProposal } from "@/lib/atlas/luca";
import { marketNote, price, type PerpMarket } from "@/lib/atlas/marketData";
import {
  KALEIDO_FEE,
  KALEIDO_FEE_CAP,
  closingFee,
  maxLeverage,
  needsEnabling,
  planOpen,
  pnlPercent,
  type Quote,
  type WaitingOrder,
} from "@/lib/atlas/trade";
import { planExits, type Exits } from "@/lib/atlas/tpsl";
import ExitFields, { priceInput } from "./ExitFields";
import OrderRows from "./OrderRows";
import WithdrawForm from "./WithdrawForm";
import s from "../ticket.module.css";

export const usd = (n: number) =>
  n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** A fee rate as people read it, such as 0.065%. */
const rate = (n: number) => `${Number((n * 100).toFixed(4))}%`;

/** Digits and one dot, at most two decimals; anything else keeps the old text. */
export const amountInput = (next: string, old: string) =>
  /^\d{0,8}(\.\d{0,2})?$/.test(next) ? next : old;

export default function TradeTicket({
  market,
  quote,
  live,
  preset,
  onDone,
}: {
  market: PerpMarket;
  quote: Quote | null;
  live: boolean;
  /** What Luca filled in. The user can still change it. */
  preset?: PerpProposal;
  /** Told what happened once an action goes through. */
  onDone?: (text: string) => void;
}) {
  const trading = useAtlasTrading();
  const { address, step, move } = trading;
  const { data: account, isError: accountError } = useAtlasAccount(address);
  const { data: markets } = useAtlasMarkets();
  const { data: wallet } = useWalletFunds(address);
  const [view, setView] = useState<"trade" | "withdraw" | "orders">("trade");
  const [type, setType] = useState<"market" | "limit">(preset?.limitPrice ? "limit" : "market");
  const [limitPrice, setLimitPrice] = useState(preset?.limitPrice ?? "");
  const [side, setSide] = useState<"long" | "short">(preset?.side ?? "long");
  const [margin, setMargin] = useState(preset?.margin ?? "");
  const [wanted, setLeverage] = useState(preset?.leverage ?? 2);
  const [picked, setPicked] = useState<string | null>(null);
  const [note, setNote] = useState<Outcome | null>(null);
  /* What was typed for take profit and stop loss. Left out means as it is now. */
  const [draft, setDraft] = useState<Exits>({
    ...(preset?.takeProfit ? { tp: preset.takeProfit } : {}),
    ...(preset?.stopLoss ? { sl: preset.stopLoss } : {}),
  });
  const [editing, setEditing] = useState(preset?.action === "protect" || !!preset?.takeProfit || !!preset?.stopLoss);

  const info = markets?.info[market.id];
  const top = info ? maxLeverage(info) : 10;
  const leverage = Math.min(wanted, top);
  const about = marketNote(market);
  const position = account?.positions.find((p) => p.marketId === market.id);
  const leftover = account?.leftover[market.id];
  const orders = account?.orders ?? [];
  const waiting = orders.filter((o) => o.marketId === market.id);
  const idle = !position && !leftover && waiting.length === 0;
  const enabling = !!account && needsEnabling(account);
  const terms = useAtlasTerms(enabling);

  const plan = useMemo(
    () =>
      info && quote && account
        ? planOpen({ market: info, side, margin: margin.replace(/\.$/, ""), leverage, limitPrice: type === "limit" ? limitPrice.replace(/\.$/, "") : undefined, quote, free: account.free })
        : null,
    [info, quote, account, side, margin, leverage, type, limitPrice],
  );
  const ready = plan && !("problem" in plan) ? plan : null;

  /* ---- take profit and stop loss ---- */
  const now = position && account ? trading.exitsOf(position, account) : null;
  const set = now?.state === "set" ? now : null;
  const exitText = { tp: draft.tp ?? set?.tp ?? "", sl: draft.sl ?? set?.sl ?? "" };
  const typed = (v: string) => v.replace(/\.$/, "") || undefined;
  const exits: Exits = editing && (position || type === "market") ? { tp: typed(exitText.tp), sl: typed(exitText.sl) } : {};
  const hasExits = !!exits.tp || !!exits.sl;
  const held = position ?? ready;
  /* One already set may be past the market by a moment. Only what changes is checked. */
  const fresh: Exits = position && set ? { tp: exits.tp === set.tp ? undefined : exits.tp, sl: exits.sl === set.sl ? undefined : exits.sl } : exits;
  const check = (e: Exits) =>
    held && quote
      ? planExits({ side: held.side, size: held.size, entry: held.entry ?? quote.mark, liquidation: held.liquidation, mark: quote.mark, exits: e })
      : {};
  const checked = check(fresh);
  const exitProblem = "problem" in checked ? checked.problem : null;
  const gain = (k: "tp" | "sl") => {
    const at = Number(exits[k]);
    return held && at > 0 ? (held.side === "long" ? 1 : -1) * (at - (held.entry ?? 0)) * Number(held.size) : undefined;
  };
  const changed = exits.tp !== set?.tp || exits.sl !== set?.sl;
  const stopEditing = () => {
    setEditing(false);
    setDraft({});
  };
  const fields = (
    <ExitFields
      tp={exitText.tp}
      sl={exitText.sl}
      gains={{ tp: gain("tp"), sl: gain("sl") }}
      firstTime={!!account && account.helpers.length === 0}
      disabled={!!step}
      onChange={(k, v) => setDraft((d) => ({ ...d, [k]: v }))}
    />
  );

  /* ---- what the wallet has to add ---- */
  const adding = ready && ready.shortfall > 0 ? Math.max(ready.shortfall, MIN_MOVE) : 0;
  const funds = wallet?.funds ?? [];
  const covers = funds.filter((f) => f.amount >= adding * 1.01);
  const fund =
    funds.find((f) => f.key === picked) ??
    covers.find((f) => f.asset.chainId === trading.chainId) ??
    covers[0] ??
    [...funds].sort((a, b) => b.amount - a.amount)[0];
  /* One payment comes from one token, so this is the largest of them, not the sum. */
  const most = Math.max(0, ...funds.map((f) => f.amount));
  const enough = !!fund && fund.amount >= adding;

  const paused = useFundingNotice(address);
  const topUp = useTopUp(address, fund?.asset ?? null, !paused && adding && enough && !step && !move ? adding.toFixed(2) : null);

  useEffect(() => setNote(null), [market.id, view]);
  const shownMarket = useRef(market.id);
  useEffect(() => {
    if (shownMarket.current === market.id) return;
    shownMarket.current = market.id;
    setType("market");
    setLimitPrice("");
    setEditing(false);
    setDraft({});
  }, [market.id]);

  /** `quiet`: only a look, so Luca's panel stays open. */
  const act = async (work: Promise<Outcome>, quiet = false) => {
    setNote(null);
    const out = await work;
    setNote(out);
    if (out.ok && !quiet) onDone?.(out.text);
    return out.ok;
  };

  const cancel = (o: WaitingOrder) =>
    void act(trading.cancel(o, markets?.list.find((m) => m.id === o.marketId)?.base ?? "your"));

  const verb = `${side === "long" ? "Go long" : "Go short"}${type === "limit" && Number(limitPrice) ? ` at ${limitPrice.replace(/\.$/, "")}` : ""}`;
  const problem = !account
    ? accountError
      ? "ATLAS isn't answering. Trying again…"
      : null
    : account.state === "exit_only"
      ? "ATLAS has limited this wallet to closing positions and withdrawing."
      : adding && move
        ? "Money is still moving. Wait for it to land first."
        : adding && paused
          ? paused
        : adding && wallet && !enough
          ? `You need ${usd(adding)} more USDT. ${
              wallet.unread.length
                ? `We couldn't read your balance on ${wallet.unread.join(" and ")}.`
                : "Add USDC or USDT to your wallet on Arc, Base, BNB Chain or Ethereum."
            }`
          : margin && (type === "market" || Number(limitPrice)) && plan && "problem" in plan
            ? plan.problem
            : (hasExits && exitProblem) || topUp.error;
  const label = step
    ? step
    : !Number(margin)
      ? "Enter an amount"
      : type === "limit" && !Number(limitPrice)
        ? "Enter a price"
        : adding
          ? `Add $${usd(adding)} and ${verb[0].toLowerCase()}${verb.slice(1)}`
          : verb;
  const blocked =
    !!step ||
    !live ||
    !ready ||
    !info ||
    !account ||
    account.state === "exit_only" ||
    !!exitProblem ||
    (adding > 0 && (!enough || !!paused || !!move || !topUp.quoted)) ||
    (enabling && !terms.data);

  if (view === "withdraw")
    return (
      <WithdrawForm
        trading={trading}
        free={account?.free ?? 0}
        enabled={!!account && account.state !== "none" && account.state !== "pending"}
        onBack={() => setView("trade")}
      />
    );

  if (view === "orders")
    return (
      <section className={s.ticket} aria-label="Waiting orders">
        <div className={s.body}>
          <div className={s.balance}>
            <button type="button" className={s.link} disabled={!!step} onClick={() => setView("trade")}>
              ← Back
            </button>
            <span className={s.num}>
              {orders.length} waiting {orders.length === 1 ? "order" : "orders"}
            </span>
          </div>
          {orders.length === 0 && <p className={s.text}>No orders are waiting.</p>}
          <OrderRows orders={orders} markets={markets?.list ?? []} disabled={!!step} onCancel={cancel} />
        </div>
        <div className={s.foot}>
          {step ? (
            <p className={s.info} role="status">
              {step}
            </p>
          ) : (
            note && (
              <p className={note.ok ? s.good : s.bad} role="status">
                {note.text}
              </p>
            )
          )}
        </div>
      </section>
    );

  return (
    <section className={s.ticket} aria-label={`Trade ${market.base}`}>
      <div className={s.body}>
        <div className={s.balance}>
          <span>ATLAS balance</span>
          <span className={s.num}>{account ? `${account.freeText} USDT` : "—"}</span>
          <button
            type="button"
            className={s.link}
            disabled={!account || account.free < MIN_MOVE || !!step}
            onClick={() => setView("withdraw")}
          >
            Withdraw
          </button>
        </div>

        {orders.length > waiting.length && (
          <button type="button" className={`${s.link} ${s.all}`} disabled={!!step} onClick={() => setView("orders")}>
            {orders.length === 1 ? "See your waiting order" : `See all ${orders.length} waiting orders`}
          </button>
        )}

        {move && !step && (
          <p className={s.info} role="status">
            {move.label} is on its way.
          </p>
        )}

        {position ? (
          <div className={s.position}>
            <div className={s.positionHead}>
              <span className={position.side === "long" ? s.pos : s.neg}>
                {position.side === "long" ? "Long" : "Short"} {Number(position.size)} {market.base}
              </span>
              <span
                className={`${s.num} ${(position.pnl ?? 0) < 0 ? s.neg : s.pos}`}
                title="Profit or loss, and its share of the margin you put in."
              >
                {position.pnl === null ? "—" : `${position.pnl < 0 ? "−" : "+"}$${usd(Math.abs(position.pnl))}`}
                {pnlPercent(position) && ` (${pnlPercent(position)!.replace("-", "−")})`}
              </span>
            </div>
            <dl className={s.lines}>
              <Line label="Entry price" value={price(position.entry, market.decimals)} />
              <Line
                label="Market price"
                value={price(quote?.mark, market.decimals)}
                title="The price ATLAS uses for your profit or loss and for liquidation."
              />
              <Line label="Liquidation price" value={price(position.liquidation, market.decimals)} />
              <Line label="Your margin" value={position.margin === null ? "Shared" : `$${usd(position.margin)}`} />
              {account && (
                <Line
                  label="Closing fee, up to"
                  value={`$${usd(Math.max(0.01, Number(position.size) * (quote?.mark || position.entry || 0) * closingFee(account)))}`}
                />
              )}
            </dl>
            {now?.state === "unknown" ? (
              <div className={s.split}>
                <span className={s.text}>A take profit or stop loss may be set.</span>
                <button type="button" className={s.link} disabled={!!step} onClick={() => void act(trading.readExits(), true)}>
                  Check
                </button>
              </div>
            ) : editing ? (
              <>
                {fields}
                <button type="button" className={`${s.link} ${s.all}`} disabled={!!step} onClick={stopEditing}>
                  Never mind
                </button>
              </>
            ) : (
              <>
                <dl className={s.lines}>
                  <Line label="Take profit" value={set?.tp ? price(Number(set.tp), market.decimals) : "Not set"} />
                  <Line label="Stop loss" value={set?.sl ? price(Number(set.sl), market.decimals) : "Not set"} />
                </dl>
                <button type="button" className={`${s.link} ${s.all}`} disabled={!!step} onClick={() => setEditing(true)}>
                  {set ? "Change or remove" : "Set take profit or stop loss"}
                </button>
              </>
            )}
            {waiting.length > 0 && (
              <>
                <OrderRows orders={waiting} markets={[market]} disabled={!!step} onCancel={cancel} />
                <p className={s.text}>Closing the position cancels this first.</p>
              </>
            )}
          </div>
        ) : waiting.length > 0 ? (
          <div className={s.position}>
            <OrderRows orders={waiting} markets={[market]} disabled={!!step} onCancel={cancel} />
            <p className={s.text}>
              It fills when {market.base} reaches the price. Until then its USDT is set aside. Cancelling
              gives it back.
            </p>
          </div>
        ) : leftover ? (
          <div className={s.position}>
            <p className={s.text}>
              {usd(Number(leftover))} USDT from your last {market.base} position or order is still set
              aside. Move it back to open a new one.
            </p>
          </div>
        ) : (
          <>
            <div className={s.types} role="group" aria-label="Order type">
              {(["market", "limit"] as const).map((v) => (
                <button
                  key={v}
                  type="button"
                  aria-pressed={type === v}
                  disabled={!!step}
                  onClick={() => {
                    setType(v);
                    /* Start from the price now, on the side that waits. */
                    const near = (side === "long" ? quote?.bids : quote?.asks)?.[0]?.price;
                    if (v === "limit" && !limitPrice && near) setLimitPrice(near.toFixed(market.decimals));
                  }}
                >
                  {v === "market" ? "Market" : "Limit"}
                </button>
              ))}
            </div>
            <div className={s.sides} role="group" aria-label="Direction">
              {(["long", "short"] as const).map((v) => (
                <button
                  key={v}
                  type="button"
                  data-side={v}
                  aria-pressed={side === v}
                  disabled={!!step}
                  onClick={() => setSide(v)}
                >
                  {v === "long" ? "Long" : "Short"}
                </button>
              ))}
            </div>

            {type === "limit" && (
              <label className={s.field}>
                <span>{side === "long" ? "Buy at or below" : "Sell at or above"}</span>
                <span className={s.input}>
                  <input
                    inputMode="decimal"
                    placeholder={quote ? quote.mark.toFixed(market.decimals) : "0.00"}
                    value={limitPrice}
                    disabled={!!step}
                    onChange={(e) => setLimitPrice(priceInput(e.target.value.replace(",", "."), limitPrice))}
                  />
                  <span>USDT</span>
                </span>
              </label>
            )}

            <label className={s.field}>
              <span className={s.split}>
                <span>You put in</span>
                {account && !!most && (
                  <span
                    className={s.num}
                    title="Type more than your ATLAS balance and the rest is taken from your wallet in the same step."
                  >
                    {account.free >= 0.01 ? `${account.freeText} here + ` : ""}
                    {usd(most)} in wallet
                  </span>
                )}
              </span>
              <span className={s.input}>
                <input
                  inputMode="decimal"
                  placeholder="0.00"
                  value={margin}
                  disabled={!!step}
                  onChange={(e) => setMargin(amountInput(e.target.value.replace(",", "."), margin))}
                />
                <span>USDT</span>
              </span>
            </label>

            <label className={s.field}>
              <span className={s.split}>
                <span>Leverage</span>
                <span className={s.num}>{leverage}x</span>
              </span>
              <input
                type="range"
                min={1}
                max={top}
                step={1}
                value={leverage}
                disabled={!!step}
                onChange={(e) => setLeverage(Number(e.target.value))}
              />
            </label>

            <dl className={s.lines}>
              <Line label="Position size" value={ready ? `$${usd(ready.notional)}` : "—"} />
              {type === "market" && (
                <>
                  <Line
                    label="Entry price, about"
                    value={ready ? price(ready.entry, market.decimals) : "—"}
                    title="The average price at the offers there are now. The exact price is known once the order fills."
                  />
                  <Line
                    label="Worst price"
                    value={ready ? price(ready.limit, market.decimals) : "—"}
                    title="If the order can't fill at this price or better, nothing is opened."
                  />
                </>
              )}
              <Line
                label="Liquidation, about"
                value={ready ? price(ready.liquidation, market.decimals) : "—"}
                title="Around this price you would lose what you put in. Nothing else in your account is at risk."
              />
              <Line label="Opening fee, up to" value={ready ? `$${usd(Math.max(0.01, ready.fee))}` : "—"} />
              <Line label="Kaleido fee" value={rate(KALEIDO_FEE)} title="Charged on the position size, when you open and when you close. It is part of the fees shown." />
            </dl>
            {ready?.type === "limit" && (
              <p className={s.text}>
                {ready.now
                  ? "The market is already at this price, so it can fill right away."
                  : "It waits until the price gets there or you cancel. It may fill in parts, or never."}{" "}
                Once it fills, you can set a take profit and stop loss.
              </p>
            )}
            {type === "market" &&
              (editing ? (
                <>
                  {fields}
                  <button type="button" className={`${s.link} ${s.all}`} disabled={!!step} onClick={stopEditing}>
                    Remove these
                  </button>
                </>
              ) : (
                <button type="button" className={`${s.link} ${s.all}`} disabled={!!step} onClick={() => setEditing(true)}>
                  Add take profit or stop loss
                </button>
              ))}
            {about && <p className={s.text}>{about}</p>}
          </>
        )}
      </div>

      <div className={s.foot}>
        {idle && (
          <>
            {adding > 0 && (
              <div className={s.source}>
                <label className={s.from}>
                  <span>From wallet</span>
                  <select
                    value={fund?.key ?? ""}
                    disabled={!!step || funds.length === 0}
                    onChange={(e) => setPicked(e.target.value)}
                  >
                    {funds.length === 0 && <option value="">{wallet ? "No USDC or USDT" : "Reading…"}</option>}
                    {funds.map((f) => (
                      <option key={f.key} value={f.key}>
                        {f.asset.symbol} on {f.asset.chain} ({usd(f.amount)})
                      </option>
                    ))}
                  </select>
                </label>
                {topUp.quoted && (
                  <div className={s.split}>
                    <span>You pay</span>
                    <span className={s.num}>
                      {topUp.quoted.topUp.payText} {topUp.quoted.topUp.asset.symbol}
                    </span>
                  </div>
                )}
              </div>
            )}

            {enabling && (!adding || enough) && (
              <div className={s.terms}>
                {terms.data ? (
                  <details>
                    <summary>By continuing, you accept the ATLAS terms</summary>
                    <p className={s.text}>
                      Turning on trading links your ATLAS account to Kaleido permanently, and lets
                      Kaleido charge up to {rate(KALEIDO_FEE_CAP)} of the position size on each
                      trade. Kaleido charges {rate(KALEIDO_FEE)} now.
                    </p>
                    <pre>{terms.data.text}</pre>
                  </details>
                ) : (
                  <p className={s.text}>{terms.isError ? "The terms couldn't be loaded or checked." : "Loading the terms…"}</p>
                )}
              </div>
            )}
          </>
        )}
        {note ? (
          <p className={note.ok && !note.warn ? s.good : s.bad} role="status">
            {note.text}
          </p>
        ) : position ? (
          exitProblem && !step && <p className={s.bad}>{exitProblem}</p>
        ) : (
          problem && !step && idle && <p className={s.bad}>{problem}</p>
        )}
        {position && now && now.state !== "unknown" && editing ? (
          <button
            type="button"
            className={s.cta}
            disabled={!!step || !live || !quote || !changed || !!exitProblem}
            onClick={async () => {
              if (await act(trading.setExits(position, set, exits, market.base))) stopEditing();
            }}
          >
            {step ?? (!changed ? "Enter a price" : hasExits ? "Save take profit and stop loss" : "Remove take profit and stop loss")}
          </button>
        ) : position ? (
          <button
            type="button"
            className={s.cta}
            disabled={!!step}
            onClick={() => act(trading.close(position, market.base))}
          >
            {step ?? `Close ${market.base} position`}
          </button>
        ) : waiting.length > 0 ? (
          step && (
            <button type="button" className={s.cta} disabled>
              {step}
            </button>
          )
        ) : leftover ? (
          <button type="button" className={s.cta} disabled={!!step} onClick={() => act(trading.collect(market.id))}>
            {step ?? "Move it back"}
          </button>
        ) : (
          <button
            type="button"
            className={s.cta}
            disabled={blocked}
            onClick={async () => {
              if (!ready || !info) return;
              const ok = await act(
                trading.open({
                  market: info,
                  shown: ready,
                  fund: adding ? (fund?.asset ?? null) : null,
                  quoted: topUp.quoted,
                  terms: terms.data ?? null,
                  exits,
                }),
              );
              if (ok) {
                setMargin("");
                stopEditing();
              }
            }}
          >
            {label}
          </button>
        )}
      </div>
    </section>
  );
}

/**
 * The price of a top-up, asked once the amount settles. How often it can be
 * asked is limited, so a figure that only drifts by cents keeps the answer it has;
 * `open` asks again if the amount or the answer has gone stale by then.
 */
function useTopUp(user: string | undefined, asset: FundingRequest["asset"] | null, usdt: string | null) {
  const [state, setState] = useState<{
    key: string;
    quoted: { topUp: TopUp; at: number } | null;
    error: string | null;
  }>({ key: "", quoted: null, error: null });
  const near = state.quoted && usdt && Math.abs(Number(state.quoted.topUp.usdt) / Number(usdt) - 1) < 0.01;
  const key =
    user && asset && usdt
      ? `${user}:${asset.chainId}:${asset.address}:${near ? state.quoted!.topUp.usdt : usdt}`
      : "";
  useEffect(() => {
    if (!key || key === state.key || !user || !asset || !usdt) return;
    let stop = false;
    const timer = setTimeout(async () => {
      const ask: FundingRequest = { direction: "in", user, asset, usdt };
      try {
        const topUp = await priceTopUp(ask);
        if (!stop) setState({ key, quoted: { topUp, at: Date.now() }, error: null });
      } catch (e) {
        if (!stop) setState({ key, quoted: null, error: (e as Error).message });
      }
    }, 900);
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [key, state.key, user, asset, usdt]);
  return key && key === state.key ? state : { quoted: null, error: null };
}

export function Line({ label, value, title }: { label: string; value: string; title?: string }) {
  return (
    <div className={s.split} title={title}>
      <dt>{label}</dt>
      <dd className={s.num}>{value}</dd>
    </div>
  );
}
