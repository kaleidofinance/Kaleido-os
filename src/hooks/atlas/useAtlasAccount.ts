"use client";

import { useQuery } from "@tanstack/react-query";
import { ethers } from "ethers";
import type { SymbolInfo } from "@/lib/atlas/api.generated";
import { AtlasError, atlasClient } from "@/lib/atlas/client";
import { loadTerms } from "@/lib/atlas/enable";
import { FUNDING_ASSETS, assetKey, type FundingAsset } from "@/lib/atlas/funding";
import { PERP_MARKETS } from "@/lib/atlas/marketData";
import { NO_ACCOUNT, readAccount, type Account } from "@/lib/atlas/trade";
import { readContracts } from "@/lib/chain/multicall";
import { readTokenBalance } from "@/lib/chain/tokenBalance";

export const atlas = atlasClient();
const UNKNOWN_ACCOUNT = -12015;

const orNone = <T,>(p: Promise<T>): Promise<T | null> =>
  p.catch((e) => {
    if (e instanceof AtlasError && e.code === UNKNOWN_ACCOUNT) return null;
    throw e;
  });

export async function loadAccount(wallet: string): Promise<Account> {
  const accountAddress = wallet.toLowerCase();
  const [state, keys] = await Promise.all([
    orNone(atlas.call("atlas.getAccountState", { accountAddress })),
    orNone(atlas.call("atlas.getKeys", { accountAddress })),
  ]);
  return state ? readAccount(wallet, state, keys) : NO_ACCOUNT;
}

export const useAtlasAccount = (wallet: string | undefined) =>
  useQuery({
    queryKey: ["atlas-account", wallet?.toLowerCase()],
    enabled: !!wallet,
    refetchInterval: 6_000,
    queryFn: () => loadAccount(wallet!),
  });

/** Each listed market's own limits, by market id. */
export const useAtlasMarkets = () =>
  useQuery({
    queryKey: ["atlas-markets"],
    staleTime: 60_000,
    refetchInterval: 60_000,
    queryFn: async () => {
      const listed = new Set(PERP_MARKETS.map((m) => m.id));
      const out: Record<number, SymbolInfo> = {};
      for (const s of await atlas.call("atlas.getSymbols", { kind: "perp" }))
        if (s.marketId !== undefined && listed.has(s.marketId)) out[s.marketId] = s;
      return out;
    },
  });

export const useAtlasTerms = (enabled: boolean) =>
  useQuery({
    queryKey: ["atlas-terms"],
    enabled,
    staleTime: 10 * 60_000,
    queryFn: () =>
      loadTerms(atlas, async (url) => {
        const res = await fetch(url, { credentials: "omit", redirect: "error" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.arrayBuffer();
      }),
  });

const ERC20 = new ethers.Interface(["function balanceOf(address) view returns (uint256)"]);

export interface WalletFund {
  asset: FundingAsset;
  key: string;
  amount: number;
}
/** The coins in the wallet that can pay for a position. A chain that didn't answer is left out. */
export const useWalletFunds = (wallet: string | undefined) =>
  useQuery({
    queryKey: ["atlas-wallet-funds", wallet?.toLowerCase()],
    enabled: !!wallet,
    refetchInterval: 30_000,
    queryFn: async (): Promise<{ funds: WalletFund[]; unread: string[] }> => {
      const chains = [...new Set(FUNDING_ASSETS.map((a) => a.chainId))];
      const unread: string[] = [];
      const funds = await Promise.all(
        chains.map(async (chainId) => {
          const assets = FUNDING_ASSETS.filter((a) => a.chainId === chainId);
          const read = await readContracts(
            chainId,
            assets.map((a) => ({ target: a.address, iface: ERC20, method: "balanceOf", args: [wallet] })),
          );
          return Promise.all(
            assets.map(async (asset, i) => {
              const raw = read[i].success
                ? (read[i].value as bigint)
                : await readTokenBalance(chainId, wallet, asset.address);
              if (raw === null) unread.push(asset.chain);
              return {
                asset,
                key: assetKey(asset),
                amount: raw === null ? 0 : Number(ethers.formatUnits(raw, asset.decimals)),
              };
            }),
          );
        }),
      );
      return { funds: funds.flat().filter((f) => f.amount >= 0.01), unread: [...new Set(unread)] };
    },
  });
