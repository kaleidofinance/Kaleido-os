import { ethers } from "ethers";
import { getBridgeExecution, resolveChain } from "@/lib/ai/bridgeQuotes";
import { chainTokenBySymbol } from "@/constants/tokens";
import {
  CCTP_ENABLED,
  buildCctpBurnRoute,
  isCctpCorridor,
  isKnownCctpTarget,
} from "@/lib/bridge/cctp";
import { resolveCctpFastFee } from "@/lib/bridge/cctpFast";
import { getSynthraExternalExecution } from "@/lib/swap/synthra";
import { isKnownSynthraExternalSpender } from "@/lib/swap/synthraExternalSpenders";
import {
  ZERO_AUTOBRIDGE_ABI,
  ZERO_CHAIN_ID,
  ZERO_SOURCE_BY_ID,
  ZRO_OFT_ABI,
  ZRO_OFT_ADDRESS,
  buildZeroSendParam,
  getZeroAutoBridgeAddress,
} from "@/lib/bridge/zero";
import type {
  BridgeRoute,
  BridgeRouteAlternative,
  BridgeRouteRequest,
} from "@/lib/v2/intents/build";

/**
 * The bridge resolver: a corridor in, a signable source-chain transaction out.
 *
 * This is the trusted origin of a `bridge` Intent's `to`, `data` and `value`.
 * A bridge transaction goes to a portal or an aggregator router, never to the
 * diamond, so LibAgentPermission.enforce() never runs and the auditor's
 * per-action USD cap is the only on-chain-shaped bound. That is exactly why
 * these three fields must come from here — a canonical constant or a provider
 * quote — and never from the model, and why `isKnownBridgeAddress` below lets
 * the auditor re-check a canonical `to` against the same table it was built
 * from.
 *
 * Two kinds of route:
 *
 *   CANONICAL — a fixed L1StandardBridge deposit, encoded here with no network
 *   call at all. Deterministic, so both the browser and the server produce the
 *   same bytes, and the landing page's static trace can build a real one. Native
 *   currency only, and that is a fact about the corridor rather than a policy of
 *   ours: `depositERC20To` credits the OptimismMintableERC20 that the factory
 *   paired with the L1 token, and our testnet mocks are independent deployments
 *   with no such pairing — a deposit would burn tokens into a representation
 *   nobody can mint. So an ERC20 skips this branch entirely and asks the
 *   aggregator, which refuses an unrouted corridor by name instead of routing
 *   it into a hole.
 *
 *   AGGREGATOR — LI.FI's own executable calldata, for corridors with no
 *   canonical portal. Native and ERC20 both. The aggregators do not index the
 *   testnets (measured: all five 4xx), so this path is effectively mainnet-only
 *   and lights up when a mainnet deployment lands.
 *
 * AN ERC20 LEG IS TWO SIGNATURES: an approve to the provider's router, then the
 * router's own calldata. That router is not one of ours, so the approve auditor
 * — which otherwise trusts only Kaleido contracts as spenders — had to be taught
 * about it. `isKnownBridgeSpender` below is that seam, and it is deliberately
 * ONE FIXED ADDRESS rather than "whatever the provider names": a spender is the
 * one field where being wrong survives the transaction, because an allowance is
 * a storage write that never consults the address it empowers. Everything the
 * provider says about the ERC20 leg is cross-checked before it can become a
 * plan — see the four checks in the aggregator branch.
 *
 * Isomorphic on purpose: useLocalPlanner (browser) and serverPlanDeps (route
 * handler) both call it, so it imports nothing server-only — ethers, the chain
 * registry via bridgeQuotes, and global fetch inside getBridgeExecution.
 */

const L1_STANDARD_BRIDGE_ABI = [
  "function depositETHTo(address _to, uint32 _minGasLimit, bytes _extraData) payable",
];

/**
 * Canonical native corridors: source chain id → destination chain id → the L1
 * bridge to deposit through.
 *
 * The one entry is verified: Base Sepolia's L1StandardBridge, deployed on
 * Ethereum Sepolia (11155111 → 84532). `depositETHTo` credits the given L2
 * recipient with the attached `value`.
 */
const CANONICAL_CORRIDORS: Record<
  number,
  Record<number, { l1Bridge: string }>
> = {
  11155111: {
    84532: { l1Bridge: "0xfd0Bf71F60660E2f608ed56e1659C450eB113120" },
  },
};

/** L2 gas the deposit buys for its credit; the portal fixes the price on L1. */
const CANONICAL_MIN_GAS_LIMIT = 200000;

/**
 * The transaction's own gasLimit floor. The OP portal burns gas in a
 * `gasleft()` loop, so estimateGas underruns and the deposit reverts out of
 * gas — the deposit-direction lesson recorded from the Abstract bridge work.
 * A fixed floor is the reliable fix.
 */
const CANONICAL_TX_GAS_LIMIT = "1000000";

/**
 * Whether an address is a canonical bridge the resolver would itself produce on
 * this chain. The auditor calls this to re-check a `canonical`-provider bridge's
 * `to` against the very table it was built from — defence in depth for the one
 * provider whose target is a fixed constant. An aggregator `to` is dynamic and
 * cannot be allow-listed this way; the USD cap bounds it instead.
 */
