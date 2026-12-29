"use client";

import { useAtlasAccess } from "@/hooks/atlas/useAtlasAccess";
import { useConnectWallet } from "@/hooks/v2/useChainAction";
import { useWalletV2 } from "@/hooks/v2/useWalletV2";
import PerpsMarkets from "./_components/PerpsMarkets";
import s from "./perps.module.css";

export default function PerpsPage() {
  const { address, isConnected } = useWalletV2();
  const connect = useConnectWallet();
  const allowed = useAtlasAccess(address);

  if (allowed) return <PerpsMarkets />;
  return (
    <div className={s.gate}>
      {!isConnected ? (
        <>
          <p>Connect your wallet to open Perps.</p>
          <button type="button" className={s.connect} onClick={() => connect()}>
            Connect wallet
          </button>
        </>
      ) : allowed === undefined ? (
        <p>Checking your wallet…</p>
      ) : (
        <p>Perps isn&apos;t available for this wallet.</p>
      )}
    </div>
  );
}
