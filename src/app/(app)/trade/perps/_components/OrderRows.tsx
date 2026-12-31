import { price, type PerpMarket } from "@/lib/atlas/marketData";
import type { WaitingOrder } from "@/lib/atlas/trade";
import s from "../ticket.module.css";

/** Limit orders waiting for their price, each with a way to cancel it. */
export default function OrderRows({
  orders,
  markets,
  disabled,
  onCancel,
}: {
  orders: WaitingOrder[];
  markets: PerpMarket[];
  disabled: boolean;
  onCancel: (o: WaitingOrder) => void;
}) {
  if (orders.length === 0) return null;
  return (
    <ul className={s.orders}>
      {orders.map((o) => {
        const m = markets.find((x) => x.id === o.marketId);
        const name = `${o.closing ? "Closing" : o.side === "long" ? "Long" : "Short"} ${Number(o.size)} ${m?.base ?? ""}`;
        const at = price(o.price, m?.decimals ?? 2);
        return (
          <li key={`${o.marketId}:${o.seq}`}>
            <div className={s.split}>
              <span className={o.side === "long" ? s.pos : s.neg}>{name}</span>
              <button
                type="button"
                className={s.link}
                disabled={disabled}
                aria-label={`Cancel ${name} at ${at}`}
                onClick={() => onCancel(o)}
              >
                Cancel
              </button>
            </div>
            <span className={`${s.text} ${s.num}`}>
              {o.closing ? "On offer at" : "Waiting at"} {at}
              {Number(o.filled) > 0 && `, ${Number(o.filled)} filled`}
            </span>
          </li>
        );
      })}
    </ul>
  );
}