export function isKnownBridgeAddress(
  fromChainId: number,
  address: string,
): boolean {
  if (!address) return false;
  const lower = address.toLowerCase();
  if (lower === ZRO_OFT_ADDRESS.toLowerCase()) return true;
  const zeroAb = getZeroAutoBridgeAddress(fromChainId);
  if (zeroAb && zeroAb.toLowerCase() === lower) return true;
  const orbit = ORBIT_CORRIDORS[fromChainId];
  if (
    orbit &&
    Object.values(orbit).some((c) => c.inbox.toLowerCase() === lower)
  )
    return true;
  const corridors = CANONICAL_CORRIDORS[fromChainId];
  if (!corridors) return false;
  return Object.values(corridors).some(
    (c) => c.l1Bridge.toLowerCase() === lower,
  );
}

/**
 * Arbitrum Orbit native corridors: parent chain → child chain → the rollup's
 * Inbox. `depositEth()` (selector 0x439370b1, payable, no args) credits
 * `msg.sender` on the child with the attached value — for an EOA there is no
 * address aliasing, so the signer receives it.
 *
 * One entry, verified 2026-11-09: Elysium (99901) settles to HyperEVM (999);
 * its Inbox `0xce59…2cff` carries 2,242 bytes on 999 and is the same address
 * Kalos's bridge (kalos-bridge-core.js ELYSIUM_BRIDGE.inbox) deposits through.
 *
 * Used only as a FALLBACK for native HYPE when no aggregator quotes the
 * corridor, and never for a third-party recipient (depositEth has no `to`).
 * The reverse leg (99901→999 via ArbSys.withdrawEth) needs a ~6-day challenge
 * window and a later Outbox claim, so it is deliberately not built here — the
 * aggregator's 1-second fill is the only Elysium→HyperEVM route offered.
 */
const ORBIT_CORRIDORS: Record<number, Record<number, { inbox: string }>> = {
  999: {
    99901: { inbox: "0xce59f8B65ad41C9DAE4c07A0571a39824bD92cff" },
  },
};

/** `Inbox.depositEth()` — no arguments, so the calldata is the bare selector. */
export const ORBIT_DEPOSIT_ETH_DATA = "0x439370b1";

/** Whether a canonical-provider bridge step is an Orbit `depositEth` (no recipient argument). */
export function isOrbitDeposit(
  fromChainId: number,
  to: string,
  data: string,
): boolean {
  const orbit = ORBIT_CORRIDORS[fromChainId];
  return (
    !!orbit &&
    (data || "").toLowerCase() === ORBIT_DEPOSIT_ETH_DATA &&
    Object.values(orbit).some(
      (c) => c.inbox.toLowerCase() === (to || "").toLowerCase(),
    )
  );
}

/**
 * The LI.FI diamond — the contract its quotes name as `estimate.approvalAddress`
 * and call as `transactionRequest.to`.
 *
 * Measured rather than looked up: quotes for 1→10 DAI, 1→137 USDC, 137→1 USDC
 * and 42161→8453 USDC, routed by four different underlying bridges (across,
 * mayanFastMCTP, polymerStandard), all returned this one address for BOTH
 * fields. LI.FI deploys its diamond deterministically at the same address on
 * every EVM chain it supports, which is why this is a flat constant and not a
 * per-chain table — inventing per-chain entries would be recording a guess as
 * data, and a wrong entry here fails closed anyway.
 */
const LIFI_DIAMOND = "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE";

/**
 * LI.FI’s executor on Arc, where the deterministic diamond above is NOT
 * deployed — measured: eth_getCode at 0x1231… on Arc mainnet returns 0x, while
 * this address carries code. LI.FI names it as BOTH `transactionRequest.to` and
 * `estimate.approvalAddress` for every Arc-source quote, verified stable across
 * destinations, amounts and tools and always with `to === approvalAddress`, so an
 * Arc→X token bridge routes through it rather than the diamond. Whitelisted under
 * the same USD-cap bound as the diamond; the only difference is that this one is
 * Arc-specific rather than the chain-blind constant.
 */
const LIFI_ARC_ROUTER = "0xA4072583658Fae592A3506A42431cb6316a8d40b";

/**
 * LI.FI's diamond on Robinhood Chain mainnet (4663) — like Arc, NOT the
 * deterministic 0x1231… (measured 2026-09-28: eth_getCode at 0x1231… on 4663 is
 * 0x, this address carries 254 bytes). Taken from LI.FI's own chain registry
 * (`GET li.quest/v1/chains` → diamondAddress for 4663), and a live 4663→Arc
 * quote (ETH → USDC via Across) names it as both `transactionRequest.to` and
 * `estimate.approvalAddress`. Without it every Robinhood-source route was
 * refused here, so Luca could not bridge out of Robinhood Chain into Arc.
 */
const LIFI_ROBINHOOD_ROUTER = "0xB477751B76CF82d00a686A1232f5fCD772414Af3";

/**
 * LI.FI's diamond on Abstract (2741), a zkSync-stack chain, so not the
 * deterministic 0x1231… (measured 2026-10-07: eth_getCode at 0x1231… on 2741 is
 * 0x; 0x4f8C… carries 13,664 bytes). From `GET li.quest/v1/chains` →
 * diamondAddress for 2741, and a live 2741→Arc quote (ETH → USDC via Relay)
 * names it as both `transactionRequest.to` and `estimate.approvalAddress`. Added
 * for the "move everything off Abstract" exit before the chain shuts down on
 * 2026-12-15; without it every Abstract-source route is refused here.
 */
