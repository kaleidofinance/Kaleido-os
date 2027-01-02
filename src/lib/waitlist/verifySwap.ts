import { ethers } from "ethers";

import { ARGUS_V4 } from "@/lib/argus/addresses";
import { getContracts, NATIVE_SENTINEL } from "@/constants/registry";
import { chainTokenByAddress } from "@/constants/tokens";
import { isKnownElysiumLaunchRouter } from "@/lib/elysium/addresses";
import { ARC_NATIVE_USDC_LOG } from "@/lib/points/netFlow";
import {
  decodeTransferLog,
  userOpSenders,
  type RawLog,
  type TransferLog,
} from "@/lib/points/swapCollector";
import { isKnownFlyTradeRouter } from "@/lib/swap/flytrade";
import { isKnownSwapRouter, nativeSwapErc20 } from "@/lib/swap/kyberswap";
import { isKnownLifiSwapRouter } from "@/lib/swap/lifi";
import { isKnownZeroxRouter } from "@/lib/swap/zerox";
import { isSynthraRouter } from "@/lib/swap/synthra";
import { isKnownTowerRouter } from "@/lib/swap/tower";

/**
 * The volume tasks' Verify button: is this transaction a Kaleido swap by this
 * wallet, and what was it worth?
 *
 * The points-swap indexer finds swaps on Arc that pay our fee wallet or cross our
 * own pools. A swap on another chain, or one routed through Fly, LI.FI, Synthra
 * or Tower, leaves neither trace, so its volume never counted. Here the user names
 * the transaction and everything else is read from the chain.
 *
 * Pure apart from the injected price lookup, so every rule is testable by hand.
 */

/** Mainnets Kaleido swaps on. Testnet volume never counts. */
export const VERIFY_SWAP_CHAINS = [5042, 56, 4663, 99901] as const;

/** The volume tasks launched on this day; older swaps do not count. */
export const VERIFY_SWAPS_SINCE = Date.UTC(2026, 8, 23) / 1000;

const ARC = 5042;
/** LI.FI's bridge event. Its contract both swaps and bridges. */
const LIFI_BRIDGE_TOPIC = ethers.id(
  "LiFiTransferStarted((bytes32,string,string,address,address,address,uint256,uint256,bool,bool))",
);
/** Wrapped-native unwrap: how a swap into the native coin shows in a receipt. */
const WITHDRAWAL_TOPIC = ethers.id("Withdrawal(address,uint256)");
/** Our tag in KyberSwap's client data, as it appears in calldata. */
const KALEIDO_TAG = Buffer.from("kaleido").toString("hex");

const norm = (a: string | null | undefined) => (a ?? "").toLowerCase();

type Router = "kyberswap" | "lifi" | "zerox" | "kaleido" | "partner";

function routerOf(chainId: number, address: string): Router | null {
  if (!address) return null;
  if (isKnownSwapRouter(chainId, address)) return "kyberswap";
  if (isKnownLifiSwapRouter(chainId, address)) return "lifi";
  if (isKnownZeroxRouter(chainId, address)) return "zerox";
  if (norm(getContracts(chainId).v3Router) === norm(address))
    return "kaleido";
  if (
    isKnownFlyTradeRouter(chainId, address) ||
    isSynthraRouter(chainId, address) ||
    isKnownTowerRouter(chainId, address) ||
    isKnownElysiumLaunchRouter(chainId, address) ||
    (chainId === ARC && norm(ARGUS_V4.universalRouter) === norm(address))
  )
    return "partner";
  return null;
}

export interface SwapTxFacts {
  chainId: number;
  from: string;
  to: string | null;
  data: string;
  value: bigint;
  status: number | null;
  logs: readonly RawLog[];
}

export type SwapVerdict =
  | {
      ok: true;
      usd: number;
      venue: "aggregator" | "argus" | "native-pool" | "other";
      feePaid: boolean;
    }
  | { ok: false; reason: string };

type Leg = { symbol: string | null; amount: number };

