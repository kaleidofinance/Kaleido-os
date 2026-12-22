import { Contract, getAddress } from "ethers";
import { providerForChain } from "@/config/provider";
import { swapFeeReceiver } from "@/lib/swap/kyberswapServer";
import {
  ARGUS_CHAIN_ID,
  ARC_USDC,
  ARC_USDC_DECIMALS,
  argusEnabled,
} from "@/lib/argus/addresses";
import { readArgusLaunch, readArgusPoolState, type ArgusLaunch } from "@/lib/argus/launch";
import { quoteArgusSwap } from "@/lib/argus/quoter";
import { buildArgusSwapTx } from "@/lib/argus/swap";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Server-built plan for an Argus-launchpad trade (direct Uniswap v4).
 *
 * Server-side because it (a) reads the launch + pool over RPC, (b) applies the
 * Kaleido fee whose receiver (`SWAP_FEE_RECEIVER`) is a SERVER-only env, and
 * (c) builds the UniversalRouter calldata. buildIntents (client) calls this via
 * the injected `argusPlan` dep and assembles the signable steps.
 *
 * Both sides take the fee INSIDE the one swap transaction, aggregator-style — never
 * as a step of its own. BUY (quote → launch token): a PERMIT2_TRANSFER_FROM command
 * pulls the fee from the quote input ahead of the V4_SWAP. SELL (launch token →
 * quote): the quote only exists after the swap, so TAKE_PORTION takes it from the
 * output. Supports any launch quote asset (USDC, EURC, cirBTC, XAUM, ARGUS, or
 * Portal #9 basket tokens directly). Inert unless ARGUS_ENABLED.
 */

/** Kaleido's fee on an Argus trade, in bps (0.2%). */
const KALEIDO_FEE_BPS = 20;

const ERC20 = ["function decimals() view returns (uint8)", "function symbol() view returns (string)"];

export async function POST(req: Request) {
  if (!argusEnabled()) return Response.json({ argus: false, reason: "disabled" });
  let body: { tokenIn?: string; tokenOut?: string; amountInRaw?: string; slippageBps?: number };
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "bad body" }, { status: 400 });
  }
  const { tokenIn, tokenOut, amountInRaw, slippageBps } = body;
  if (!tokenIn || !tokenOut || !amountInRaw) {
    return Response.json({ error: "tokenIn, tokenOut, amountInRaw required" }, { status: 400 });
  }

  let inAddr: string;
  let outAddr: string;
  try {
    inAddr = getAddress(tokenIn);
    outAddr = getAddress(tokenOut);
  } catch {
    return Response.json({ error: "invalid token address" }, { status: 400 });
  }
  if (inAddr.toLowerCase() === outAddr.toLowerCase()) {
    return Response.json({ argus: false, reason: "identical tokens" });
  }

  let amountIn: bigint;
  try {
    amountIn = BigInt(amountInRaw);
  } catch {
    return Response.json({ error: "amountInRaw not an integer" }, { status: 400 });
  }
  if (amountIn <= 0n) return Response.json({ error: "amountInRaw must be positive" }, { status: 400 });

  // Identify whether this pair is a buy (quote -> launch) or sell (launch -> quote).
  // Try tokenOut as the launch token first (buy), then tokenIn (sell).
  let launch: ArgusLaunch | null = await readArgusLaunch(outAddr);
  let side: "buy" | "sell" = "buy";
  let counterToken = inAddr;
  if (!launch) {
    launch = await readArgusLaunch(inAddr);
    side = "sell";
    counterToken = outAddr;
  }
  if (!launch) return Response.json({ argus: false, reason: "not an Argus launch" });

  const usdc = ARC_USDC.toLowerCase();
  if (counterToken.toLowerCase() !== launch.quoteAsset.toLowerCase()) {
    if (launch.isBasketQuote && counterToken.toLowerCase() === usdc) {
      return Response.json({
        argus: true,
        blocked: true,
        reason:
          "This Portal #9 launch uses a basket quote — trade directly with the basket token (ArgusV6Zap routing is not yet enabled).",
      });
    }
    return Response.json({ argus: false, reason: "counter-asset does not match launch quote" });
  }

  const state = await readArgusPoolState(launch);
  if (!state) return Response.json({ argus: false, reason: "pool state unavailable" });

  const provider = providerForChain(ARGUS_CHAIN_ID);
  if (!provider) return Response.json({ error: "no provider" }, { status: 503 });

  let tokenDecimals = 18;
  let tokenSymbol = launch.token.slice(0, 6) + "…";
  let quoteDecimals = ARC_USDC_DECIMALS;
  let quoteSymbol = "USDC";

  const isUsdcQuote = launch.quoteAsset.toLowerCase() === usdc;
  try {
    const erc = new Contract(launch.token, ERC20, provider);
    const reads: Promise<unknown>[] = [erc.decimals(), erc.symbol()];
    if (!isUsdcQuote) {
      const qErc = new Contract(launch.quoteAsset, ERC20, provider);
      reads.push(qErc.decimals(), qErc.symbol());
    }
    const res = await Promise.all(reads);
    tokenDecimals = Number(res[0]);
    tokenSymbol = String(res[1]);
    if (!isUsdcQuote) {
      quoteDecimals = Number(res[2]);
      quoteSymbol = String(res[3]);
    }
  } catch {
    /* keep the fallbacks — the swap still works, the row is just less pretty */
  }
  const tokenInfo = { address: launch.token, symbol: tokenSymbol, decimals: tokenDecimals };
  const quoteInfo = { address: launch.quoteAsset, symbol: quoteSymbol, decimals: quoteDecimals };
  const feeReceiver = swapFeeReceiver() ?? null;
  const feeBps = feeReceiver ? KALEIDO_FEE_BPS : 0;
  const slip = BigInt(Math.max(1, Math.min(slippageBps ?? 200, 5000)));

  if (side === "buy") {
    const feeAmount = (amountIn * BigInt(feeBps)) / 10_000n;
    const swapAmount = amountIn - feeAmount;
    if (swapAmount <= 0n) return Response.json({ error: "amount too small after fee" }, { status: 400 });

    const quote = quoteArgusSwap({
      launch, state, side: "buy", amountInRaw: swapAmount, tokenDecimals, quoteDecimals,
    });
    if (!quote || !(quote.amountOut > 0)) return Response.json({ argus: false, reason: "no quote (illiquid or read error)" });
    if (quote.snipeBlocked) return Response.json({ argus: true, blocked: true, reason: `opening surcharge active (${state.snipeBps}bps) — trading is blocked for the first seconds of the launch` });
    if (quote.exhaustsRange) return Response.json({ argus: true, blocked: true, reason: "trade too large for this pool's single-range liquidity — try a smaller size" });

    const outRaw = BigInt(Math.floor(quote.amountOut * 10 ** tokenDecimals));
    const amountOutMinimum = (outRaw * (10_000n - slip)) / 10_000n;
    if (amountOutMinimum <= 0n) return Response.json({ error: "min-out is zero" }, { status: 400 });

    const swap = buildArgusSwapTx({
      launch, side: "buy", amountInRaw: swapAmount, amountOutMinimum,
      ...(feeReceiver && feeAmount > 0n ? { inputFee: { receiver: feeReceiver, amountRaw: feeAmount } } : {}),
    });
    if (!swap) return Response.json({ error: "swap build failed" }, { status: 500 });

    return Response.json({
      argus: true, blocked: false, side: "buy",
      tokenOut: tokenInfo,
      fee: { receiver: feeReceiver, amountRaw: feeAmount.toString(), bps: feeBps, inSwap: true },
      swapAmountRaw: swapAmount.toString(),
      totalInRaw: amountIn.toString(),
      to: swap.to, data: swap.data, value: swap.value.toString(), hook: launch.hook,
      amountOut: quote.amountOut,
      amountOutMinimum: amountOutMinimum.toString(),
      priceImpactBps: quote.priceImpactBps, totalCostBps: quote.totalCostBps,
    });
  }

  // SELL: input is the launch token, output is the launch quote asset.
  const quote = quoteArgusSwap({
    launch, state, side: "sell", amountInRaw: amountIn, tokenDecimals, quoteDecimals,
  });
  if (!quote || !(quote.amountOut > 0)) return Response.json({ argus: false, reason: "no quote (illiquid or read error)" });
  if (quote.snipeBlocked) return Response.json({ argus: true, blocked: true, reason: `opening surcharge active (${state.snipeBps}bps) — trading is blocked for the first seconds of the launch` });
  if (quote.exhaustsRange) return Response.json({ argus: true, blocked: true, reason: "trade too large for this pool's single-range liquidity — try a smaller size" });

  const totalOutRaw = BigInt(Math.floor(quote.amountOut * 10 ** quoteDecimals));
  const totalMinOut = (totalOutRaw * (10_000n - slip)) / 10_000n;
  if (totalMinOut <= 0n) return Response.json({ error: "min-out is zero" }, { status: 400 });

  const swap = buildArgusSwapTx({
    launch, side: "sell", amountInRaw: amountIn, amountOutMinimum: totalMinOut,
    fee: feeReceiver ? { receiver: feeReceiver, bps: feeBps } : undefined,
  });
  if (!swap) return Response.json({ error: "swap build failed" }, { status: 500 });

  const feeAmountQuote = (totalOutRaw * BigInt(feeBps)) / 10_000n;
  const userMinOut = (totalMinOut * BigInt(10_000 - feeBps)) / 10_000n;
  const userAmountOut = (quote.amountOut * (10_000 - feeBps)) / 10_000;

  return Response.json({
    argus: true, blocked: false, side: "sell",
    tokenIn: tokenInfo,
    tokenOut: quoteInfo,
    fee: { receiver: feeReceiver, amountRaw: feeAmountQuote.toString(), bps: feeBps },
    swapAmountRaw: amountIn.toString(),
    to: swap.to, data: swap.data, value: swap.value.toString(), hook: launch.hook,
    amountOut: userAmountOut,
    amountOutMinimum: userMinOut.toString(),
    priceImpactBps: quote.priceImpactBps, totalCostBps: quote.totalCostBps,
  });
}