const LIFI_ABSTRACT_ROUTER = "0x4f8C9056bb8A3616693a76922FA35d53C056E5b3";

/**
 * LI.FI's diamond on Elysium mainnet (99901) \u2014 taken from LI.FI's own chain
 * registry (`GET li.quest/v1/chains` \u2192 diamondAddress for 99901), verified
 * on-chain (254 bytes at `0x24E6\u2026`, while `0x1231\u2026` holds `0x`) and confirmed
 * as both `transactionRequest.to` and `estimate.approvalAddress` on live
 * Elysium-source bridge quotes.
 */
const LIFI_ELYSIUM_ROUTER = "0x24E6dA91AA4A8FEe2447F542c92E006243bd6Dc5";

/**
 * LI.FI's diamond on HyperEVM / Hyperliquid mainnet (999) — not the
 * deterministic 0x1231… either. Measured 2026-11-09: eth_getCode at `0x0a07…`
 * on 999 carries 5,176 bytes, and live 999→99901 quotes for all eight Kalos
 * assets (HYPE, USDC, KNTQ, WHYPE, kHYPE, USD₮0, UBTC, UETH via
 * relaydepository) name it as both `transactionRequest.to` and
 * `estimate.approvalAddress`. Without it every HyperEVM→Elysium token bridge
 * was refused at the spender check.
 */
const LIFI_HYPEREVM_ROUTER = "0x0a0758d937d1059c356D4714e57F5df0239bce1A";

/**
 * LI.FI's diamond on Ink (57073), from LI.FI's own chain registry. Checked
 * 2027-01-02: 23 facets on chain, and named as both `transactionRequest.to` and
 * `estimate.approvalAddress` on live Ink-source quotes.
 */
const LIFI_INK_ROUTER = "0x864b314D4C5a0399368609581d3E8933a63b9232";

/** Every router LI.FI names as a spender/target across our corridors. */
const KNOWN_BRIDGE_SPENDERS = [
  LIFI_DIAMOND,
  LIFI_ARC_ROUTER,
  LIFI_ROBINHOOD_ROUTER,
  LIFI_ABSTRACT_ROUTER,
  LIFI_ELYSIUM_ROUTER,
  LIFI_HYPEREVM_ROUTER,
  LIFI_INK_ROUTER,
];

/**
 * Whether an address is a bridge router this resolver would itself authorise an
 * approve to. The approve auditor calls this, exactly as it calls
 * `isKnownBridgeAddress` for a canonical `to`: one table, read by both the
 * builder that emits the step and the rule that admits it.
 *
 * Chain-blind on purpose, and worth being plain about what that costs. LI.FI’s
 * router is one deterministic address on every EVM chain it supports EXCEPT Arc,
 * which runs a second fixed executor (LIFI_ARC_ROUTER) — so this checks a short
 * list of fixed addresses, not a per-chain table. The honest consequence is that
 * an approve naming either would be admitted on a chain LI.FI does not index.
 * Nothing can be *built* there — the resolver refuses the corridor before an
 * approve exists — so the residual exposure is a hand-assembled plan granting an
 * allowance to one of two fixed, LI.FI-controlled contracts, bounded by the
 * per-action USD cap like every other step.
 */
export function isKnownBridgeSpender(address: string): boolean {
  const lower = (address || "").toLowerCase();
  const isZeroAutoBridge = Object.keys(ZERO_SOURCE_BY_ID).some((cid) => {
    const ab = getZeroAutoBridgeAddress(Number(cid));
    return ab ? ab.toLowerCase() === lower : false;
  });
  return (
    Boolean(address) &&
    (KNOWN_BRIDGE_SPENDERS.some((r) => r.toLowerCase() === lower) ||
      // CCTP's TokenMessengerV2 is the ERC20 leg's spender AND its call target;
      // one vetted fixed address on every V2 chain, read here so the approve
      // rule and the bridge rule's spender===to check both admit it.
      isKnownCctpTarget(address) ||
      isZeroAutoBridge)
  );
}

/**
 * Resolve a corridor to a signable transaction, or an error the user can read.
 *
 * Returns `{ error }` rather than throwing so a bad corridor degrades the plan
 * to a named refusal instead of a 500 — the same contract every PlanDeps read
 * follows.
 */
/**
 * USDC amount at or above which the exact 1:1 (CCTP) route is preferred over the
 * instant aggregator fill by default.
 *
 * Below it, the solver spread on an instant fill is pennies and the arrives-in-
 * seconds, no-claim, no-destination-gas convenience wins outright. At or above
 * it the spread is real money AND aggregator liquidity on a young chain thins
 * out exactly there, so the exact 1:1 burn is worth its slower completion. A
 * user or the agent overrides this with `route`. Chosen 2026-09-18; revisit
 * against real volume in cctp_transfers.
 */
export const INSTANT_PREFERRED_MAX_USDC = 25_000;

/**
 * The instant route is only "instant" when the aggregator actually quotes a fast
 * fill. Some corridors route USDC through an ~18-minute message bridge (measured
 * 2026-09-18: Base->Arc via Polymer, ~1080s), which is slower than CCTP's fast
 * lane AND still charges a spread — the worst of both. So the auto pick prefers
 * the aggregator only when its quoted ETA is within this bound; past it, the
 * exact 1:1 burn wins. A user can still force either with `route`.
 */
