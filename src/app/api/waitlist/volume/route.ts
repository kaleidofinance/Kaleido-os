import { verifyWalletSignature } from "@/lib/auth/verifyWalletSignature";
import { providerForChain } from "@/config/provider";
import { lifiTxIsOurs } from "@/lib/bridge/lifiServer";
import { getPrices } from "@/lib/points/prices";
import { recordSwapVolume } from "@/lib/points/swapLedger";
import { supabaseAdmin, isAdminConfigured } from "@/lib/supabase/serverClient";
import { swapFeeReceiver } from "@/lib/swap/kyberswapServer";
import {
  VERIFY_SWAPS_SINCE,
  VERIFY_SWAP_CHAINS,
  judgeSwap,
} from "@/lib/waitlist/verifySwap";
import {
  MAX_VERIFY_TXS,
  verifyVolumeMessage,
  type VerifyResult,
} from "@/lib/waitlist/verifyVolume";

/**
 * POST /api/waitlist/volume — the Verify button on the swap-volume tasks.
 *
 * Takes transaction hashes, proves each one on chain (see lib/waitlist/verifySwap)
 * and writes it to the volume ledger the tasks already read. The ledger is keyed
 * on chain + hash, so a swap counts once however often it is submitted, and for
 * one wallet only. Task points follow from the ledger through the reward refresh
 * that runs every minute; nothing here writes points.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const HASH = /^0x[0-9a-fA-F]{64}$/;

/** Dollars at par, so a price feed outage cannot refuse a stablecoin swap. */
const DOLLARS = new Set(["USDC", "USDT", "USDG", "USD1", "DAI", "WUSDC"]);

const priceUsd = async (symbol: string): Promise<number | null> =>
  DOLLARS.has(symbol)
    ? 1
    : ((await getPrices([symbol])).get(symbol)?.usd ?? null);

const within = <T>(p: Promise<T>, ms = 12_000): Promise<T> =>
  Promise.race([
    p,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error("timeout")), ms)),
  ]);

async function check(hash: string, hint: number | undefined, wallet: string): Promise<VerifyResult> {
  const admin = supabaseAdmin!;
  const { data: seen, error } = await admin
    .from("swap_volume")
    .select("wallet, usd_value")
    .eq("tx_hash", hash)
    .limit(1);
  if (error) return { hash, status: "retry", reason: "couldn't read your volume" };
  if (seen?.[0])
    return seen[0].wallet === wallet
      ? { hash, status: "already", usd: Number(seen[0].usd_value) }
      : { hash, status: "rejected", reason: "sent by a different wallet" };

  const chains = [...VERIFY_SWAP_CHAINS].sort(
    (a, b) => Number(b === hint) - Number(a === hint),
  );
  let unread = false;
  for (const chainId of chains) {
    const rpc = providerForChain(chainId);
    if (!rpc) continue;
    try {
      const tx = await within(rpc.getTransaction(hash));
      if (!tx) continue;
      const receipt = await within(rpc.getTransactionReceipt(hash));
      if (!receipt) return { hash, status: "retry", reason: "not confirmed yet" };
      const block = await within(rpc.getBlock(receipt.blockNumber));
      if (!block) return { hash, status: "retry", reason: "couldn't read the chain" };
      if (block.timestamp < VERIFY_SWAPS_SINCE)
        return { hash, status: "rejected", reason: "made before the volume tasks started" };

      const verdict = await judgeSwap(
        {
          chainId,
          from: tx.from,
          to: tx.to,
          data: tx.data,
          value: tx.value,
          status: receipt.status,
          logs: receipt.logs,
        },
        wallet,
        swapFeeReceiver(),
        priceUsd,
        () => lifiTxIsOurs(hash, chainId),
      );
      if (!verdict.ok) return { hash, status: "rejected", reason: verdict.reason };

      const stored = await recordSwapVolume({
        chainId,
        txHash: hash,
        wallet,
        usdValue: verdict.usd,
        venue: verdict.venue,
        feePaid: verdict.feePaid,
        occurredAt: new Date(block.timestamp * 1000).toISOString(),
      });
      return stored
        ? { hash, status: "counted", usd: verdict.usd }
        : { hash, status: "retry", reason: "couldn't save it" };
    } catch {
      unread = true;
    }
  }
  return unread
    ? { hash, status: "retry", reason: "couldn't read the chain" }
    : { hash, status: "rejected", reason: "transaction not found" };
}

export async function POST(req: Request) {
  if (!isAdminConfigured || !supabaseAdmin)
    return Response.json({ error: "unconfigured" }, { status: 503 });

  let body: { address?: unknown; signature?: unknown; txs?: unknown };
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "bad body" }, { status: 400 });
  }
  const { address, signature, txs } = body;
  if (
    typeof address !== "string" ||
    !ADDRESS.test(address) ||
    typeof signature !== "string" ||
    !Array.isArray(txs) ||
    txs.length === 0 ||
    txs.length > MAX_VERIFY_TXS
  )
    return Response.json({ error: "bad input" }, { status: 400 });

  const wanted = new Map<string, number | undefined>();
  for (const t of txs as { hash?: unknown; chainId?: unknown }[]) {
    if (typeof t?.hash !== "string" || !HASH.test(t.hash))
      return Response.json({ error: "bad transaction hash" }, { status: 400 });
    wanted.set(t.hash.toLowerCase(), typeof t.chainId === "number" ? t.chainId : undefined);
  }

  if (!(await verifyWalletSignature(address, verifyVolumeMessage(address), signature)))
    return Response.json({ error: "signature mismatch" }, { status: 401 });

  const wallet = address.toLowerCase();
  const { data: row, error } = await supabaseAdmin
    .from("waitlist")
    .select("wallet")
    .eq("wallet", wallet)
    .maybeSingle();
  if (error) return Response.json({ error: "try again shortly" }, { status: 503 });
  if (!row) return Response.json({ error: "not registered" }, { status: 404 });

  const queue = [...wanted];
  const results: VerifyResult[] = [];
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (let next = queue.shift(); next; next = queue.shift())
        results.push(await check(next[0], next[1], wallet));
    }),
  );
  return Response.json({ ok: true, results });
}
