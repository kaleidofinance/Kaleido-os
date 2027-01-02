"use client";

import { useEffect, useState } from "react";
import { priceWithdrawal, useFundingNotice, type Outcome, type useAtlasTrading } from "@/hooks/atlas/useAtlasTrading";
import {
  FUNDING_ASSETS,
  MIN_MOVE,
  assetKey,
  findAsset,
  type FundingRequest,
  type Withdrawal,
} from "@/lib/atlas/funding";
import { Line, amountInput } from "./TradeTicket";
import s from "../ticket.module.css";

/** Out of ATLAS and back to the same wallet, on the chain and in the coin the user picks. */
export default function WithdrawForm({
  trading,
  free,
  enabled,
  onBack,
}: {
  trading: ReturnType<typeof useAtlasTrading>;
  free: number;
  enabled: boolean;
  onBack: () => void;
}) {
  const { address, step } = trading;
  const [amount, setAmount] = useState("");
  const [to, setTo] = useState(assetKey(FUNDING_ASSETS[0]));
  const [note, setNote] = useState<Outcome | null>(null);
  const [quote, setQuote] = useState<{ key: string; value: Withdrawal | null; error: string | null }>({
    key: "",
    value: null,
    error: null,
  });

  const n = Number(amount);
  const paused = useFundingNotice(address);
  const usdt = !paused && n >= MIN_MOVE && n <= free ? n.toFixed(2) : null;
  const key = address && usdt ? `${address}:${to}:${usdt}` : "";

  useEffect(() => {
    if (!key || !address || !usdt) return;
    let stop = false;
    const timer = setTimeout(async () => {
      const ask: FundingRequest = { direction: "out", user: address, asset: findAsset(to)!, usdt };
      try {
        const value = await priceWithdrawal(ask);
        if (!stop) setQuote({ key, value, error: null });
      } catch (e) {
        if (!stop) setQuote({ key, value: null, error: (e as Error).message });
      }
    }, 900);
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [key, address, to, usdt]);

  const current = key && quote.key === key ? quote : null;
  const w = current?.value;
  const problem = paused
    ? paused
    : !enabled
    ? "Open a position once to turn on this account, then you can withdraw."
    : amount && n > free
      ? `You can withdraw up to ${free.toFixed(2)} USDT.`
      : amount && n < MIN_MOVE
        ? `The smallest withdrawal is ${MIN_MOVE} USDT.`
        : current?.error;

  return (
    <section className={s.ticket} aria-label="Withdraw">
      <div className={s.body}>
        <div className={s.balance}>
          <button type="button" className={s.link} disabled={!!step} onClick={onBack}>
            ← Back
          </button>
          <span className={s.num}>{free.toFixed(2)} USDT available</span>
        </div>

        <label className={s.field}>
          <span>Withdraw</span>
          <span className={s.input}>
            <input
              inputMode="decimal"
              placeholder="0.00"
              value={amount}
              disabled={!!step}
              onChange={(e) => setAmount(amountInput(e.target.value.replace(",", "."), amount))}
            />
            <span>USDT</span>
            <button
              type="button"
              className={s.link}
              disabled={!!step || free < MIN_MOVE}
              onClick={() => setAmount(free.toFixed(2))}
            >
              Max
            </button>
          </span>
        </label>

        <label className={s.field}>
          <span>Receive in your wallet</span>
          <select value={to} disabled={!!step} onChange={(e) => setTo(e.target.value)}>
            {FUNDING_ASSETS.map((a) => (
              <option key={assetKey(a)} value={assetKey(a)}>
                {a.symbol} on {a.chain}
              </option>
            ))}
          </select>
        </label>

        <dl className={s.lines}>
          <Line label="You receive, about" value={w ? `${w.receiveText} ${w.asset.symbol}` : "—"} />
          <Line label="At least" value={w ? `${w.leastText} ${w.asset.symbol}` : "—"} />
        </dl>
      </div>
      <div className={s.foot}>
        {note ? (
          <p className={note.ok ? s.good : s.bad} role="status">
            {note.text}
          </p>
        ) : (
          problem && !step && <p className={s.bad}>{problem}</p>
        )}
        <button
          type="button"
          className={s.cta}
          disabled={!w || !enabled || !!step}
          onClick={async () => {
            if (!w) return;
            setNote(null);
            const out = await trading.withdraw(w);
            setNote(out);
            if (out.ok) setAmount("");
          }}
        >
          {step ?? (key && !current ? "Checking the amount…" : "Withdraw")}
        </button>
      </div>
    </section>
  );
}