export const INSTANT_MAX_ETA_SECONDS = 180;

/** The fields both route helpers need — the request, already amount-parsed. */
interface ResolveInput {
  fromChainId: number;
  dest: { id: number; shortName: string };
  asset: string;
  amount: string;
  decimals: number;
  isNative: boolean;
  tokenAddress?: string;
  userAddress: string;
  /** Delivery address on the destination; the signer when absent. */
  recipient?: string;
  units: string;
  speed?: "standard" | "fast";
  /** True when the delivered asset differs from `asset` (BNB→USDC). Cross-asset
   *  routes only via the aggregator (never CCTP/canonical, which are 1:1). */
  crossAsset: boolean;
  /** Destination symbol / contract / decimals to request and OUTPUT-check, when
   *  crossAsset. The output mirror of `asset`/`tokenAddress`/`decimals`. */
  toAsset?: string;
  toTokenAddress?: string;
  toDecimals?: number;
}

const ZERO_ADDRESS = ethers.ZeroAddress;

/**
 * Synthra external execution: one source-chain deposit whose destination
 * settles asynchronously. An ERC-20 source gets the normal approval step to
 * the provider transaction target. Quotes with multiple source transactions
 * remain refused rather than being flattened into a partial bridge row.
 */
async function trySynthraRoute(i: ResolveInput): Promise<BridgeRoute | null> {
  if (i.recipient) return null;
  const tokenIn = i.isNative ? ZERO_ADDRESS : i.tokenAddress;
  const destinationToken = chainTokenBySymbol(i.dest.id, i.asset)?.address;
  const tokenOut = i.crossAsset
    ? (i.toTokenAddress ?? ZERO_ADDRESS)
    : i.isNative
      ? ZERO_ADDRESS
      : (i.toTokenAddress ?? destinationToken);
  /* A token bridge needs concrete source and destination deployments. The
     symbol alone is not enough to ask the execution network safely. */
  if (!tokenIn || !tokenOut) return null;
  const execution = await getSynthraExternalExecution({
    sourceChainId: i.fromChainId,
    destinationChainId: i.dest.id,
    tokenIn,
    tokenOut,
    decimalsIn: i.decimals,
    decimalsOut: i.crossAsset ? (i.toDecimals ?? i.decimals) : i.decimals,
    amountUnits: i.units,
    address: i.userAddress,
    slippageBps: 50,
  });
  if (!execution) return null;
  const tx = execution.transaction;
  if (tx.chainId !== i.fromChainId) return null;
  if (i.isNative && BigInt(tx.value) !== BigInt(i.units)) return null;
  if (
    !i.isNative &&
    (BigInt(tx.value) !== 0n ||
      !execution.spender ||
      !isKnownSynthraExternalSpender(i.fromChainId, execution.spender))
  )
    return null;
  return {
    to: tx.to,
    data: tx.data,
    value: tx.value,
    toChainId: i.dest.id,
    toChainName: i.dest.shortName,
    provider: "synthra",
    etaSeconds: null,
    receivedUnits: execution.quote.amountOut,
    statusRequestId: execution.executionRequestId,
    ...(execution.spender ? { spender: execution.spender } : {}),
    ...(i.crossAsset
      ? {
          toToken: i.toTokenAddress,
          toDecimals: i.toDecimals,
          toSymbol: i.toAsset,
          minReceivedUnits: execution.quote.minimumAmountOut,
        }
      : {}),
  };
}

/**
 * The instant aggregator leg — LI.FI's own executable calldata, a solver that
 * fronts the destination funds so the user signs once and receives in seconds
 * with no claim. Returns null on no route (the caller falls back), or {error}
 * on a safety cross-check failure (a hard refusal that must surface). The four
 * ERC20 cross-checks are unchanged from before the refactor; see the header.
 */
