"use client";

/**
 * Tells a wallet what happened on ATLAS without it: a liquidation, a take profit or
 * stop loss, or a waiting limit order that filled. Reads the account's own fills while a tab is visible,
 * and remembers the newest one seen per wallet, so what happened while the app
 * was closed is reported on the next visit. Only for wallets shown ATLAS.
 */
import { useEffect } from "react";
import { useAtlasAccess } from "@/hooks/atlas/useAtlasAccess";
import { useWalletV2 } from "@/hooks/v2/useWalletV2";
import { AtlasError, atlasClient } from "@/lib/atlas/client";
import { newPerpEvents } from "@/lib/notifications/activity";
import { sendPerpsEventNotification } from "@/lib/notifications/emit";
import { visibleInterval } from "@/lib/visibleInterval";

const POLL_MS = 60_000;
/** ATLAS has never heard of this wallet: it has no fills yet. */
const UNKNOWN_ACCOUNT = -12015;
const key = (wallet: string) => `kaleido_atlas_fills:${wallet.toLowerCase()}`;

function loadSeen(k: string): number | null {
  try {
    const v = Number(localStorage.getItem(k) ?? NaN);
    return Number.isFinite(v) ? v : null;
  } catch {
    return null;
  }
}

export default function useAtlasEvents(): void {
  const { address } = useWalletV2();
  const allowed = useAtlasAccess(address);

  useEffect(() => {
    if (!address || !allowed) return;
    const atlas = atlasClient();
    const k = key(address);
    let cancelled = false;

    const check = async () => {
      try {
        const { rows } = await atlas
          .call("atlas.getFills", { accountAddress: address.toLowerCase(), limit: 100 })
          .catch((e) => {
            if (e instanceof AtlasError && e.code === UNKNOWN_ACCOUNT) return { rows: [] };
            throw e;
          });
        if (cancelled) return;
        const { events, next } = newPerpEvents(rows, loadSeen(k));
        if (events.length > 0) {
          const symbols = await atlas.call("atlas.getSymbols", { kind: "perp" });
          if (cancelled) return;
          for (const e of events)
            sendPerpsEventNotification(
              e.kind,
              symbols.find((m) => m.marketId === e.marketId)?.baseAsset ?? "perps",
            );
        }
        localStorage.setItem(k, String(next));
      } catch {
        /* ATLAS unreachable or storage blocked: look again next time */
      }
    };

    void check();
    const stop = visibleInterval(() => void check(), POLL_MS);
    return () => {
      cancelled = true;
      stop();
    };
  }, [address, allowed]);
}