/** What each token did to the wallet's balance: positive received, negative sent. */
function walletLegs(tx: SwapTxFacts, wallet: string, transfers: TransferLog[]): Leg[] {
  const net = new Map<string, bigint>();
  const add = (token: string, v: bigint) => net.set(token, (net.get(token) ?? 0n) + v);
  for (const t of transfers) {
    if (t.from === t.to) continue;
    if (t.from === wallet) add(t.token, -t.value);
    if (t.to === wallet) add(t.token, t.value);
  }
  const native = NATIVE_SENTINEL.dex.toLowerCase();
  if (norm(tx.from) === wallet && norm(tx.to) !== wallet && tx.value > 0n)
    add(native, -tx.value);

  const legs: Leg[] = [];
  /* Arc's dollar has three faces for one movement (the 0x3600 ERC-20, the native
     log and tx.value). Take the largest rather than adding them together. */
  let arcUsd = 0;
  for (const [token, raw] of net) {
    if (raw === 0n) continue;
    const mirror = nativeSwapErc20(tx.chainId, token);
    if (tx.chainId === ARC && (mirror || token === ARC_NATIVE_USDC_LOG || token === native)) {
      const n = Number(raw) / 10 ** (mirror ? mirror.decimals : 18);
      if (Math.abs(n) > Math.abs(arcUsd)) arcUsd = n;
      continue;
    }
    const known = chainTokenByAddress(tx.chainId, token);
    legs.push(
      known
        ? { symbol: known.symbol, amount: Number(raw) / 10 ** known.decimals }
        : { symbol: null, amount: raw > 0n ? 1 : -1 },
    );
  }
  if (arcUsd !== 0) legs.push({ symbol: "USDC", amount: arcUsd });
  return legs;
}

/**
 * Decide one transaction. The value is what the wallet's own balances did, net of
 * refunds, priced only for tokens in our registry. When both sides can be priced
 * the smaller one counts, so a lopsided trade cannot inflate the total.
 */
export async function judgeSwap(
  tx: SwapTxFacts,
  walletAddress: string,
  feeReceiver: string | undefined,
  priceUsd: (symbol: string) => Promise<number | null>,
  /** Whether LI.FI has this transaction under our integrator name. LI.FI keeps
   *  that on its side and leaves no mark in the transaction. Throws if LI.FI
   *  cannot be reached, so an outage is never read as "not ours". */
  lifiIsOurs: () => Promise<boolean>,
): Promise<SwapVerdict> {
  const wallet = norm(walletAddress);
  if (tx.status !== 1) return { ok: false, reason: "transaction failed" };

  const signers = [tx.from, tx.to, ...userOpSenders(tx.logs)].map(norm);
  if (!signers.includes(wallet))
    return { ok: false, reason: "sent by a different wallet" };

  const transfers = tx.logs
    .map((l) => decodeTransferLog(l))
    .filter((t): t is TransferLog => t !== null);

  /* Bundled trades call the user's own account, so the router is then the
     contract the wallet's tokens went to. */
  const router = [norm(tx.to), ...transfers.filter((t) => t.from === wallet).map((t) => t.to)]
    .map((a) => routerOf(tx.chainId, a))
    .find((r) => r !== null);
  if (!router) return { ok: false, reason: "not a Kaleido swap" };
  if (tx.logs.some((l) => norm(l.topics[0]) === LIFI_BRIDGE_TOPIC))
    return { ok: false, reason: "this is a bridge, not a swap" };

  const receiver = norm(feeReceiver);
  const feePaid = !!receiver && transfers.some((t) => t.to === receiver && t.value > 0n);
  if (!feePaid) {
    const ours =
      router === "kyberswap"
        ? norm(tx.data).includes(KALEIDO_TAG)
        : router === "lifi"
          ? await lifiIsOurs()
          : router === "zerox"
            ? false /* shared by every 0x app: only our fee marks it as ours */
            : true;
    if (!ours) return { ok: false, reason: "not made through Kaleido" };
  }

  const legs = walletLegs(tx, wallet, transfers);
  const sent = legs.filter((l) => l.amount < 0);
  const received = legs.filter((l) => l.amount > 0);
  const unwrapped = tx.logs.some((l) => norm(l.topics[0]) === WITHDRAWAL_TOPIC);
  if (sent.length === 0 || (received.length === 0 && !unwrapped))
    return { ok: false, reason: "no swap found in this transaction" };

  const value = async (side: Leg[]): Promise<number | null> => {
    let total = 0;
    for (const l of side) {
      const p = l.symbol ? await priceUsd(l.symbol) : null;
      if (p !== null && p > 0) total += Math.abs(l.amount) * p;
    }
    return total > 0 ? total : null;
  };
  const [inUsd, outUsd] = [await value(sent), await value(received)];
  const usd =
    inUsd !== null && outUsd !== null ? Math.min(inUsd, outUsd) : (inUsd ?? outUsd);
  if (usd === null || !Number.isFinite(usd))
    return { ok: false, reason: "couldn't price these tokens" };

  return {
    ok: true,
    usd,
    venue: router === "kaleido" ? "native-pool" : router === "partner" ? "other" : "aggregator",
    feePaid,
  };
}