async function tryAggregatorRoute(
  i: ResolveInput,
): Promise<BridgeRoute | { error: string } | null> {
  if (!ethers.isAddress(i.userAddress))
    return { error: "Connect a wallet to resolve an executable bridge route." };
  const exec = await getBridgeExecution({
    fromChainId: i.fromChainId,
    toChainId: i.dest.id,
    asset: i.asset,
    units: i.units,
    address: i.userAddress,
    ...(i.recipient ? { toAddress: i.recipient } : {}),
    toAsset: i.crossAsset ? i.toAsset : undefined,
    /* A cross-asset output we already resolved is asked for by contract, so
       the provider can't pick a same-symbol twin (USDC vs USDCe on Elysium);
       the output cross-check below then compares like with like. */
    ...(i.crossAsset &&
    i.toTokenAddress &&
    ethers.isAddress(i.toTokenAddress) &&
    !/^0x0{40}$/i.test(i.toTokenAddress) &&
    !/^0xe{40}$/i.test(i.toTokenAddress)
      ? { toTokenAddress: i.toTokenAddress }
      : {}),
    /* A token we don't list (an Abstract holding moved out before shutdown) is
       unknown to LI.FI by symbol, so ask by contract. Only then: a listed
       token keeps the symbol path every existing corridor was measured on. */
    ...(!i.isNative &&
    i.tokenAddress &&
    ethers.isAddress(i.tokenAddress) &&
    !chainTokenBySymbol(i.fromChainId, i.asset)
      ? { fromTokenAddress: i.tokenAddress }
      : {}),
  });
  if (!exec) return null;

  /* The quote is for the corridor we asked about, or it is not usable. LI.FI
     echoes the source chain in its transactionRequest; a mismatch would be a
     transaction signed on the wrong chain. */
  if (exec.txChainId !== null && exec.txChainId !== i.fromChainId)
    return {
      error: `The provider quoted a transaction for chain ${exec.txChainId}, not the chain you're on. Not signing that.`,
    };

  const receivedUnits = exec.toAmount ?? undefined;

  /* Cross-asset OUTPUT cross-checks — the mirror of the ERC20 input checks
     below, and required for a NATIVE source too (BNB is native), so they run
     here ahead of the isNative branch rather than only on the token path. The
     third has no input analog and is the core money-path guard: a swap-as-you-
     bridge is bounded only by its floor, so a route with no positive `toAmountMin`
     must never build — exactly as `aggregatorSwap` refuses a missing amountOutMin. */
  if (i.crossAsset) {
    if (
      exec.toToken.address &&
      i.toTokenAddress &&
      exec.toToken.address.toLowerCase() !== i.toTokenAddress.toLowerCase()
    )
      return {
        error: `The provider's ${i.toAsset} on ${i.dest.shortName} is ${exec.toToken.address}, not the ${i.toAsset} Kaleido would receive (${i.toTokenAddress}). Refusing rather than delivering a different token than the one shown.`,
      };
    if (
      exec.toToken.decimals !== null &&
      i.toDecimals !== undefined &&
      exec.toToken.decimals !== i.toDecimals
    )
      return {
        error: `The provider says ${i.toAsset} has ${exec.toToken.decimals} decimals and Kaleido scaled the output at ${i.toDecimals}. Refusing rather than showing the wrong size.`,
      };
    if (!exec.toAmountMin || BigInt(exec.toAmountMin) <= 0n)
      return {
        error: `That ${i.asset}→${i.toAsset} route came back with no guaranteed minimum output, so there's no floor to enforce. Nothing was sent.`,
      };
  }

  /* The delivered-token fields, attached to whichever return path fires. Empty
     for a same-asset bridge, which delivers `asset` 1:1 and carries none. */
  const crossFields: Partial<BridgeRoute> = i.crossAsset
    ? {
        toToken: i.toTokenAddress,
        toDecimals: i.toDecimals,
        toSymbol: i.toAsset,
        minReceivedUnits: exec.toAmountMin ?? undefined,
      }
    : {};

  /* A same-asset route's guaranteed floor too. Read only by a FUNDING bridge's
     top-up (build.ts), which must know what is certain to arrive, not what is
     expected to; the plan rows keep using the cross-asset fields above. */
  if (!i.crossAsset && exec.toAmountMin) {
    crossFields.minReceivedUnits = exec.toAmountMin;
  }

  if (i.isNative) {
    return {
      to: exec.to,
      data: exec.data,
      value: exec.value,
      toChainId: i.dest.id,
      toChainName: i.dest.shortName,
      provider: "lifi",
      etaSeconds: exec.etaSeconds,
      receivedUnits,
      ...crossFields,
    };
  }

  /*
   * The ERC20 leg's four cross-checks, all fail-closed. Two independent
   * resolutions of the same symbol sit between us and the provider; nothing
   * guarantees they name the same contract, so: the spender must be the router
   * we know, it must equal the address the transaction calls, the token must be
   * the one we are about to approve, and the decimals must match `units`.
   */
  if (!exec.spender || !isKnownBridgeSpender(exec.spender))
    return {
      error: `The provider wants to be approved as ${exec.spender ?? "an unnamed address"}, which isn't the bridge router Kaleido recognises. Refusing rather than granting an allowance to it.`,
    };
  if (exec.spender.toLowerCase() !== exec.to.toLowerCase())
    return {
      error:
        "The provider's approval address isn't the contract its transaction calls. Refusing a bridge that would split the allowance from the call.",
    };
  if (
    i.tokenAddress &&
    exec.fromToken.address &&
    exec.fromToken.address.toLowerCase() !== i.tokenAddress.toLowerCase()
  )
    return {
      error: `The provider's ${i.asset} on this chain is ${exec.fromToken.address}, not the ${i.asset} Kaleido would approve (${i.tokenAddress}). Refusing rather than bridging a different token than the one shown.`,
    };
  if (
    exec.fromToken.decimals !== null &&
    exec.fromToken.decimals !== i.decimals
  )
    return {
      error: `The provider says ${i.asset} has ${exec.fromToken.decimals} decimals and Kaleido scaled the amount at ${i.decimals}. Refusing rather than sending the wrong size.`,
    };
  if (BigInt(exec.value) !== 0n)
    return {
      error: `That route also asks for ${ethers.formatEther(exec.value)} of native currency as a fee, which Kaleido doesn't sign alongside a token bridge yet.`,
    };

  return {
    to: exec.to,
    data: exec.data,
    value: "0",
    spender: exec.spender,
    toChainId: i.dest.id,
    toChainName: i.dest.shortName,
    provider: "lifi",
    etaSeconds: exec.etaSeconds,
    receivedUnits,
    ...crossFields,
  };
}

/**
 * The exact 1:1 leg — Circle's CCTP burn-and-mint. Pure but for the fast-fee
 * quote; returns null when CCTP is off, the asset isn't USDC, the corridor has
 * no CCTP lane, or the builder refuses, so the caller falls back to the instant
 * route instead of erroring.
 */
