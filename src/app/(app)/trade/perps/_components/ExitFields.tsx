import s from "../ticket.module.css";

/** Digits and one dot. A price may be a tiny fraction of a cent, so it takes up to ten decimals. */
export const priceInput = (next: string, old: string) => (/^\d{0,9}(\.\d{0,10})?$/.test(next) ? next : old);

const money = (n: number) =>
  `${n < 0 ? "−" : "+"}$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** The two prices, each with what it would make or lose. */
export default function ExitFields({
  tp,
  sl,
  gains,
  firstTime,
  disabled,
  onChange,
}: {
  tp: string;
  sl: string;
  gains: { tp?: number; sl?: number };
  /** The wallet will also be asked to allow ATLAS to close positions. */
  firstTime: boolean;
  disabled: boolean;
  onChange: (side: "tp" | "sl", value: string) => void;
}) {
  return (
    <div className={s.exits}>
      <div className={s.pair}>
        {(["tp", "sl"] as const).map((k) => {
          const value = k === "tp" ? tp : sl;
          return (
            <label key={k} className={s.field}>
              <span>{k === "tp" ? "Take profit" : "Stop loss"}</span>
              <span className={s.input}>
                <input
                  inputMode="decimal"
                  placeholder="Price"
                  value={value}
                  disabled={disabled}
                  onChange={(e) => onChange(k, priceInput(e.target.value.replace(",", "."), value))}
                />
              </span>
              <span className={`${s.num} ${gains[k] === undefined ? "" : gains[k]! < 0 ? s.neg : s.pos}`}>
                {gains[k] === undefined ? "Not set" : `About ${money(gains[k]!)}`}
              </span>
            </label>
          );
        })}
      </div>
      <p className={s.text}>
        ATLAS closes the whole position at the market when its price gets there, even with your browser
        closed. In a fast market you can get a worse price.
        {firstTime &&
          " The first time, your wallet also asks you to let ATLAS close positions for you. It can't open any or move your money."}
      </p>
    </div>
  );
}
