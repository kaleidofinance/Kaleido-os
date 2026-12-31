"use client";

import { useAtlasMarkets } from "@/hooks/atlas/useAtlasAccount";
import { useAtlasDetail, useAtlasTicker, useFeedStatus } from "@/hooks/atlas/useAtlasMarket";
import type { PerpProposal } from "@/lib/atlas/luca";
import type { PerpMarket } from "@/lib/atlas/marketData";
import TradeTicket from "../../perps/_components/TradeTicket";
import s from "./PerpReview.module.css";

/** The Perps form with Luca's proposal filled in, priced live. */
export default function PerpReview({
  proposal,
  onDone,
  onBack,
}: {
  proposal: PerpProposal;
  onDone: (text: string) => void;
  onBack: () => void;
}) {
  const { data, isError } = useAtlasMarkets();
  const market = data?.list.find((m) => m.id === proposal.marketId);
  return (
    <div className={s.review}>
      <div className={s.head}>
        <button type="button" onClick={onBack}>
          ← Back
        </button>
        <span>{proposal.base} perp on ATLAS</span>
      </div>
      {market ? (
        <Live market={market} proposal={proposal} onDone={onDone} />
      ) : (
        <p role="status">{isError ? "ATLAS isn't answering. Trying again…" : "Loading the market…"}</p>
      )}
    </div>
  );
}

function Live({ market, proposal, onDone }: { market: PerpMarket; proposal: PerpProposal; onDone: (text: string) => void }) {
  const status = useFeedStatus();
  const ticker = useAtlasTicker(market.id);
  const book = useAtlasDetail(market.id)?.book;
  return (
    <TradeTicket
      market={market}
      quote={ticker?.markPrice && book ? { bids: book.bids, asks: book.asks, mark: Number(ticker.markPrice) } : null}
      live={status === "live"}
      preset={proposal}
      onDone={onDone}
    />
  );
}