async function tryCctpRoute(i: ResolveInput): Promise<BridgeRoute | null> {
  if (
    !(
      CCTP_ENABLED &&
      !i.crossAsset &&
      i.asset.toUpperCase() === "USDC" &&
      isCctpCorridor(i.fromChainId, i.dest.id)
    )
  )
    return null;

  /* Fast by default: settle in seconds for a small Circle fee (0 on some
     corridors), quoting the cap + allowance. A full fast lane or a corridor
     without one degrades to a free Standard burn. `speed: "standard"` opts out. */
  let cctpSpeed: "standard" | "fast" = "standard";
  let maxFeeUnits = 0n;
  if ((i.speed ?? "fast") === "fast") {
    const quote = await resolveCctpFastFee({
      sourceChainId: i.fromChainId,
      destChainId: i.dest.id,
      units: BigInt(i.units),
    });
    if (quote.ok) {
      cctpSpeed = "fast";
      maxFeeUnits = quote.maxFeeUnits;
    }
  }
  const cctp = buildCctpBurnRoute({
    fromChainId: i.fromChainId,
    dest: i.dest,
    asset: i.asset,
    amount: i.amount,
    decimals: i.decimals,
    isNative: i.isNative,
    tokenAddress: i.tokenAddress,
    userAddress: i.userAddress,
    speed: cctpSpeed,
    maxFeeUnits,
  });
  if ("error" in cctp) return null;
  // 1:1 minus the (often zero) fast fee — what actually mints on the far side.
  const receivedUnits = (BigInt(i.units) - maxFeeUnits).toString();
  return { ...cctp, receivedUnits };
}

/** The loser route, as a one-line alternative for the agent/UI to offer. */
function toAlternative(r: BridgeRoute): BridgeRouteAlternative {
  return {
    provider: r.provider,
    route: r.provider === "cctp" ? "exact" : "instant",
    etaSeconds: r.etaSeconds,
    receivedUnits: r.receivedUnits ?? null,
  };
}

/**
 * Choose between the two USDC routes and pair the winner with the loser.
 *
 * Pure and exported so the decision — the whole behaviour change — is tested
 * without a network: the two network helpers resolve the routes, this picks.
 *
 *   - An explicit `route` wins outright ("exact"/"instant").
 *   - Otherwise: the instant fill is taken only when it is genuinely fast (ETA
 *     within INSTANT_MAX_ETA_SECONDS) AND the amount is below
 *     INSTANT_PREFERRED_MAX_USDC; otherwise the exact 1:1 burn wins. A
 *     non-finite amount is treated as large (prefers the exact 1:1).
 *   - Either input may be null (that route didn't resolve); the other is used.
 *   - Returns null only when BOTH are null.
 */
export function pickBridgeRoutes(opts: {
  instant: BridgeRoute | null;
  exact: BridgeRoute | null;
  route?: "instant" | "exact";
  amountNum: number;
}): { primary: BridgeRoute; alternative: BridgeRoute | null } | null {
  const { instant, exact, route, amountNum } = opts;

  // An explicit preference wins outright; the other route is a fallback only
  // when the chosen one did not resolve.
  if (route === "instant") {
    const primary = instant ?? exact;
    if (!primary) return null;
    return {
      primary,
      alternative: primary === instant ? (exact ?? null) : null,
    };
  }
  if (route === "exact") {
    const primary = exact ?? instant;
    if (!primary) return null;
    return {
      primary,
      alternative: primary === exact ? (instant ?? null) : null,
    };
  }

  // Auto: take the instant fill only when it is BOTH genuinely fast (a quoted
  // ETA within the bound — the aggregator is not always fast) AND the amount is
  // small enough that its spread is pennies. Otherwise the exact 1:1 burn wins.
  const instantIsFast =
    instant != null &&
    instant.etaSeconds != null &&
    instant.etaSeconds <= INSTANT_MAX_ETA_SECONDS;
  const small =
    Number.isFinite(amountNum) && amountNum < INSTANT_PREFERRED_MAX_USDC;
  const primary = instantIsFast && small ? instant : (exact ?? instant);
  if (!primary) return null;
  const alternative = primary === instant ? exact : instant;
  return { primary, alternative: alternative ?? null };
}

