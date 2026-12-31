"use client";

import { useQuery } from "@tanstack/react-query";
import { ethers } from "ethers";
import { atlas, loadAccount } from "@/lib/atlas/account";
import type { Ticker } from "@/lib/atlas/api.generated";
import { loadTerms } from "@/lib/atlas/enable";
import { FUNDING_ASSETS, assetKey, type FundingAsset } from "@/lib/atlas/funding";
import { loadMarkets } from "@/lib/atlas/luca";
import { readContracts } from "@/lib/chain/multicall";
import { readTokenBalance } from "@/lib/chain/tokenBalance";

export { atlas, loadAccount };

export const useAtlasAccount = (wallet: string | undefined) =>
  useQuery({
    queryKey: ["atlas-account", wallet?.toLowerCase()],
    enabled: !!wallet,
    refetchInterval: 6_000,
    queryFn: () => loadAccount(wallet!),
  });

/** Every perp ATLAS lists, with each one's own limits by market id. */
export const useAtlasMarkets = () =>
  useQuery({
    queryKey: ["atlas-markets"],
    staleTime: 60_000,
    refetchInterval: 60_000,
    queryFn: loadMarkets,
  });

/** Prices for the market list: one request for all of them, repeated while it is open. */
export const useAtlasPrices = (open: boolean) =>
  useQuery({
    queryKey: ["atlas-prices"],
    refetchInterval: open ? 4_000 : false,
    queryFn: async () => {
      const out: Record<number, Ticker> = {};
      for (const t of await atlas.call("atlas.getTickers", {})) if (t.marketId !== undefined) out[t.marketId] = t;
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