export async function resolveBridgeRoute(
  params: BridgeRouteRequest & { fromChainId: number; userAddress: string },
): Promise<BridgeRoute | { error: string }> {
  const {
    fromChainId,
    toChain,
    asset,
    amount,
    decimals,
    isNative,
    tokenAddress,
    userAddress,
    speed,
    route,
    toAsset,
    toTokenAddress,
    toDecimals,
    recipient,
  } = params;
  /* A third-party delivery: the address to credit on the destination. CCTP is
     skipped for it — its pending-mint tracking and completion keeper assume the
     mint lands in the signer's own wallet. */
  const thirdParty =
    !!recipient &&
    recipient.toLowerCase() !== (userAddress ?? "").toLowerCase();
  if (recipient && !ethers.isAddress(recipient))
    return { error: `${recipient} isn't a valid address to deliver to.` };
  /* Cross-asset when a distinct destination symbol was requested. Such a bridge
     swaps as it moves, so it routes only through the aggregator — never the 1:1
     CCTP/canonical corridors below, which are gated off this. */
  const crossAsset = !!toAsset && toAsset.toUpperCase() !== asset.toUpperCase();

  const dest = resolveChain(toChain);
  if (!dest) return { error: `I don't recognise the chain "${toChain}".` };
  if (dest.id === fromChainId)
    return {
      error:
        `A bridge moves funds FROM the chain your wallet is on TO another one, ` +
        `and you're already on ${dest.shortName}. If you meant to bring ${asset} ` +
        `here from somewhere else, switch your wallet to that source chain first, ` +
        `then bridge to ${dest.shortName}.`,
    };

  // Amount → base units at the asset's decimals, refused here so a bad value
  // never reaches a portal call or an aggregator.
  let units: string;
  try {
    units = ethers.parseUnits(amount, decimals).toString();
  } catch {
    return { error: `${amount} isn't a valid ${asset} amount.` };
  }
  if (BigInt(units) <= 0n)
    return { error: `A bridge needs a positive amount, not ${amount}.` };

  const input: ResolveInput = {
    fromChainId,
    dest: { id: dest.id, shortName: dest.shortName },
    asset,
    amount,
    decimals,
    isNative,
    tokenAddress,
    userAddress,
    ...(thirdParty ? { recipient } : {}),
    units,
    speed,
    crossAsset,
    toAsset,
    toTokenAddress,
    toDecimals,
  };

  // 0) USDC on a CCTP corridor — the one place two genuinely good routes exist:
  //    an INSTANT aggregator solver-fill (seconds, no claim, no destination gas,
  //    a small spread) and CCTP's EXACT 1:1 burn-and-mint (no spread, but the
  //    destination mint must be completed — by our keeper or the user). We
  //    resolve both, pick a default by amount (or honour an explicit `route`),
  //    and return the loser as `alternative` so the agent/UI can offer a switch.
  //    Self-contained: USDC is never native/canonical, so this branch owns the
  //    whole decision and never falls through to the canonical path below.
  if (
    CCTP_ENABLED &&
    !thirdParty &&
    !crossAsset &&
    asset.toUpperCase() === "USDC" &&
    isCctpCorridor(fromChainId, dest.id)
  ) {
    // An explicit `route` resolves ONLY that leg — no second provider call, and
    // no live aggregator request on a forced-exact bridge (which keeps the
    // agent's CCTP path deterministic and offline). Auto resolves both, because
    // picking correctly needs the aggregator's real ETA, not a guess.
    const wantInstant = route !== "exact";
    const wantExact = route !== "instant";
    const [instant, exact] = await Promise.all([
      wantInstant
        ? tryAggregatorRoute(input)
        : Promise.resolve<BridgeRoute | { error: string } | null>(null),
      wantExact
        ? tryCctpRoute(input)
        : Promise.resolve<BridgeRoute | null>(null),
    ]);
    const instantOk = instant && !("error" in instant) ? instant : null;

    const picked = pickBridgeRoutes({
      instant: instantOk,
      exact,
      route,
      amountNum: Number(amount),
    });
    if (picked)
      return picked.alternative
        ? { ...picked.primary, alternative: toAlternative(picked.alternative) }
        : picked.primary;

    // Neither route resolved. Prefer the aggregator's own reason (a cross-check
    // refusal) over a generic miss, since CCTP fails silently to null.
    if (instant && "error" in instant) return instant;
    return {
      error: `No executable route for ${asset} to ${dest.shortName} right now. Kaleido can quote one via Relay or LI.FI for you to complete with the provider.`,
    };
  }

  // 0b) Zero mainnet (chainId 33002, LayerZero V2 dstEid 33002) — canonical
  //     $ZRO OFT bridge when the LayerZero window is OPEN, or ownerless
  //     ZeroAutoBridge queue (`enroll`) when the window is CLOSED.
  if (dest.id === ZERO_CHAIN_ID) {
    const srcZero = ZERO_SOURCE_BY_ID[fromChainId];
    if (!srcZero) {
      return {
        error: `Bridging to Zero is supported from Base, Arbitrum, Ethereum, BNB Chain, Optimism, Polygon, and Avalanche. Switch to one of those networks first.`,
      };
    }
    if (thirdParty) {
      return {
        error: `Pre-launch Zero bridging delivers strictly to your own connected address on Zero.`,
      };
    }
    if (asset.toUpperCase() !== "ZRO") {
      return {
        error: `Zero accepts canonical $ZRO via LayerZero OFT. Swap ${amount} ${asset} to ZRO on ${srcZero.shortName} first (or use /bridge for 1-click swap + bridge to Zero).`,
      };
    }
    if (!ethers.isAddress(userAddress)) {
      return {
        error: `Connect your wallet first — bridged $ZRO lands at your same address on Zero.`,
      };
    }

    const amountLD = BigInt(units);
    const sendParam = buildZeroSendParam(userAddress, amountLD);
    const autoBridgeAddr = getZeroAutoBridgeAddress(fromChainId);

    // Probe LayerZero quoteSend on the source chain
    let nativeFee: bigint | null = null;
    for (const rpc of srcZero.rpcUrls) {
      try {
        const provider = new ethers.JsonRpcProvider(rpc, fromChainId, {
          staticNetwork: true,
        });
        const oft = new ethers.Contract(ZRO_OFT_ADDRESS, ZRO_OFT_ABI, provider);
        const mf = await Promise.race([
          oft.quoteSend(sendParam, false),
          new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), 4500)),
        ]);
        nativeFee = BigInt(mf.nativeFee ?? mf[0]);
        break;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/revert|CALL_EXCEPTION|execution reverted/i.test(msg)) {
          nativeFee = null; // RPC answered: route is CLOSED
          break;
        }
      }
    }

    if (nativeFee !== null) {
      // Route OPEN: emit direct bridge calldata
      if (autoBridgeAddr) {
        const data = new ethers.Interface(ZERO_AUTOBRIDGE_ABI).encodeFunctionData(
          "bridgeDirect",
          [amountLD],
        );
        return {
          to: autoBridgeAddr,
          data,
          value: nativeFee.toString(),
          toChainId: ZERO_CHAIN_ID,
          toChainName: "Zero",
          provider: "canonical",
          etaSeconds: 660,
          spender: autoBridgeAddr,
        };
      }
      const data = new ethers.Interface(ZRO_OFT_ABI).encodeFunctionData("send", [
        sendParam,
        { nativeFee, lzTokenFee: 0n },
        userAddress,
      ]);
      return {
        to: ZRO_OFT_ADDRESS,
        data,
        value: nativeFee.toString(),
        toChainId: ZERO_CHAIN_ID,
        toChainName: "Zero",
        provider: "canonical",
        etaSeconds: 660,
      };
    }

    // Route CLOSED: if ZeroAutoBridge is deployed, emit ownerless Auto-Queue enroll()!
    if (autoBridgeAddr) {
      const depositWei = ethers.parseEther(srcZero.defaultQueueDeposit);
      const maxNativeFeeWei = ethers.parseEther(srcZero.defaultMaxNativeFee);
      const validUntil = Math.floor(Date.now() / 1000) + 14 * 86400;
      const data = new ethers.Interface(ZERO_AUTOBRIDGE_ABI).encodeFunctionData("enroll", [
        amountLD,
        maxNativeFeeWei,
        0n,
        validUntil,
      ]);
      return {
        to: autoBridgeAddr,
        data,
        value: depositWei.toString(),
        toChainId: ZERO_CHAIN_ID,
        toChainName: "Zero",
        provider: "canonical",
        etaSeconds: null,
        spender: autoBridgeAddr,
      };
    }

    return {
      error: `LayerZero's ${srcZero.shortName} → Zero route (dstEid 33002) is currently closed. Once ZeroAutoBridge is deployed on ${srcZero.shortName}, Luca can enroll you in the non-custodial auto-bridge queue automatically — or monitor live route windows at /bridge.`,
    };
  }

  // 1) Canonical corridor — a fixed portal deposit, encoded here, no network.
  //    Native only; see the CANONICAL note in the header for why an ERC20 must
  //    not take this branch rather than merely does not.
  const canonical =
    isNative && !crossAsset
      ? CANONICAL_CORRIDORS[fromChainId]?.[dest.id]
      : undefined;
  if (canonical) {
    if (!ethers.isAddress(userAddress))
      return {
        error:
          "Connect a wallet first — the deposit credits your own address on the destination chain.",
      };
    const data = new ethers.Interface(
      L1_STANDARD_BRIDGE_ABI,
    ).encodeFunctionData("depositETHTo", [
      thirdParty ? (recipient as string) : userAddress,
      CANONICAL_MIN_GAS_LIMIT,
      "0x",
    ]);
    return {
      to: canonical.l1Bridge,
      data,
      value: units,
      toChainId: dest.id,
      toChainName: dest.shortName,
      provider: "canonical",
      // No honest fixed ETA: an L1->L2 deposit credits when the sequencer picks
      // it up, which is minutes but not a number worth fabricating.
      etaSeconds: null,
      gasLimit: CANONICAL_TX_GAS_LIMIT,
    };
  }

  // 2) Aggregator — LI.FI's own executable transactionRequest, for every other
  //    corridor. Null on a testnet or an unrouted corridor, which becomes an
  //    honest refusal; {error} on a cross-check failure, surfaced as-is.
  const agg = await tryAggregatorRoute(input);
  // Synthra is a safe fallback when LI.FI has no executable route. Its current
  // bridge adapter admits only one native source transaction and carries the
  // provider request id for later settlement polling.
  const synthra = agg === null ? await trySynthraRoute(input) : null;
  if (synthra) return synthra;
  /* 3) Orbit fallback — native HYPE HyperEVM→Elysium when no solver quotes it.
     Self-delivery only: depositEth credits msg.sender and takes no recipient. */
  const orbit =
    isNative && !crossAsset && !thirdParty
      ? ORBIT_CORRIDORS[fromChainId]?.[dest.id]
      : undefined;
  if (agg === null && orbit && ethers.isAddress(userAddress))
    return {
      to: orbit.inbox,
      data: ORBIT_DEPOSIT_ETH_DATA,
      value: units,
      toChainId: dest.id,
      toChainName: dest.shortName,
      provider: "canonical",
      // The sequencer credits a parent-chain deposit in about a minute
      // (Kalos's DEPOSIT_WAIT_MS = 60s); not a guarantee, so no fixed ETA.
      etaSeconds: null,
    };
  if (agg === null)
    return {
      error: `No executable route for ${asset} to ${dest.shortName} right now. Kaleido can quote one via Relay or LI.FI for you to complete with the provider.`,
    };
  return agg;
}
