import { ethers } from "ethers";
import { chainTokenByAddress } from "@/constants/tokens";
import {
  findRegisteredLendingAsset,
  getContracts,
  DEPLOYMENTS,
  isNativeSentinel,
  registeredLendingAssetAt,
  registeredLendingAssets,
  stableContracts,
  stakingContracts,
  type LendingSide,
  type Protocol,
} from "@/constants/registry";
import { envVars } from "@/constants/envVars";
import { isTradedTier, spacingFor } from "@/lib/dex/liquidity";
import { encodeV3Path } from "@/lib/dex/route";
import { fallbackVenues } from "@/constants/venues";
import { isKnownBridgeAddress, isKnownBridgeSpender } from "@/lib/bridge/route";
import { isKnownSynthraExternalSpender } from "@/lib/swap/synthraExternalSpenders";
import {
  ARGUS_CHAIN_ID,
  ARGUS_V4,
  ARC_USDC,
  PERMIT2,
} from "@/lib/argus/addresses";
import {
  isKnownCctpTarget,
  isKnownCctpTransmitter,
  isCctpDomainChain,
} from "@/lib/bridge/cctp";
import { isKnownSwapRouter, nativeSwapErc20 } from "@/lib/swap/kyberswap";
import { isKnownFlyTradeRouter } from "@/lib/swap/flytrade";
import { isSynthraRouter } from "@/lib/swap/synthra";
import { isSynthraLaunchpad } from "@/lib/swap/synthraDeployments";
import { readSynthraLaunchpadToken } from "@/lib/synthraLaunchpad/server";
import { isKnownLifiSwapRouter } from "@/lib/swap/lifi";
import {
  isGenuineSettler,
  isKnownZeroxRouter,
  zeroxCall,
} from "@/lib/swap/zerox";
import {
  PEACH_CHAIN_ID,
  PEACH_FACTORY,
  PEACH_QUOTE_TOKEN,
} from "@/lib/peach/route";
import {
  ELYSIUM_CHAIN_ID,
  isElysiumQuoteToken,
  isKnownElysiumLaunchRouter,
} from "@/lib/elysium/addresses";
import { readElysiumLaunch } from "@/lib/elysium/launch";
import { providerForChain } from "@/config/provider";
import { valueOf } from "@/lib/points/prices";
import type { IntentKind } from "@/lib/v2/intents/types";
import type { PlanStep } from "./types";
import type { Guardrails } from "./index";

/**
 * The price seam.
 *
 * `valueOf` lives in points/prices for a reason this module does not want to
 * repeat — it is server-only and throws on import in a browser — but importing
 * it directly here would make the auditor's tests depend on a live Pyth feed.
 * A security check whose suite only goes green when an external API is up is a
 * suite that gets skipped. So the default is the real oracle, and a test swaps
 * in a fixed-price table via the same mechanism runReadTool uses for its
 * handlers.
 */
export interface Pricer {
  (
    symbol: string,
    amount: string,
  ): Promise<{
    usd: number | null;
    source: string;
  }>;
}

async function peachCurveMatches(
  step: PlanStep,
  chainId: number | undefined,
): Promise<boolean> {
  if (chainId !== PEACH_CHAIN_ID || str(step.venue) !== "peach") return false;
  const tokenIn = str(step.tokenIn),
    tokenOut = str(step.tokenOut);
  const quote = PEACH_QUOTE_TOKEN.toLowerCase();
  const launch = tokenIn.toLowerCase() === quote ? tokenOut : tokenIn;
  if (
    !ethers.isAddress(launch) ||
    tokenIn.toLowerCase() === tokenOut.toLowerCase()
  )
    return false;
  try {
    const provider = providerForChain(chainId);
    if (!provider) return false;
    const curve = await new ethers.Contract(
      PEACH_FACTORY,
      ["function curveFor(address) view returns (address)"],
      provider,
    ).curveFor(launch);
    return (
      ethers.isAddress(curve) &&
      curve.toLowerCase() === str(step.to).toLowerCase() &&
      curve.toLowerCase() === str(step.spender).toLowerCase()
    );
  } catch {
    return false;
  }
}

async function elysiumLaunchMatches(
  step: PlanStep,
  chainId: number | undefined,
): Promise<boolean> {
  if (chainId !== ELYSIUM_CHAIN_ID || str(step.venue) !== "elysium")
    return false;
  const tokenIn = str(step.tokenIn);
  const tokenOut = str(step.tokenOut);
  const inIsQuote = isElysiumQuoteToken(tokenIn);
  const outIsQuote = isElysiumQuoteToken(tokenOut);
  if (inIsQuote === outIsQuote) return false;
  const launchAddr = inIsQuote ? tokenOut : tokenIn;
  if (
    !ethers.isAddress(launchAddr) ||
    !isKnownElysiumLaunchRouter(chainId, str(step.to)) ||
    !isKnownElysiumLaunchRouter(chainId, str(step.spender))
  )
    return false;
  try {
    const launch = await readElysiumLaunch(launchAddr);
    return launch !== null;
  } catch {
    return false;
  }
}

function isSynthraLaunchpadQuote(
  chainId: number | undefined,
  address: string,
): boolean {
  if (chainId === 4663) {
    return [
      "0x0bd7d308f8e1639fab988df18a8011f41eacad73",
      "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
    ].includes(address.toLowerCase());
  }
  if (chainId === 5042) {
    return [
      "0x3600000000000000000000000000000000000000",
      "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
    ].includes(address.toLowerCase());
  }
  return false;
}

async function synthraLaunchpadMatches(
  step: PlanStep,
  chainId: number | undefined,
): Promise<boolean> {
  if (
    (chainId !== 4663 && chainId !== 5042) ||
    str(step.venue) !== "synthra-launchpad"
  )
    return false;
  const tokenIn = str(step.tokenIn),
    tokenOut = str(step.tokenOut);
  const inIsQuote = isSynthraLaunchpadQuote(chainId, tokenIn);
  const outIsQuote = isSynthraLaunchpadQuote(chainId, tokenOut);
  if (inIsQuote === outIsQuote) return false;
  const launch = inIsQuote ? tokenOut : tokenIn;
  if (
    !ethers.isAddress(launch) ||
    !isSynthraLaunchpad(chainId, str(step.to)) ||
    str(step.spender).toLowerCase() !== str(step.to).toLowerCase()
  )
    return false;
  try {
    const record = await readSynthraLaunchpadToken(launch, chainId);
    return Boolean(
      record?.active &&
        record.launchPad.toLowerCase() === str(step.to).toLowerCase(),
    );
  } catch {
    return false;
  }
}

export const defaultPricer: Pricer = async (symbol, amount) => {
  const { usd, source } = await valueOf(symbol, amount);
  return { usd, source };
};

/**
 * The adversarial auditor: a second pass over a plan the model just produced.
 *
 * This exists because there was a gate and it did not run. The original checks
 * lived in the /chat route *after* the legacy AI-engine fetch, and the
 * provider branch returns before reaching them — so every turn served by
 * AgentRouter, Claude or OpenAI was audited by nothing at all. The system
 * prompt states the user's limits, but a prompt is a request, not a boundary.
 *
 * Three things changed besides where it runs.
 *
 * 1. It audits INTENTS, not prose. The old gate read `result.amount` and
 *    substring-matched `result.target` against protocol names — so "Basement"
 *    passed the Base whitelist, and any plan whose fields were named anything
 *    else passed unexamined. An intent is the exact object the user is asked to
 *    sign, so it is the only thing worth checking.
 * 2. The cap is the USER's, not a hardcoded 1000. useAgentSettings has shipped
 *    `maxPerAction` to this server all along and nothing read it.
 * 3. It fails closed on anything it does not recognise. An unknown intent kind,
 *    an unpriceable-but-capped amount, a token address that resolves to nothing
 *    — each blocks. The failure mode of a security check that guesses is that
 *    it approves.
 *
 * What this is NOT: the security boundary. The user signs every transaction and
 * AgentPermissionFacet enforces its own bounds on-chain. This is the layer that
 * stops a bad plan from ever being presented as reasonable — defence in depth,
 * and the only layer that can see the plan as a whole.
 */

/* Server-only. The auditor decides what a user is asked to sign; a copy running
   in the browser would be a check the checked party can edit. It also reaches
   points/prices, which throws on import client-side for the same reason. */
if (typeof window !== "undefined") {
  throw new Error(
    "[ai/auditor] server-only module imported in the browser. A guardrail " +
      "evaluated client-side is a guardrail the client can remove.",
  );
}

/**
 * The ceiling the client cannot raise.
 *
 * `limits` arrives in the request body, so it is user input in the literal
 * sense: a caller can post `maxPerAction: 1e12` and the user's own setting
 * stops meaning anything. User limits may only ever TIGHTEN what is allowed —
 * this is the number they tighten from, and it is the real replacement for the
 * hardcoded `amount > 1000`.
 */
export const HARD_MAX_NOTIONAL_USD = Number(
  process.env.AGENT_MAX_NOTIONAL_USD || 25_000,
);

/** The most an agent swap may quote as slippage, in bps (5%). */
export const AGENT_MAX_SLIPPAGE_BPS = 500;

/**
 * Turns whatever a client posted as `limits` into tightening-only guardrails.
 *
 * `limits` is user input in the literal sense — it rides in the request body —
 * and both entry points to the auditor (the model turn in /api/chat and the
 * locally-built plan in /api/audit) have to clean it the same way, or a command
 * typed to Luca and one reasoned by the model would be held to different
 * ceilings. So it is one function, not a copy in each route.
 *
 * The `Number.isFinite` guard is load-bearing, not defensive dressing: a
 * non-numeric `maxPerAction` reaches the auditor as NaN, `Math.min(NaN, cap)` is
 * NaN, and every `stepUsd > NaN` is false — one bad field silently switched off
 * the ceiling this whole pass exists to enforce. A bad numeric field becomes
 * undefined (the auditor then applies its own HARD_MAX), and slippage is clamped
 * into a sane band so a client cannot post a 100% tolerance that drives
 * amountOutMin to ~0. `allowedActions` is the user's product switches, enforced
 * separately, and is not cleaned here.
 */
export function sanitizeGuardrails(
  raw: unknown,
): Guardrails & { slippageBps: number } {
  const r = (raw ?? {}) as Record<string, unknown>;
  const finiteOrUndef = (v: unknown) =>
    typeof v === "number" && Number.isFinite(v) ? v : undefined;
  return {
    maxPerAction: finiteOrUndef(r.maxPerAction),
    maxPerDay: finiteOrUndef(r.maxPerDay),
    minHealthFactor: finiteOrUndef(r.minHealthFactor),
    slippageBps: Math.min(
      Math.max(finiteOrUndef(r.slippageBps) ?? 50, 1),
      AGENT_MAX_SLIPPAGE_BPS,
    ),
  };
}

/**
 * Which product each intent belongs to, for the user's `allowedActions`.
 *
 * Typed against `IntentKind` rather than `string`, so registering a new intent
 * without deciding which toggle governs it does not compile. The previous
 * `Record<string, string>` silently returned undefined for anything unlisted,
 * which reads as "ungated" — a default that gets less safe every time the
 * intent union grows.
 *
 * The rule for what gets a toggle and what gets `""`:
 *
 *   A toggle gates the steps that put capital at risk in that product. Steps
 *   that only reduce a position, cancel an offer or collect what is already
 *   owed are ungated, so switching a product off can never trap a user inside
 *   one. Refusing to repay a loan because "borrow" is off would leave the debt
 *   standing and the user worse off than if the agent had done nothing.
 *
 * Two consequences worth stating rather than leaving to be discovered:
 *
 *   `provideLiquidity` gates exactly one kind, `mintPoolPosition`, and it is the
 *   newest entry in this table. It gated nothing at all until an opening intent
 *   existed — the other two pool kinds are exits — and the note here used to say
 *   the toggle "becomes load-bearing the day an opening intent exists". That day
 *   is this one: turning the switch off now blocks opening a position while still
 *   allowing a user to collect fees and withdraw from the ones they have, which is
 *   the rule above applied to the pool product.
 *
 *   The kfUSD family has no toggle at all, because useAgentSettings ships five
 *   and none of them is "stablecoin". Mapping them onto a neighbouring toggle
 *   would enforce a setting the user was never shown; they are ungated here and
 *   still bounded by the per-action and daily notional caps below.
 */
const ACTION_OF: Record<IntentKind, string> = {
  swap: "swap",
  /* The same product toggle. A route through two pools is still a swap, and
     gating it separately would let a user who disabled swaps be shown one. */
  swapMultiHop: "swap",
  /* An aggregator swap is a swap: the same product toggle, so a user who
     disabled swaps is not shown one filled by KyberSwap either. */
  aggregatorSwap: "swap",
  /* An Argus-launchpad swap is a swap too — same product toggle. */
  argusSwap: "swap",
  /* Permit2 authorisation is the enabling step for an Argus swap, like `approve`
     — not a product; the swap it precedes carries the permission check. */
  permit2Approve: "",
  stake: "stake",
  /* The unstake lifecycle is the same product toggle as staking: a user who
     disabled staking should not be shown a withdrawal from the vault either. */
  requestStakeWithdrawal: "stake",
  withdrawStake: "stake",
  cancelStakeWithdrawal: "stake",
  /* An approve is not a product; it is the enabling step for one. Gating it on
     its own toggle would let a user disable swaps and still be shown the
     approve that only exists to serve one. The step it precedes carries the
     permission check, and a plan is rejected whole. */
  approve: "",

  /*
   * A send belongs to no product, so there is no toggle that could gate it —
   * the same position the kfUSD family is in, arrived at for a different reason
   * and with a different consequence.
   *
   * kfUSD is ungated because its risk is a position the user can exit. A send
   * is ungated because "wallet" is not one of the five switches useAgentSettings
   * ships, and inventing one here would enforce a setting the user has never
   * been shown while leaving the switch itself unbuilt. Its risk, unlike the
   * kfUSD family's, is total and immediate.
   *
   * So it is bounded by the per-action and daily notional caps and by the
   * recipient rules in AUDITORS — and, unlike every other kind in this table,
   * by nothing on-chain at all. A "wallet" toggle in useAgentSettings is the
   * obvious next tightening; until it exists, saying so here is better than
   * borrowing "swap" and calling it covered.
   */
  transfer: "",

  /*
   * A bridge is a send that crosses a chain, and it is ungated for the same
   * reason: useAgentSettings ships no "wallet" switch, and none of the five it
   * does ship names moving funds off-chain. Borrowing a product toggle here
   * would gate a cross-chain move on, say, "swap" — a setting the user was
   * never shown for this — so it is left ungated and bounded by the caps and by
   * the bridge rule in AUDITORS instead.
   *
   * Its risk is send's, sharpened: the transaction goes to a portal or an
   * aggregator router rather than the diamond, so LibAgentPermission.enforce()
   * never runs and there is no on-chain bound at all — the same place `transfer`
   * lands, reached by a different route.
   */
  bridge: "",

  /* The destination leg of a CCTP transfer. Ungated for the same reason as
     bridge — it is the second half of the same cross-chain move, no product
     toggle names it — but its risk is far smaller than bridge's: it moves
     nothing of the signer's, it submits Circle's attested message to mint the
     USDC the burn already released. Bounded by the AUDITORS rule that pins its
     target to MessageTransmitterV2. */
  cctpReceive: "",

  /* Wrap / unwrap. Ungated like a send: no product toggle names "convert my own
     native currency to its wrapped form and back", it moves only the signer's
     own funds 1:1 and is reversible, and the AUDITORS rule pins the target to
     the chain's own wrapped-native. Bounded by the per-action cap. */
  wrapNative: "",
  unwrapNative: "",

  /* Lending. Collateral is gated with borrowing because that is what it is
     for, and because withdrawing it is the one exit that can move a position
     TOWARD liquidation rather than away from it — the Borrow page remains the
     escape hatch if the toggle is off. */
  depositCollateral: "borrow",
  withdrawCollateral: "borrow",
  createLendingRequest: "borrow",
  borrowFromListing: "borrow",
  createLoanListing: "lend",
  fillRequest: "lend",
  repayLoan: "",
  closeListing: "",
  closeRequest: "",

  /* kfUSD — no corresponding toggle exists. See the note above. */
  mintStable: "",
  redeemStable: "",
  lockStable: "",
  requestStableWithdrawal: "",
  completeStableWithdrawal: "",
  claimStableYield: "",
  compoundStableYield: "",

  /* Both are exits; neither can increase exposure. */
  collectPoolFees: "",
  decreasePoolLiquidity: "",

  /* Opening one is not an exit, and `provideLiquidity` is one of the five
     switches useAgentSettings ships — so unlike every other pool kind here, this
     one has a toggle to answer to. */
  mintPoolPosition: "provideLiquidity",

  /* Adding to one is the same act as opening one, so it answers to the same
     switch. Gating it on anything looser would make "provideLiquidity: off" a
     setting an agent could route around by finding an existing position — which
     is the whole surface the toggle exists to close. */
  increasePoolLiquidity: "provideLiquidity",

  /* Delegation is not one of the five product toggles. It is governed by the
     dedicated checks in AUDITORS below — expiry, health floor, notional — and
     by the fact that it is the one intent the user is warned about by name. */
  grantAgentPermission: "",

  /* A receive, and useAgentSettings ships no faucet switch to gate it on. */
  claimTestTokens: "",
  claimAllTestTokens: "",

  /* An order is a swap that has not happened yet, so it answers to the same
     switch a swap does. Gating it on anything else would let a user who turned
     swapping off have the agent commit them to one anyway — for a week, at a
     price they can no longer decline, since a signed order fills without them. */
  placeOrder: "swap",

  /* Both are exits, and the second is the panic button. Gating a cancellation on
     a product switch would mean turning swapping off also removed the way out of
     an order already signed. */
  cancelOrder: "",
  cancelAllOrders: "",
};

export interface AuditedStep {
  kind: string;
  /** USD notional, or null when the asset has no USD price (e.g. KLD pre-TGE). */
  usd: number | null;
  /** Set when this step alone is what failed. */
  blocked?: string;
  /** Non-fatal, but the user should be told. */
  note?: string;
}

export interface AuditVerdict {
  ok: boolean;
  steps: AuditedStep[];
  /** Human-readable reasons, one per failed check, in plan order. */
  blocked: string[];
  /** Caveats that did not block — an unpriced leg, a cap that could not apply. */
  notes: string[];
  /** Sum of every priced step. Null contributions are excluded, not zeroed. */
  totalUsd: number;
}

/* -------------------------------------------------------------- helpers -- */

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : parseFloat(str(v));
  return Number.isFinite(n) ? n : null;
};

/**
 * A token address is legitimate only if the registry knows it on THIS chain.
 *
 * This is the check the old destination whitelist was reaching for and could
 * not perform: it compared protocol *names* in free text, where this compares
 * the address the transaction would actually touch. A model that invents a
 * plausible-looking address — the most likely way this goes wrong, since a
 * hallucinated hex string is indistinguishable from a real one by eye — fails
 * here rather than at signing time.
 *
 * Chain-scoped, because an address is a different token on a different chain.
 * An undefined chainId therefore resolves nothing and blocks, which is correct:
 * we cannot validate a destination without knowing which network it is on.
 */
function knownToken(
  chainId: number | undefined,
  address: string,
): { ok: boolean; symbol?: string; decimals?: number } {
  if (!ethers.isAddress(address)) return { ok: false };
  for (const p of ["dex", "lending"] as Protocol[]) {
    if (isNativeSentinel(address, p)) {
      const native = chainTokenByAddress(chainId, address);
      if (native)
        return { ok: true, symbol: native.symbol, decimals: native.decimals };
    }
  }
  const t = chainTokenByAddress(chainId, address);
  if (t) return { ok: true, symbol: t.symbol, decimals: t.decimals };
  /* An aggregator's native-mirror ERC20 — Arc's 0x3600 USDC face — is a real,
     tradable token the registry omits only so it doesn't double-count native in
     balances. A swap that routes it (see aggregatorToken) must not be refused as
     an unknown token, so recognise it here. */
  const mirror =
    chainId !== undefined ? nativeSwapErc20(chainId, address) : null;
  return mirror
    ? { ok: true, symbol: mirror.symbol, decimals: mirror.decimals }
    : { ok: false };
}

/**
 * A token a TRADE may name: a verified one (in the registry, with its symbol and
 * decimals), or any well-formed address as an UNVERIFIED one.
 *
 * The registry is the list of tokens Kaleido has verified — it is not a
 * whitelist of what a user may trade. Users trade tokens we have never listed (an
 * Argus launch pasted by address, a token they added themselves), and refusing
 * them here refused the trade, not the risk. The risk in a trade step is who
 * gets the allowance and which contract is called, and those stay pinned
 * (spenderReasons / routerReasons / the Argus router constant) whatever the
 * token. What an unverified token loses is a price: its leg can't carry the USD
 * cap, so a trade must have at least one verified side to be priced by — see
 * `tradePriced`.
 */
function tradeToken(
  chainId: number | undefined,
  address: string,
): { ok: boolean; verified: boolean; symbol?: string; decimals?: number } {
  const t = knownToken(chainId, address);
  if (t.ok) return { ...t, verified: true };
  return { ok: ethers.isAddress(address), verified: false };
}

/**
 * Price a trade by its verified side so the per-action USD cap still binds: the
 * input when it is verified, else the output's floor (`amountOutMin` — a lower
 * bound on what the trade is worth). Neither side verified means nothing to
 * price it by, which is a block rather than an unpriced pass.
 */
function tradePriced(
  inTok: { verified: boolean; symbol?: string },
  outTok: { verified: boolean; symbol?: string },
  amountIn: number | null,
  minOut: number | null,
): {
  reasons: string[];
  notes: string[];
  priced?: { symbol: string; amount: string };
} {
  const notes: string[] = [];
  if (!inTok.verified || !outTok.verified)
    notes.push(
      "one side of this trade is an unverified token (not in Kaleido's verified list) — its contract is not vetted; the trade is priced by the verified side",
    );
  if (inTok.verified && amountIn !== null && amountIn > 0)
    return {
      reasons: [],
      notes,
      priced: { symbol: inTok.symbol!, amount: String(amountIn) },
    };
  if (outTok.verified && minOut !== null && minOut > 0)
    return {
      reasons: [],
      notes,
      priced: { symbol: outTok.symbol!, amount: String(minOut) },
    };
  if (!inTok.verified && !outTok.verified)
    return {
      reasons: [
        "neither side of this trade is a verified token, so it can't be priced against your per-action limit",
      ],
      notes,
    };
  return { reasons: [], notes };
}

/**
 * What the lending market on this chain ACCEPTS, on the side being used.
 *
 * Separate from `knownToken` because it answers a different question, against a
 * different table. `TOKENS` is "what assets exist on this chain"; this is "what
 * will this facet not revert on", which is per-chain owner state. Validating a
 * deposit against the chain registry would pass WETH on Ethereum — a real token,
 * on a market that has never heard of it.
 *
 * It used to resolve against `borrowCurrencies`, and the comment here asserted
 * that the facet "accepts exactly the entries borrowCurrencies returns and
 * reverts on anything else". That was false on all five deployed chains, in both
 * directions: kfUSD is in that list and registered nowhere, wrapped native is
 * registered on all five and in that list nowhere, and native is offered as a
 * loan currency everywhere while being loanable nowhere. So this rule passed
 * plans that revert and would have failed valid ones — the audit that exists to
 * stop a bad plan reaching a signature was reading the marketing list.
 *
 * `side` is required because the two mappings are checked by different functions
 * and differ on four of the five chains. See LendingSide in the registry.
 *
 * Three outcomes, not two. `ok: false` is "not accepted, refuse". `ok: true`
 * with decimals is the normal pass. `ok: true` with NO symbol or decimals is a
 * token the market accepts and this registry cannot describe — accepted, because
 * refusing it would contradict the chain, but with nothing for the caller to
 * check the step's own decimals against, so the callers guard on `undefined`
 * rather than comparing against it.
 *
 * Chain-scoped, and an undefined chainId resolves nothing, which fails closed —
 * the correct outcome when we cannot say which network a token belongs to. A
 * chain whose registration was never recorded fails closed the same way: the
 * refusal message says so, because "we don't know" and "not accepted" are
 * different problems with different fixes.
 */
function lendingToken(
  chainId: number | undefined,
  side: LendingSide,
  address: string,
): {
  ok: boolean;
  symbol?: string;
  decimals?: number;
} {
  const { registered, entry } = registeredLendingAssetAt(
    chainId,
    side,
    address,
  );
  if (!registered) return { ok: false };
  return { ok: true, symbol: entry?.symbol, decimals: entry?.decimals };
}

/**
 * The refusal text for a token the market does not accept on that side.
 *
 * Lists what it does accept, so the model's next attempt can succeed, and
 * distinguishes an unrecorded registration from an empty one — a plan refused
 * because our deploy records are incomplete is our bug, and saying "not
 * accepted" would send someone looking in the wrong place.
 */
function notAcceptedMessage(
  chainId: number | undefined,
  side: LendingSide,
  label: string,
  symbolOrAddress: string,
): string {
  const { known, assets, unnamed } = registeredLendingAssets(chainId, side);
  if (!known) {
    return `${label} ${symbolOrAddress}: we have no record of which assets the lending market accepts on this chain, so this can't be verified. Refused rather than sent to a likely revert.`;
  }
  const names = [...assets.map((a) => a.symbol), ...unnamed];
  const verb = side === "loanable" ? "lendable/borrowable" : "collateral";
  return names.length
    ? `${label} ${symbolOrAddress} is not registered as ${verb} on this chain. Registered: ${names.join(", ")}.`
    : `${label} ${symbolOrAddress}: this chain's lending market has no registered assets yet.`;
}

/**
 * What kfUSD accepts as collateral — a THIRD acceptance set, and not the
 * lending market's.
 *
 * kfUSD.sol keeps its own `supportedCollaterals` mapping, checked in `mint` and
 * `redeem`, written by its own admin call. It has nothing to do with the
 * diamond's `s_priceFeeds` or `s_isLoanable`: USDe is in kfUSD's set on every
 * chain that deployed it and is registered on the diamond on none of them,
 * because no chain we deploy to has a USDe price feed.
 *
 * That is why `mintStable` cannot borrow the lending validator. It did, and the
 * result was a plan the builder produced and the auditor blocked: `stableToken`
 * in build.ts accepts USDE and emits the mint, then this rule looked the address
 * up in the lending currency list, found no USDe there, and said "is not
 * accepted as collateral" about a collateral kfUSD does accept. Dead end for the
 * user, with the refusal naming the wrong reason.
 *
 * The three symbols and their decimals mirror `stableToken` in build.ts
 * deliberately — same set, resolved by address instead of by symbol, so the two
 * cannot disagree about what is mintable.
 */
function stableCollateral(
  chainId: number | undefined,
  address: string,
): { ok: boolean; symbol?: string; decimals?: number } {
  const sc = stableContracts(chainId);
  const a = address.toLowerCase();
  const table: Array<[string | undefined, string, number]> = [
    [sc.USDC, "USDC", 6],
    [sc.USDT, "USDT", 6],
    [sc.USDe, "USDe", 18],
  ];
  const hit = table.find(([addr]) => addr && addr.toLowerCase() === a);
  return hit ? { ok: true, symbol: hit[1], decimals: hit[2] } : { ok: false };
}

/**
 * Pins a protocol contract to the address the registry declares for it.
 *
 * Today the builder fills these from the same constant this checks against, so
 * a mismatch means the plan did not come from the builder. That is exactly the
 * case worth failing on — `auditPlan` takes a `PlanStep[]`, not a builder
 * output, so "the only caller is trustworthy" is a property of the current
 * wiring rather than of the function's contract. Stated plainly because the
 * check is tautological on today's single path and would stop being so the
 * moment a second path exists.
 */
function pinned(
  address: string,
  expected: string | undefined,
  label: string,
): string[] {
  /* No configured address means this contract is not deployed on the chain the
     plan targets. Fail closed: a step pinning a contract the registry cannot
     name is a step built against a chain this app does not serve. */
  if (!expected)
    return [`${label} is not configured on the chain this plan targets`];
  if (!ethers.isAddress(address)) return [`${label} is not a valid address`];
  return address.toLowerCase() === expected.toLowerCase()
    ? []
    : [`${label} is not the ${label} this app deploys against`];
}

/** Addresses that must simply be real and not the zero address. */
function requireAddresses(step: PlanStep, ...fields: string[]): string[] {
  const reasons: string[] = [];
  for (const field of fields) {
    const v = str(step[field]);
    if (!ethers.isAddress(v)) reasons.push(`${field} is not a valid address`);
    else if (/^0x0+$/i.test(v)) reasons.push(`${field} is the zero address`);
  }
  return reasons;
}

/**
 * Every contract THIS CHAIN deploys, keyed by lowercase address.
 *
 * Strictly per chain, and that is what separates it from `protocolAddresses`
 * below. Two rules need "is this one of our contracts?" and they need opposite
 * error behaviour from an over-broad answer:
 *
 *  - `approve` pins its spender against this set. Over-broad here is a hole — an
 *    address belonging to another chain's deployment must NOT be accepted, since
 *    that is exactly the mixed-chain plan the pin exists to stop.
 *  - `transfer` refuses a send into `protocolAddresses`. Over-broad there is
 *    safe: refusing to send funds into another chain's diamond costs nothing,
 *    because nobody wants to do that either.
 *
 * Non-address fields the registry carries (oracleKind, poolInitCodeHash) drop out
 * on the isAddress guard rather than being added as junk keys.
 *
 * `STAKING_CONTRACTS` used to be folded in on top of this, because KLD had no
 * ERC20 and so kld/stKLD/kldVault were absent from DEPLOYMENTS and would not
 * have been recognisable as ours. They are recorded per chain now, so the loop
 * below already carries them — and the fold was the over-broad case the `approve`
 * rule above exists to prevent, since those three literals belonged to one chain
 * and were added to every chain's set.
 */
function ownContracts(chainId: number | undefined): Map<string, string> {
  const out = new Map<string, string>();
  const add = (label: string, address: string | undefined) => {
    if (address && ethers.isAddress(address))
      out.set(address.toLowerCase(), label);
  };
  for (const [label, address] of Object.entries(getContracts(chainId)))
    add(`the ${label} contract`, address);
  return out;
}

/**
 * Every contract this deployment owns, keyed by lowercase address.
 *
 * One rule uses it — `transfer` — and only to refuse. A plain send into any of
 * these is an unrecoverable loss: none of them has a sweep, a rescue call or a
 * `receive()` that credits the sender for a balance which arrived outside the
 * call that was meant to bring it. The funds sit there owned by a contract with
 * no code path that will ever move them again.
 *
 * Read from the registry and envVars rather than written out, so a redeploy that
 * moves an address cannot silently empty the set. Unset env vars and malformed
 * values are dropped instead of being allowed through as the string
 * "undefined" — an entry that matches nothing while reading as though it were
 * checked is the failure mode this whole file is written against.
 *
 * The envVars entries are deliberately NOT chain-scoped and are only sound here
 * because this set is used to refuse. Do not reuse it to authorise anything —
 * `ownContracts` is the per-chain set for that.
 *
 * The staking contracts of EVERY chain are folded in for the same reason, and
 * they replace an `envVars.vaultAddress` entry that was never set — so until now
 * a plain send into a KLD vault was not refused at all. Over-broad is the point:
 * a user on Sepolia has no reason to transfer into Base Sepolia's vault either,
 * and each of the three is a contract with no rescue path. `kldVault` and `kld`
 * hold real balances (staked principal and the faucet's float), which makes an
 * accidental send there exactly as unrecoverable as one into the diamond.
 *
 * Built per call rather than at import. The cost is twenty string compares on a
 * step that is about to make a price call anyway, and it buys independence from
 * import order: auditor.test.ts sets its env vars before dynamically importing
 * this module precisely because module-level reads would otherwise miss them.
 */
function protocolAddresses(chainId: number | undefined): Map<string, string> {
  const out = ownContracts(chainId);
  const add = (label: string, address: string | undefined) => {
    if (address && ethers.isAddress(address))
      out.set(address.toLowerCase(), label);
  };

  add("the Kaleido diamond", envVars.lendbitDiamondAddress);
  add("the token faucet", envVars.faucetAddress);
  add("the MasterChef contract", envVars.masterChefAddress);
  add("the protocol contract", envVars.protocolAddress);

  for (const [id, contracts] of Object.entries(DEPLOYMENTS)) {
    const suffix = Number(id) === chainId ? "" : ` on chain ${id}`;
    add(`the KLD staking vault${suffix}`, contracts.kldVault);
    add(`the stKLD token${suffix}`, contracts.stKLD);
    add(`the KLD token${suffix}`, contracts.kld);
  }

  return out;
}

/**
 * The recipient of a send: the one address in this system a model supplies.
 *
 * Everything else an intent addresses is filled in server-side from the registry
 * for exactly that reason, and the checks below are what stands in for the
 * registry lookup that cannot exist here — there is no table of the user's
 * counterparties to validate against. So this proves the negatives instead: not
 * a burn, not a sentinel, not one of our own contracts, not a token.
 *
 * What it cannot prove is the only thing that ultimately matters — that this is
 * the address the user meant. Hence the note the rule attaches.
 */
function recipientReasons(
  to: string,
  tokenAddress: string,
  chainId: number | undefined,
): string[] {
  /*
   * getAddress, not isAddress, and the difference is the point: ethers asserts
   * the EIP-55 checksum only for MIXED-case input (address.js:118), so this
   * catches a mistyped digit in `0xAbC…` and cannot catch one in `0xabc…` —
   * a lowercased address is a valid address with no checksum left to verify.
   * That is why the typed path preserves the case the user typed all the way
   * from the parser (see detectRecipient in fromCommand.ts) rather than relying
   * on a downstream check like this one.
   *
   * Tautological on today's only path, where build.ts has already run
   * getAddress and written back its checksummed output — and kept anyway, for
   * the reason `pinned` above states: auditPlan takes a PlanStep[], not a
   * builder result, so "the caller is trustworthy" is a fact about the current
   * wiring rather than a property of this function.
   */
  let recipient: string;
  try {
    recipient = ethers.getAddress(to);
  } catch {
    /* Returned alone. Every check below compares against this address, so
       reporting five consequences of one unusable field is noise. */
    return [`recipient ${to || "(none)"} is not a valid address`];
  }

  const reasons: string[] = [];
  const lower = recipient.toLowerCase();

  if (/^0x0+$/i.test(recipient))
    reasons.push("recipient is the zero address — the funds would be burned");

  /* Neither sentinel is a wallet. ADDRESS_1 is also the ecrecover precompile,
     so a send there is not merely lost, it is lost to something that will
     never have an owner. */
  for (const p of ["dex", "lending"] as Protocol[]) {
    if (isNativeSentinel(recipient, p)) {
      reasons.push(
        `recipient is the ${p} native-currency sentinel, which is a protocol convention and not an account`,
      );
      break;
    }
  }

  /* The token's own contract. Checked before the general token check below so
     the message names the specific mistake — pasting the token address into the
     recipient field is the commonest way this goes wrong. */
  if (tokenAddress && lower === tokenAddress.toLowerCase())
    reasons.push(
      "recipient is the token's own contract, so the tokens would be burned",
    );
  else {
    const asToken = chainTokenByAddress(chainId, recipient);
    if (asToken)
      reasons.push(
        `recipient is the ${asToken.symbol} token contract, not a wallet`,
      );
  }

  const ours = protocolAddresses(chainId).get(lower);
  if (ours)
    reasons.push(
      `recipient is ${ours} — it has no way to return funds sent to it directly`,
    );

  return reasons;
}

/**
 * Base units, as a string of digits.
 *
 * `repayLoan` and `decreasePoolLiquidity` carry raw contract figures, not human
 * amounts, and the distinction is load-bearing: a repayment rounded to a human
 * number underpays and leaves the loan open. Parsing with `num` would accept
 * "1e18" and "1.5", both of which are wrong shapes for a uint256 argument.
 */
function rawUnits(v: unknown): string | null {
  const s = str(v);
  return /^\d+$/.test(s) && BigInt(s) > BigInt(0) ? s : null;
}

/** A whole-number id, as the contracts index them. */
function idOf(v: unknown): number | null {
  const n = num(v);
  return n !== null && Number.isInteger(n) && n >= 0 ? n : null;
}

/**
 * A unix-seconds deadline that has not passed and is not absurd.
 *
 * The upper bound catches the unit error this field invites: a millisecond
 * timestamp is ~1000× too large and lands somewhere past the year 50000, which
 * a contract will happily store as a loan that never matures.
 */
const TEN_YEARS_SEC = 10 * 365 * 86_400;
function futureUnix(v: unknown, label: string): string[] {
  const t = num(v);
  const now = Math.floor(Date.now() / 1000);
  if (t === null) return [`${label} is missing`];
  if (t <= now) return [`${label} is in the past`];
  if (t > now + TEN_YEARS_SEC)
    return [`${label} is over ten years out — check the units`];
  return [];
}

/**
 * A whole-percent interest rate, per the contract's formatInterestRate.
 *
 * The ceiling is a unit-error guard, not a policy cap: a model that means 5 and
 * emits 500 produces a loan nobody would knowingly sign, and the two are
 * indistinguishable by shape. A user who genuinely wants a three-digit rate can
 * still post it from the Borrow page.
 */
function interestReasons(v: unknown): string[] {
  const pct = num(v);
  if (pct === null) return ["interest rate is missing"];
  if (pct < 0) return ["interest rate is negative"];
  if (pct > 100) return [`interest rate of ${pct}% looks like a unit error`];
  return [];
}

/** A positive human amount, or null. */
function positive(v: unknown): number | null {
  const n = num(v);
  return n !== null && n > 0 ? n : null;
}

/**
 * The Diamond every lending and delegation step is sent to.
 *
 * Pinned to the REGISTRY's diamond for the chain the plan targets, falling back
 * to `envVars.lendbitDiamondAddress` only where the registry has none.
 *
 * The order matters and used to be the other way round. The env var is a single
 * `NEXT_PUBLIC_KALEIDO_DIAMOND_ADDRESS` for every chain — the same defect that
 * retired NEXT_PUBLIC_TOKENFAUCET_ADDRESS — and the five deployed testnets have
 * five distinct diamonds. Pinning against it therefore did the opposite of its
 * job on four chains out of five: it would reject a step carrying the CORRECT
 * diamond for the wallet's chain because that address is not the one global
 * value. The fallback is kept because a chain absent from DEPLOYMENTS still
 * deserves the shape check the env var can give it.
 *
 * Not fail-closed when neither is known, because that is a separate failure with
 * a clearer message: the builder writes `undefined` into the field and
 * `requireAddresses` reports the field, rather than this reporting a mismatch
 * against nothing.
 */
function diamondReasons(step: PlanStep, chainId: number | undefined): string[] {
  const reasons = requireAddresses(step, "diamond");
  const expected =
    getContracts(chainId).diamond ?? envVars.lendbitDiamondAddress;
  if (reasons.length === 0 && expected) {
    return pinned(str(step.diamond), expected, "diamond");
  }
  return reasons;
}

/**
 * The V3 router an `approve` authorises and a `swap` calls.
 *
 * This did not exist, and its absence was the one place the auditor let a
 * mixed-chain plan through rather than blocking it. Measured before the fix: a
 * swap on Base Sepolia passed with Base's USDC, Base's WETH and *Sepolia's*
 * router as the approve spender, because the `swap` rule checked only the tokens
 * and the `approve` rule reasoned it could do no better than a shape check —
 * "DEPLOYMENTS is still empty", true when that comment was written and false
 * now that the registry carries a distinct router for all five chains.
 *
 * The spender is the address that gains the right to move the user's funds, so a
 * wrong one is not a reverted transaction — the approve SUCCEEDS, because
 * granting an allowance is an ERC20 storage write that never touches the
 * spender. The user ends up with a standing allowance to an address they never
 * chose, and only the swap after it fails. That is why this is pinned to an
 * address rather than shape-checked.
 *
 * Absent from the registry means no V3 router on the chain this plan targets, so
 * a swap there cannot be honoured by anything: fail closed via `pinned`.
 */
/** True when `address` is a router this app deliberately routes THROUGH on this
 *  chain but did not deploy — an external fallback venue (Uniswap V3 on
 *  Robinhood). It is an explicit allow-list from venues.ts, never an address a
 *  quote handed us, so admitting it widens what a swap may call to a small
 *  curated set and nothing the model can name. */
function isFallbackVenueRouter(
  chainId: number | undefined,
  address: string,
): boolean {
  const a = address.toLowerCase();
  return fallbackVenues(chainId).some((v) => v.router.toLowerCase() === a);
}

function routerReasons(step: PlanStep, chainId: number | undefined): string[] {
  const reasons = requireAddresses(step, "spender");
  if (reasons.length > 0) return reasons;
  const spender = str(step.spender);
  const ours = getContracts(chainId).v3Router;
  if (ours && spender.toLowerCase() === ours.toLowerCase()) return [];
  /* A vetted external venue is the fallback the mainnet plan routes unseeded
     tokens through — the same allow-list the approve step above admits. */
  if (isFallbackVenueRouter(chainId, spender)) return [];
  /* Fail closed: neither our router nor a venue router on the plan's chain. */
  return [
    ours || fallbackVenues(chainId).length > 0
      ? "spender is not a router this app routes through on the chain this plan targets"
      : "spender is not configured on the chain this plan targets",
  ];
}

/**
 * `nativeIn` / `nativeOut` against the ends of the path they claim to describe.
 *
 * BOTH FLAGS ARE INSTRUCTIONS TO THE RESOLVER, not annotations. `nativeIn` puts
 * `value: amountIn` on the transaction; `nativeOut` wraps the swap in a
 * `multicall` that sends the output to the router and then calls `unwrapWETH9`.
 * Either one paired with the wrong token is a loss rather than a revert, which is
 * why they are pinned here and not merely shape-checked:
 *
 *   - `nativeIn` with an ERC20 input. The router pulls the ERC20 through the
 *     allowance as normal and the attached `value` is never spent, so it sits in
 *     the router's balance — and `PeripheryPayments.refundETH()` is unpermissioned
 *     and sends the router's whole ETH balance to whoever calls it. The swap
 *     succeeds and the ETH is gone to the next caller.
 *   - `nativeOut` with a non-WETH output. `unwrapWETH9` withdraws the router's
 *     WETH9 balance, so the output token stays in the router — the user pays, the
 *     swap fills, and the proceeds are left behind for the same sweep.
 *
 * So the check is: a native end must name this chain's wrapped native, and the
 * end it names must be the end of the path the money actually leaves or arrives
 * at. `wrappedNative` absent means the substitution that produced these flags
 * could not have run here, so fail closed.
 */
function nativeFlagReasons(
  step: PlanStep,
  chainId: number | undefined,
  ends: { in: string; out: string },
): string[] {
  const nativeIn = step.nativeIn === true;
  const nativeOut = step.nativeOut === true;
  if (!nativeIn && !nativeOut) return [];

  const wrapped = getContracts(chainId).wrappedNative;
  if (!wrapped)
    return [
      "the swap is marked as paying or receiving the chain's own currency, but no wrapped native is recorded on this chain",
    ];

  const reasons: string[] = [];
  const is = (a: string) => a.toLowerCase() === wrapped.toLowerCase();

  if (nativeIn && !is(ends.in))
    reasons.push(
      `marked as paying with the chain's own currency, but the swap spends ${ends.in} rather than the wrapped native ${wrapped}`,
    );
  if (nativeOut && !is(ends.out))
    reasons.push(
      `marked as receiving the chain's own currency, but the swap buys ${ends.out} rather than the wrapped native ${wrapped}`,
    );
  return reasons;
}

/**
 * The spender an `approve` authorises — any of THIS chain's own contracts, plus
 * the one vetted bridge router.
 *
 * Pinned to a set rather than to one address, and that breadth is measured
 * rather than conceded. `approve` precedes four different products: a swap
 * approves the V3 router, depositCollateral approves the diamond, mintStable
 * approves the kfUSD minter, stake approves the KLD vault. Pinning it to
 * `v3Router` alone — which is what this replaced — blocked `deposit` on four
 * chains and `mint` on all five, with "spender is not the spender this app
 * deploys against" against the diamond we ourselves deployed. That fix for the
 * mixed-chain swap was correct about the danger and wrong about the pin: it
 * assumed the only thing an approve precedes is a swap.
 *
 * The narrow pin stays where it belongs. `swap` still checks its own `spender`
 * through `routerReasons`, so an approve/swap pair can only be honoured if the
 * swap leg names the router exactly — this rule widens what an approve may
 * authorise, it does not widen what a swap may call.
 *
 * `ownContracts` and not `protocolAddresses`, because this rule AUTHORISES. The
 * latter folds in chain-blind env vars, and accepting one of those here would
 * re-open the exact hole: `NEXT_PUBLIC_KALEIDO_DIAMOND_ADDRESS` holds Sepolia's
 * diamond, so a BSC plan approving it would pass while granting an allowance to
 * an address holding no code on the user's chain.
 *
 * THE ONE ADDRESS HERE THAT IS NOT OURS is the bridge router, and it is the
 * loosening an ERC20 bridge needed: a token leg has to approve the provider's
 * router, which no Kaleido deployment contains. It is admitted through
 * `isKnownBridgeSpender` — one fixed address, the same table the resolver built
 * the step from, read by both for the reason the canonical `to` check exists.
 * What that gives up is stated rather than buried: the address is chain-blind
 * (LI.FI deploys the same one everywhere, so there is no per-chain fact to
 * check), and it is admitted for ANY approve rather than only one paired with a
 * bridge, because these rules see one step at a time. The residual is an
 * allowance to one widely-used contract, bounded by the per-action cap — and the
 * `bridge` rule holds the part this cannot: that the router being approved is
 * the router the transaction actually calls.
 *
 * Returns a note when it admits one, because an approve to a third party is not
 * the same thing as an approve to our own diamond and must not read as one.
 *
 * Fails closed on an empty set. A chain with no contracts recorded cannot have a
 * legitimate spender, and "cannot be checked" is the honest reason rather than
 * silently approving.
 */
function spenderReasons(
  step: PlanStep,
  chainId: number | undefined,
): { reasons: string[]; note?: string } {
  const reasons = requireAddresses(step, "spender");
  if (reasons.length > 0) return { reasons };

  const spender = str(step.spender);
  const ours = ownContracts(chainId);

  /* Bridge approvals are intentionally allowed on chains where Kaleido has no
     product deployment (for example Base mainnet).  Check the fixed bridge
     allowlist before the local-contract guard; otherwise a legitimate CCTP or
     LI.FI approval is rejected with the misleading "no Kaleido contracts"
     error before its vetted spender can be considered. */
  if (
    isKnownBridgeSpender(spender) ||
    isKnownSynthraExternalSpender(chainId, spender)
  )
    return {
      reasons: [],
      note: "this approves a bridge provider's router, not a Kaleido contract — it is the one outside address this app authorises, and only a bridge step should be pairing it",
    };

  /* An Argus trade's first step approves the input token to Uniswap's canonical
     Permit2, which no Kaleido deployment contains. Admitted on Arc only, and
     only as a hop: Permit2 moves nothing by itself — the `permit2Approve` rule
     pins the one spender it may then authorise to Argus's UniversalRouter, and
     the paired `argusSwap` carries the notional and the USD cap. Without this
     every Argus buy and sell failed closed at its very first step. */
  if (
    chainId === ARGUS_CHAIN_ID &&
    spender.toLowerCase() === PERMIT2.toLowerCase()
  )
    return {
      reasons: [],
      note: "this approves Uniswap's Permit2, the allowance hub an Argus v4 swap pulls from — not a Kaleido contract; the next step can only hand that allowance to the Argus UniversalRouter",
    };

  if (
    isKnownSwapRouter(chainId, spender) ||
    isKnownFlyTradeRouter(chainId, spender) ||
    isKnownLifiSwapRouter(chainId, spender) ||
    isKnownZeroxRouter(chainId, spender) ||
    isSynthraRouter(chainId, spender) ||
    isKnownElysiumLaunchRouter(chainId, spender)
  )
    return {
      reasons: [],
      note: "this approves a recognised external aggregator router (KyberSwap or Fly.trade) on a chain where Kaleido runs no pools of its own — not a Kaleido contract, and only an aggregator swap should be pairing it",
    };

  if (ours.size === 0)
    return {
      reasons: [
        `spender cannot be verified: no Kaleido contracts are recorded on chain ${chainId ?? "(none)"}`,
      ],
    };

  if (ours.get(spender.toLowerCase())) return { reasons: [] };
  if (isFallbackVenueRouter(chainId, spender))
    return {
      reasons: [],
      note: "this approves an external DEX router this app routes through as a fallback for a token not in Kaleido's own pools — from the venues allow-list, not a Kaleido contract",
    };

  return {
    reasons: [
      "spender is not a Kaleido contract on the chain this plan targets",
    ],
  };
}

/** Spread-ready `priced`, so the rules below stay one expression each. */
function priceIf(
  symbol: string | undefined,
  amount: number | null,
): Pick<Shape, "priced"> {
  return symbol && amount !== null
    ? { priced: { symbol, amount: String(amount) } }
    : {};
}

/**
 * Per-kind structural rules.
 *
 * `intentsFromChat` validates only that `kind` is registered, so a step can
 * reach a resolver with its other fields missing entirely — and the tool
 * catalog makes that concrete rather than theoretical: the `swap` tool asks the
 * model for five fields, while the `swap` Intent needs nine. `amountOutMin`,
 * `fee` and both decimals are never emitted. A swap carrying no `amountOutMin`
 * is a swap with no slippage floor, which is the single most expensive shape a
 * plan can have and the one a sandwich bot is looking for.
 *
 * So each rule returns the reasons a step is unsafe, and the amount to price.
 * Returning `[]` means structurally sound, not "safe" — the caps run after.
 */
interface Shape {
  /** Blocking reasons; empty when the step is well-formed. */
  reasons: string[];
  /**
   * Caveats that do not block, for checks this table knows it cannot make.
   *
   * The file's existing doctrine, applied to the rules themselves: an unchecked
   * step must never be silently indistinguishable from a checked one. A
   * collateral withdrawal is the case that needs it — it lowers health factor,
   * and `minHealthFactor` cannot be evaluated without reading the position,
   * which these synchronous rules deliberately cannot do.
   */
  notes?: string[];
  /** What to value in USD, when there is something to value. */
  priced?: { symbol: string; amount: string };
  /**
   * Further legs of the same step, valued alongside `priced`.
   *
   * Exists for `mintPoolPosition`, the one kind that moves two different tokens
   * out of the wallet in a single transaction. Pricing only the first leg would
   * have left the second outside the per-action cap entirely — a $100 limit would
   * pass a position that deposits $99 of USDC and any amount of WETH beside it —
   * and pricing the larger of the two is not available to these rules, which are
   * synchronous and cannot reach an oracle. So every leg is declared and the
   * caller sums them.
   */
  pricedAlso?: { symbol: string; amount: string }[];
  /**
   * A swap's two legs, for the market-rate check in `auditPlan`.
   *
   * Separate from `priced` because that check needs a price for BOTH sides and
   * these rules are synchronous — no rule in this table can reach an oracle, by
   * design, so that they stay unit-testable without a network.
   */
  swap?: {
    /**
     * Overrides `limits.slippageBps` for this step alone.
     *
     * Exists for `placeOrder`, where the two numbers measure different things.
     * A slippage tolerance bounds how far execution may drift from a price the
     * MARKET quoted. A resting order has no such quote: its floor is a price the
     * maker chose, and the proceeds go to the maker, so "buy the dip 20% down"
     * is a correct order rather than a 20% loss. Measuring it against the
     * default 0.5% would refuse the orders the feature exists to place.
     *
     * So the rule sets its own, far wider, sanity bound. What survives at that
     * width is the floor nobody chose - a `minOut` off by 1e12 from crossed
     * decimals, or a near-zero floor that hands the fill price to the filler.
     * The check still has to run here rather than in the rule, because it needs
     * a USD price for both sides and these rules are synchronous by design.
     */
    toleranceBps?: number;
    inSymbol: string;
    outSymbol: string;
    amountIn: number;
    minOut: number;
    /**
     * Every pool the route passes through, in hundredths of a bip.
     *
     * Carried because the check downstream measures the gap between what goes
     * in and what the floor guarantees, and the pools' own fees are part of
     * that gap — a deterministic part, quoted up front, that no tolerance can
     * reduce. Without these the check compares a number containing the fees
     * against a limit that was never meant to cover them: one 0.30% pool
     * spends 30 of a 50 bps tolerance before the trade has any price impact at
     * all, and a two-hop route through two of them exceeds it outright while
     * being correctly priced. See `excessBps` in auditPlan.
     */
    fees: number[];
  };
}

type Auditor = (
  step: PlanStep,
  chainId: number | undefined,
  limits: Guardrails,
) => Shape;

/**
 * Keyed by `IntentKind`, so a new intent without a rule does not compile.
 *
 * This replaces a membership test against `EXECUTE_TOOLS` that had quietly
 * stopped meaning anything. That set holds tool names, and tool names used to
 * equal intent kinds because providers spread a tool call straight into
 * `{kind: toolName, ...args}`. Once tools became thin verbs and the builder
 * started producing intents, the two vocabularies diverged — `deposit` the verb
 * builds `depositCollateral` the intent — and a set of verbs checked against a
 * kind matched only the four names that happen to coincide. Fail-closed, so the
 * symptom was a refusal rather than a hole, but it refused nearly everything.
 *
 * The type is the fix, not another set: the reason to consult a second table was
 * to catch a kind with no rule, and a total record cannot have one.
 */
export const AUDITORS: Record<IntentKind, Auditor> = {
  swap: (s, chainId, limits) => {
    const reasons: string[] = [];
    const tokenIn = str(s.tokenIn);
    const tokenOut = str(s.tokenOut);
    const inTok = tradeToken(chainId, tokenIn);
    const outTok = tradeToken(chainId, tokenOut);

    if (!inTok.ok)
      reasons.push(`input is not a token address: ${tokenIn || "(none)"}`);
    if (!outTok.ok)
      reasons.push(`output is not a token address: ${tokenOut || "(none)"}`);
    if (tokenIn && tokenIn.toLowerCase() === tokenOut.toLowerCase())
      reasons.push("input and output token are the same");

    const amountIn = num(s.amountIn);
    if (amountIn === null || amountIn <= 0)
      reasons.push("swap amount is missing or not positive");

    /* The slippage floor. Absent means unbounded, so this is a block and not a
       default: silently filling in a floor would put a number the user never
       chose onto a transaction they are about to sign. */
    const minOut = num(s.amountOutMin);
    if (minOut === null)
      reasons.push(
        "no minimum output — the swap would execute at any price. Slippage protection is required.",
      );

    /* Decimals are declared data. A missing value is not a cosmetic gap: USDC
       at 6 read as 18 misprices by 10^12, and the resolver parses with it. */
    if (num(s.decimalsIn) === null || num(s.decimalsOut) === null)
      reasons.push(
        "token decimals are missing, so the amount cannot be parsed",
      );

    if (num(s.fee) === null) reasons.push("no pool fee tier");

    /* The router this swap is sent to, pinned to the chain the plan targets.
       Nothing checked it before, which is how a plan carrying Base's tokens and
       Sepolia's router passed: the token rules above are chain-scoped and were
       both satisfied, and no rule looked at the contract in between. The swap
       and the approve before it carry the same `spender` by construction
       (build.ts uses one variable for both), so pinning it in both places is not
       redundant — a plan can contain either step alone. */
    reasons.push(...routerReasons(s, chainId));

    /* And whether either end is the chain's own currency, which decides whether
       the resolver attaches `value` and whether it unwraps afterwards. There is
       no approve to pin when `nativeIn`: build.ts omits it, because an allowance
       on the native sentinel cannot be granted and asking for one throws. */
    reasons.push(
      ...nativeFlagReasons(s, chainId, { in: tokenIn, out: tokenOut }),
    );

    const price = tradePriced(inTok, outTok, amountIn, minOut);
    reasons.push(...price.reasons);

    return {
      reasons,
      ...(price.notes.length > 0 ? { notes: price.notes } : {}),
      ...(price.priced ? { priced: price.priced } : {}),
      /* Handed up for the slippage check, which needs both sides priced and so
         cannot run here. Only when the step is otherwise sound — checking the
         rate on a malformed swap would report a second failure caused by the
         first. */
      ...(reasons.length === 0 &&
      inTok.verified &&
      outTok.verified &&
      amountIn !== null &&
      minOut !== null
        ? {
            swap: {
              inSymbol: inTok.symbol!,
              outSymbol: outTok.symbol!,
              amountIn,
              minOut,
              /* One pool, one fee. Non-null here: `reasons.length === 0`
                 includes the `no pool fee tier` check above. */
              fees: [num(s.fee)!],
            },
          }
        : {}),
    };
  },

  /*
   * A route through several pools.
   *
   * Everything the single-hop rule checks, plus the two things a path adds: every
   * token on the way through has to be one this chain knows, and the encoded
   * bytes have to be the pools the step names.
   *
   * THE PATH CHECK IS THE POINT OF THIS RULE. `exactInput` takes a packed byte
   * string, and nobody — user, model or reviewer — can look at 66 hex characters
   * and tell whether they encode WETH→USDC→KLD or WETH→(something)→KLD. So the
   * rule re-encodes from `hops`, which are the fields the confirmation row was
   * rendered from, and requires the result to equal `path` exactly. A mismatch is
   * the failure with no revert behind it: the swap succeeds, through pools nobody
   * approved, and the only symptom is an output the user did not expect. The
   * resolver makes the same comparison again at signing time, because these two
   * checks guard different moments — a plan can be audited and then edited.
   *
   * A one-hop path is refused rather than accepted as a degenerate case: the
   * `swap` kind exists for that, it is the shape with a per-pool price limit, and
   * two kinds able to describe the same transaction is two rules to keep in step.
   */
  swapMultiHop: (s, chainId, limits) => {
    const reasons: string[] = [];

    const hops = Array.isArray(s.hops) ? s.hops : null;
    if (!hops || hops.length < 2) {
      /* Returned early: every check below reads the hops, and reporting eight
         further failures caused by their absence buries the one that matters. */
      return {
        reasons: [
          hops
            ? "a multi-hop route needs at least two pools — a single pool is an ordinary swap"
            : "the route's pools are missing",
        ],
      };
    }

    /* Each hop's own shape, and that consecutive hops actually join. A path
       whose second leg starts from a token the first leg does not produce is not
       a route at all; the router would revert, but the summary would already
       have claimed a conversion that never happens. */
    const legs = hops.map((h) => (h ?? {}) as Record<string, unknown>);
    const addresses: string[] = [];
    const fees: number[] = [];
    legs.forEach((h, idx) => {
      const tokenIn = str(h.tokenIn);
      const tokenOut = str(h.tokenOut);
      const inTok = knownToken(chainId, tokenIn);
      const outTok = knownToken(chainId, tokenOut);
      if (!inTok.ok)
        reasons.push(
          `hop ${idx + 1}: unrecognised input token ${tokenIn || "(none)"}`,
        );
      if (!outTok.ok)
        reasons.push(
          `hop ${idx + 1}: unrecognised output token ${tokenOut || "(none)"}`,
        );
      if (tokenIn && tokenIn.toLowerCase() === tokenOut.toLowerCase())
        reasons.push(`hop ${idx + 1}: input and output token are the same`);

      const fee = num(h.fee);
      if (fee === null || !isTradedTier(fee)) {
        reasons.push(
          `hop ${idx + 1}: ${fee === null ? "no pool fee tier" : `the ${fee / 10_000}% tier isn't one this DEX has a pool for`}`,
        );
      } else {
        fees.push(fee);
      }

      if (idx === 0) addresses.push(tokenIn);
      addresses.push(tokenOut);

      if (
        idx > 0 &&
        tokenIn &&
        str(legs[idx - 1].tokenOut).toLowerCase() !== tokenIn.toLowerCase()
      ) {
        reasons.push(
          `hop ${idx + 1} starts from a token hop ${idx} doesn't produce, so this isn't a single route`,
        );
      }
    });

    /* The route may not double back. A path that visits a token twice can be a
       legitimate arbitrage cycle, and it is not what any caller here builds — so
       it is refused rather than priced, because a cycle's `amountOutMin` says
       nothing about what the user receives. */
    const seen = new Set<string>();
    for (const a of addresses) {
      const key = a.toLowerCase();
      if (key && seen.has(key)) {
        reasons.push("the route passes through the same token twice");
        break;
      }
      seen.add(key);
    }

    const first = knownToken(chainId, str(legs[0].tokenIn));
    const last = knownToken(chainId, str(legs[legs.length - 1].tokenOut));

    const amountIn = num(s.amountIn);
    if (amountIn === null || amountIn <= 0)
      reasons.push("swap amount is missing or not positive");

    /* Identical to the single-hop rule, and more load-bearing here: `exactInput`
       has no `sqrtPriceLimitX96`, so on a path this is the ONLY protection the
       transaction carries. */
    const minOut = num(s.amountOutMin);
    if (minOut === null)
      reasons.push(
        "no minimum output — the swap would execute at any price. Slippage protection is required.",
      );

    if (num(s.decimalsIn) === null || num(s.decimalsOut) === null)
      reasons.push(
        "token decimals are missing, so the amount cannot be parsed",
      );

    reasons.push(...routerReasons(s, chainId));

    /* The native flags against the ends of the PATH, not against `symbolIn` /
       `symbolOut` — those hold the user's own symbol by design, so on a native
       swap they say ETH while the path says WETH and comparing them would refuse
       every correct plan. `addresses` is built above from the hops in order, so
       its first and last entries are the tokens the money really leaves from and
       arrives at. */
    reasons.push(
      ...nativeFlagReasons(s, chainId, {
        in: addresses[0] ?? "",
        out: addresses[addresses.length - 1] ?? "",
      }),
    );

    /* The bytes against the pools. Only attempted once the hops themselves are
       sound — re-encoding a malformed route reports a mismatch caused by the
       malformation rather than a substituted path. */
    if (reasons.length === 0) {
      const encoded = encodeV3Path(addresses, fees);
      if (encoded === "0x") {
        reasons.push("the route's pools don't encode to a valid path");
      } else if (encoded !== str(s.path).toLowerCase()) {
        reasons.push(
          "the encoded path doesn't match the pools this step names — the transaction would route somewhere other than the summary says",
        );
      }
    }

    return {
      reasons,
      ...(first.ok && amountIn !== null && amountIn > 0
        ? { priced: { symbol: first.symbol!, amount: String(amountIn) } }
        : {}),
      ...(reasons.length === 0 &&
      first.ok &&
      last.ok &&
      amountIn !== null &&
      minOut !== null
        ? {
            swap: {
              inSymbol: first.symbol!,
              outSymbol: last.symbol!,
              amountIn,
              minOut,
              /* Collected hop by hop above, and every one validated against
                 `isTradedTier` — so this is the real cost of the route, not a
                 default. The slippage check subtracts their sum. */
              fees,
            },
          }
        : {}),
      /* Said out loud, because it is a real difference from a direct swap that
         the user is paying for: the fee is charged once per pool, so a two-hop
         route concedes both tiers. The slippage check in auditPlan now accounts
         for them rather than counting them against the tolerance, so this is
         disclosure and not a warning. */
      ...(reasons.length === 0
        ? {
            notes: [
              `this routes through ${legs.length} pools, so ${legs.length} fee tiers are charged (${fees
                .map((f) => `${f / 10_000}%`)
                .join(" + ")})`,
            ],
          }
        : {}),
    };
  },

  approve: (s, chainId) => {
    const reasons: string[] = [];
    const token = str(s.token);
    /* Any token the user holds may be approved — an unverified one (not in the
       registry) included, which is how a sell of a token we never listed gets
       its allowance. The token is the user's own; what an approve can get wrong
       is the SPENDER, pinned below. An unverified approve is unpriced: the trade
       it precedes carries the USD cap (see tradePriced). */
    const tok = tradeToken(chainId, token);
    if (!tok.ok) reasons.push(`not a token address: ${token || "(none)"}`);
    const unverifiedNote =
      tok.ok && !tok.verified
        ? [
            "this approves an unverified token (not in Kaleido's verified list) — only the spender is vetted",
          ]
        : [];

    /* The spender is the address that gains the right to move the user's funds,
       so it is pinned to the set of contracts THIS chain deploys rather than
       merely shape-checked. This used to say "DEPLOYMENTS is still empty, so the
       strongest available check is that it is a real address" — true then, and
       the reason a Base Sepolia swap could be approved against Sepolia's router.

       Pinned to the set and not to `v3Router`: an approve precedes four
       different products, so a single-address pin here blocked `deposit` on four
       chains and `mint` on all five against our own diamond. The paired step
       still pins its own address narrowly — a swap must name the router, a
       bridge must name the router it calls — so nothing is loosened about what
       the allowance is then used for.

       An approve is the step where a wrong spender does lasting damage, because
       it succeeds regardless: the allowance is written to the token, which never
       calls the spender to find out if it exists. */
    const spender = spenderReasons(s, chainId);
    reasons.push(...spender.reasons);

    /* An UNLIMITED grant is only ever to Permit2 on Arc. Permit2 is a gate, not
       a spender: it moves nothing unless a separate, expiring Permit2 allowance
       names a router (the `permit2Approve` rule caps that at ~30 days and pins
       it to Argus's router). An open-ended allowance to anything else is a
       standing right to drain the token, and no plan here needs one. */
    if (
      s.unlimited === true &&
      !(
        chainId === ARGUS_CHAIN_ID &&
        str(s.spender).toLowerCase() === PERMIT2.toLowerCase()
      )
    )
      reasons.push("an unlimited approval is only granted to Permit2 on Arc");

    const amount = num(s.amount);
    if (amount === null || amount <= 0)
      reasons.push("approval amount is missing or not positive");
    if (num(s.decimals) === null) reasons.push("token decimals are missing");

    const notes = [...(spender.note ? [spender.note] : []), ...unverifiedNote];
    return {
      reasons,
      ...(notes.length > 0 ? { notes } : {}),
      ...(tok.verified && amount !== null && amount > 0
        ? { priced: { symbol: tok.symbol!, amount: String(amount) } }
        : {}),
    };
  },

  stake: (s, chainId) => {
    const reasons: string[] = [];
    const token = str(s.token);
    const tok = knownToken(chainId, token);
    if (!tok.ok) reasons.push(`unrecognised token ${token || "(none)"}`);
    for (const field of ["vault", "stToken"]) {
      if (!ethers.isAddress(str(s[field])))
        reasons.push(`${field} is not a valid address`);
    }
    const amount = num(s.amount);
    if (amount === null || amount <= 0)
      reasons.push("stake amount is missing or not positive");

    return {
      reasons,
      ...(tok.ok && amount !== null && amount > 0
        ? { priced: { symbol: tok.symbol!, amount: String(amount) } }
        : {}),
    };
  },

  /*
   * The unstake lifecycle. Every address is pinned to this chain's recorded
   * staking set rather than merely checked for shape: a well-formed vault
   * address that is not OUR vault is the plan worth refusing, and a plan that
   * names one is a plan the model invented. Only `withdrawStake` moves value
   * out of the vault, so only it is priced; a request starts a clock and a
   * cancel stops one, and neither can be capped by a notional it does not have.
   */
  requestStakeWithdrawal: (s, chainId) => {
    const staking = stakingContracts(chainId);
    return {
      reasons: [
        ...pinned(str(s.vault), staking.kldVault, "KLD vault"),
        ...pinned(str(s.token), staking.kld, "KLD"),
        ...pinned(str(s.stToken), staking.stKLD, "stKLD"),
      ],
    };
  },
  withdrawStake: (s, chainId) => {
    const staking = stakingContracts(chainId);
    const amount = num(s.amount);
    const reasons = [
      ...pinned(str(s.vault), staking.kldVault, "KLD vault"),
      ...pinned(str(s.token), staking.kld, "KLD"),
      ...pinned(str(s.stToken), staking.stKLD, "stKLD"),
    ];
    if (amount === null || amount <= 0)
      reasons.push("unstake amount is missing or not positive");
    return {
      reasons,
      ...(amount !== null && amount > 0
        ? { priced: { symbol: "KLD", amount: String(amount) } }
        : {}),
    };
  },
  cancelStakeWithdrawal: (s, chainId) => ({
    reasons: [
      ...pinned(str(s.vault), stakingContracts(chainId).kldVault, "KLD vault"),
    ],
  }),

  /* --------------------------------------------------------------- send -- */
  /**
   * A plain wallet-to-wallet send — the strictest rule here, not the simplest.
   *
   * Every other step in this table calls a contract that validates its own
   * arguments: a wrong token reverts, a wrong id reverts, an unhealthy
   * withdrawal reverts. This one has no contract on the far side. A transfer to
   * a well-formed wrong address succeeds, and that is the end of it.
   *
   * It is also the one kind here that no on-chain bound covers.
   * LibAgentPermission.enforce() runs inside diamond calls and this transaction
   * never enters the diamond (see the transfer section of intents/types.ts), so
   * where the caps below are normally a first line in front of an on-chain
   * second one, here they are the only line.
   */
  transfer: (s, chainId) => {
    const reasons: string[] = [];
    /* A send pinned to a chain is audited on that chain or not at all: its
       token address is that chain's, and the registry checks below would be
       asking the wrong chain. */
    const pinned = num(s.chainId);
    if (pinned !== null && pinned !== chainId)
      reasons.push(
        `send is for chain ${pinned} but was checked against chain ${chainId}`,
      );
    const token = str(s.token);
    const tok = knownToken(chainId, token);
    if (!tok.ok) reasons.push(`unrecognised token ${token || "(none)"}`);

    const amount = positive(s.amount);
    if (amount === null) reasons.push("send amount is missing or not positive");

    /* Compared against the registry's figure, not merely checked for presence.
       Decimals decide how much leaves the wallet and there is no callee to
       reject a misparse: USDC declared at 18 asks for 10^12 times the intended
       amount, which reverts on a small balance and does not on a large one. */
    const decimals = num(s.decimals);
    if (decimals === null) reasons.push("token decimals are missing");
    else if (tok.ok && decimals !== tok.decimals)
      reasons.push(
        `decimals say ${decimals} but ${tok.symbol} has ${tok.decimals}`,
      );

    /*
     * `isNative` picks the resolver's branch — a bare value transaction, or a
     * call to the token's own transfer(). Either sentinel counts, matching what
     * the builder sets: a send is not a protocol call, so neither convention is
     * "the" native address for it (registry rule 3).
     *
     * Stricter than the lending rules deliberately. They tolerate an omitted
     * flag because the facet rejects the mismatch on-chain; here an omitted
     * flag on a native token would send calldata to a sentinel address, so
     * absence is a defect rather than a default.
     */
    const wantsNative =
      isNativeSentinel(token, "dex") || isNativeSentinel(token, "lending");
    if (Boolean(s.isNative) !== wantsNative)
      reasons.push(
        wantsNative
          ? "isNative is not set on a native-currency send"
          : "isNative is set on a token that is not the native currency",
      );

    reasons.push(...recipientReasons(str(s.to), token, chainId));

    /* The check nothing can make: whether this is the address the user meant.
       Said out loud, because the coverage gap is the whole risk of this kind —
       and per this file's own doctrine an unchecked step must never read as an
       equally-checked one. */
    const notes =
      reasons.length === 0
        ? [
            "a send cannot be reversed and no on-chain permission bounds it, so the address is worth reading character by character",
          ]
        : [];

    return { reasons, notes, ...priceIf(tok.symbol, amount) };
  },

  /* -------------------------------------------------------------- bridge -- */
  /**
   * A cross-chain move, and send's sibling here for the reason it is one in
   * ACTION_OF: the transaction goes to a portal or an aggregator router, never
   * the diamond, so LibAgentPermission.enforce() cannot bound it and the caps
   * plus this rule are the only line.
   *
   * `to`/`data`/`value` come from a trusted resolver rather than the model — but
   * auditPlan takes a PlanStep[], not a builder result, so that trust is a fact
   * about the current wiring, not something provable here (the caveat `pinned`
   * and `recipientReasons` also carry). So this re-checks what it can: a
   * canonical `to` against the very table the resolver built it from, the value
   * riding the transaction against the amount shown on the row, and the notional
   * against the cap. `to` is a router, not a recipient, so recipientReasons —
   * which would refuse a legitimate contract target — is deliberately not used.
   *
   * Native and ERC20, and they are audited differently on purpose. A native
   * bridge's `value` IS the amount, so the two can be tied together. A token
   * bridge's amount rides in the provider's calldata, which this rule does not
   * parse — so what bounds it is the paired approve, and what this rule can hold
   * is that the allowance goes to the contract the transaction calls. Both facts
   * are said out loud in `notes` rather than implied by a pass.
   */
  bridge: (s, chainId) => {
    const reasons: string[] = [];
    const token = str(s.token);
    /* Resolve the source token on the chain the bridge is SIGNED on, not the
       connected chain: a cross-source bridge (BNB on BSC while connected to Arc)
       carries the source token as its source chain knows it, and its decimals
       and price must be read there. Falls back to the connected chain for an
       ordinary same-chain source. */
    const fromChainId = num(s.fromChainId);
    const srcChain = fromChainId ?? chainId;
    const tok = knownToken(srcChain, token);
    /* An unverified source is admitted on exactly the shape a trade admits it:
       an aggregator bridge that SWAPS into a token (`toToken`) and carries a
       minimum output, so the cross-asset block below prices the step by that
       verified floor and the per-action USD cap still binds. This is how a token
       we never listed (an Abstract holding moved out before the chain shuts
       down) leaves; a same-asset bridge of an unknown token still refuses. */
    const unverifiedSwapOut =
      !tok.ok &&
      ethers.isAddress(token) &&
      !!str(s.toToken) &&
      (str(s.provider) === "lifi" ||
        str(s.provider) === "relay" ||
        str(s.provider) === "synthra");
    if (!tok.ok && !unverifiedSwapOut)
      reasons.push(`unrecognised token ${token || "(none)"}`);

    const amount = positive(s.amount);
    if (amount === null)
      reasons.push("bridge amount is missing or not positive");

    const decimals = num(s.decimals);
    if (decimals === null) reasons.push("token decimals are missing");
    else if (tok.ok && decimals !== tok.decimals)
      reasons.push(
        `decimals say ${decimals} but ${tok.symbol} has ${tok.decimals}`,
      );

    /* Strict about the flag for send's reason: an unset flag on a native token
       would send calldata to a sentinel address, and a set one on an ERC20 would
       attach the amount as value to a router expecting an allowance. Either
       sentinel counts — a bridge is not a protocol call. */
    const wantsNative =
      isNativeSentinel(token, "dex") || isNativeSentinel(token, "lending");
    if (Boolean(s.isNative) !== wantsNative)
      reasons.push(
        wantsNative
          ? "isNative is not set on a native-currency bridge"
          : "isNative is set on a token that is not the native currency",
      );

    /* Source must be a real chain; destination a different, real chain. A source
       that differs from the connected chain is NOT a refusal any more: the
       multichain sign flow builds for a named source and switches the wallet to
       it at signing (#242), so a cross-source bridge is by design — noted below,
       not blocked. What still refuses is a missing source, a missing/invalid
       destination, or the two being the same. */
    const toChainId = num(s.toChainId);
    if (fromChainId === null)
      reasons.push("the bridge is missing its source chain");
    if (toChainId === null || toChainId <= 0)
      reasons.push("the bridge is missing its destination chain");
    else if (fromChainId !== null && toChainId === fromChainId)
      reasons.push("the source and destination chains are the same");

    /* `to` must be a real address always; how it is trusted turns on provider. */
    reasons.push(...requireAddresses(s, "to"));
    const provider = str(s.provider);
    if (provider === "canonical") {
      /* Re-checked against the same constant table route.ts built it from — the
         one provider whose target is fixed and therefore allow-listable. A miss
         means the `to` did not come from the resolver. */
      if (fromChainId !== null && !isKnownBridgeAddress(fromChainId, str(s.to)))
        reasons.push(
          "the canonical bridge address is not one recognised on the source chain",
        );
      /* The canonical corridors are ETH deposits through an L1StandardBridge.
         `depositERC20To` needs the destination token to be the mintable
         representation the factory paired with the L1 token, which none of our
         deployments are — so a canonical token deposit is not a policy refusal
         but an unrecoverable one, and the resolver never builds it. */
      if (!wantsNative)
        reasons.push(
          "a canonical portal deposit is native-currency only — this corridor cannot carry a token",
        );
    } else if (provider === "cctp") {
      /* CCTP's TokenMessengerV2 is a fixed address on every V2 chain, so a
         `cctp` bridge's `to` is allow-listable exactly like a canonical target
         — re-checked here against the same constant the resolver built it from.
         USDC ERC20 only: a native flag would mean burning nothing, and the
         token must actually be USDC. The value/spender checks below then hold it
         to the ERC20 shape (no native value, spender === to === the messenger,
         admitted through the same isKnownBridgeSpender the approve rule uses). */
      if (!isKnownCctpTarget(str(s.to)))
        reasons.push("the CCTP target is not TokenMessengerV2");
      if (wantsNative)
        reasons.push("a CCTP bridge burns the USDC token, not native currency");
      if (tok.ok && (tok.symbol ?? "").toUpperCase() !== "USDC")
        reasons.push("CCTP only carries USDC");
    } else if (provider === "synthra") {
      if (!/^[A-Za-z0-9._:-]{8,256}$/.test(str(s.statusRequestId)))
        reasons.push("the Synthra execution status id is missing or malformed");
      if (!wantsNative && !ethers.isAddress(str(s.spender)))
        reasons.push(
          "the Synthra token bridge is missing its provider spender",
        );
    } else if (provider !== "lifi" && provider !== "relay") {
      /* Fail closed: a canonical target is allow-listed and an aggregator's is
         bounded by the cap, so anything else is neither and is refused. */
      reasons.push(`unrecognised bridge provider "${provider || "(none)"}"`);
    }

    /* A third-party delivery ("bridge … to 0x…"). The recipient is the one field
       here a person typed, so it gets send's account checks on the DESTINATION
       chain, and it must be the receiver inside the route's own calldata — a
       route that would credit anyone else (or the signer) is refused:
         - canonical: decode depositETHTo and require its `to` argument to equal it;
         - lifi/relay: require it as an ABI-encoded address word in the calldata
           (their BridgeData carries the receiver as a fixed field);
         - cctp: never built for a third party (its completion assumes the
           signer), so a recipient on a CCTP step is refused outright. */
    const recipient = str(s.recipient);
    if (recipient) {
      reasons.push(
        ...recipientReasons(recipient, "", toChainId ?? undefined).map(
          (r) => `delivery address: ${r}`,
        ),
      );
      const data = str(s.data).toLowerCase();
      const word = recipient.toLowerCase().replace(/^0x/, "").padStart(64, "0");
      if (provider === "canonical") {
        try {
          const [to] = new ethers.Interface([
            "function depositETHTo(address _to, uint32 _minGasLimit, bytes _extraData)",
          ]).decodeFunctionData("depositETHTo", str(s.data));
          if (String(to).toLowerCase() !== recipient.toLowerCase())
            reasons.push(
              "the deposit credits a different address than the one you named",
            );
        } catch {
          reasons.push(
            "the canonical deposit could not be decoded to check its recipient",
          );
        }
      } else if (provider === "cctp") {
        reasons.push("a CCTP bridge can only deliver to your own wallet");
      } else if (!data.includes(word)) {
        reasons.push(
          "the route's calldata does not name the delivery address as its receiver — it would credit someone else",
        );
      }
    }

    /* The value that actually leaves the wallet, against the amount on the row.
       For a native bridge the resolver derives both from one number —
       identically for a canonical deposit — so a gap past rounding means the row
       misstates what is sent. Priced by the human amount below, which this ties
       to the value.

       A token bridge must attach nothing: its amount moves by allowance, and a
       native fee riding alongside would be a second charge in a row shaped to
       show one. The resolver refuses such a route; this refuses it again. */
    const value = rawUnits(s.value);
    if (!wantsNative) {
      if (str(s.value) !== "0")
        reasons.push(
          "a token bridge must attach no native value, and this one does",
        );
    } else if (value === null)
      reasons.push("the amount to send is not a positive base-unit figure");
    else if (amount !== null && decimals !== null && decimals >= 0) {
      const sending = Number(ethers.formatUnits(value, decimals));
      if (sending > 0 && Math.abs(sending - amount) / sending > 0.01)
        reasons.push(`the row shows ${amount} but ${sending} is being sent`);
    }

    /* The ERC20 leg's allowance target.
       Two checks, and the second is the one that matters. `isKnownBridgeSpender`
       is the same allowlist the approve rule admits this address through, read
       here as well so builder and auditor cannot drift. Then: it must be the
       address this transaction CALLS. That is what the approve rule structurally
       cannot know — it sees one step — and without it a plan could grant an
       allowance to the vetted router while sending its calldata somewhere else,
       or the reverse. */
    if (!wantsNative) {
      const spender = str(s.spender);
      if (!spender)
        reasons.push("a token bridge is missing its router to approve");
      else if (
        provider !== "synthra" &&
        !isKnownBridgeSpender(spender) &&
        !isKnownSynthraExternalSpender(fromChainId ?? chainId, spender)
      )
        reasons.push(
          "the bridge router being approved is not one this app recognises",
        );
      else if (spender.toLowerCase() !== str(s.to).toLowerCase())
        reasons.push(
          "the router being approved is not the contract this bridge calls",
        );
    }

    /* Like send, the checks nothing here can make: that this is the chain and
       asset the user meant, on a transaction no on-chain permission bounds — and
       for a token, that the amount inside the provider's calldata is the amount
       on the row. The approve caps it at the row's amount, which is a real bound
       and not the same as having read the number. */
    /* Cross-asset bridge (BNB→USDC): the delivered asset differs from the source,
       so the route swaps as it moves. Validate the OUTPUT the way a same-asset
       bridge never had to — a real destination token on the destination chain,
       matching decimals — and, the money-path guard, REQUIRE a positive minimum
       output. A swap-as-you-bridge is bounded only by that floor, so its absence
       is a refusal exactly as `aggregatorSwap` refuses a missing amountOutMin. */
    const crossAsset = !!str(s.toToken);
    const outTok = crossAsset
      ? tradeToken(toChainId ?? undefined, str(s.toToken))
      : null;
    const minOut = num(s.amountOutMin);
    if (crossAsset) {
      if (!outTok!.ok)
        reasons.push(
          `the bridge output is not a token address: ${str(s.toToken) || "(none)"}`,
        );
      const outDec = num(s.toDecimals);
      if (outDec === null)
        reasons.push("the destination token decimals are missing");
      else if (outTok!.verified && outDec !== outTok!.decimals)
        reasons.push(
          `output decimals say ${outDec} but ${outTok!.symbol} has ${outTok!.decimals}`,
        );
      if (minOut === null || minOut <= 0)
        reasons.push(
          "a cross-asset bridge has no minimum output — it would deliver at any rate, and a floor is required",
        );
    }

    const notes: string[] = [];
    if (
      fromChainId !== null &&
      chainId !== undefined &&
      fromChainId !== chainId
    )
      notes.push(
        "this bridge is signed on its source chain, not the one you're connected to — the wallet switches to it at signing",
      );
    if (reasons.length === 0) {
      notes.push(
        "a bridge leaves this chain and no on-chain permission bounds it, so the destination chain and amount are worth confirming",
      );
      if (!wantsNative && !crossAsset)
        notes.push(
          `the amount is inside the provider's calldata, which this check does not read — the paired approval is what limits it to ${amount} ${tok.symbol ?? str(s.symbol)}`,
        );
      if (crossAsset)
        notes.push(
          "a cross-asset bridge swaps as it moves and delivers a different token; the provider's calldata is not parsed here — the required minimum output is the floor and the per-action USD cap bounds it",
        );
    }

    /* Price by the verified side. Same-asset stays on the source amount as
       before; cross-asset uses `tradePriced`, which binds the cap to the source
       amount when the source is verified, else to the output floor. */
    if (crossAsset) {
      const priced = tradePriced(
        { verified: tok.ok, symbol: tok.symbol },
        { verified: outTok!.verified, symbol: outTok!.symbol },
        amount,
        minOut,
      );
      return {
        reasons: [...reasons, ...priced.reasons],
        notes: [...notes, ...priced.notes],
        ...(priced.priced ? { priced: priced.priced } : {}),
      };
    }

    return { reasons, notes, ...priceIf(tok.symbol, amount) };
  },

  /* --------------------------------------------------- aggregator swap -- */
  /**
   * A same-chain swap filled by an external aggregator, on a chain where Kaleido
   * runs no pools of its own. Sibling of `bridge`: the router’s calldata is
   * opaque, so the per-action cap bounds it and these facts are what this holds —
   * a router recognised on this chain, a spender that matches that router, a
   * slippage floor present, and either no value for ERC20 input or exactly the
   * reviewed raw amount for native input. The router enforces the output floor;
   * an ERC20 input's paired approval bounds its pull.
   */
  aggregatorSwap: (s, chainId) => {
    const reasons: string[] = [];
    const peach = str(s.venue) === "peach";
    const elysium = str(s.venue) === "elysium";
    const synthraLaunchpad = str(s.venue) === "synthra-launchpad";
    const tokenIn = str(s.tokenIn);
    const tokenOut = str(s.tokenOut);
    const rawInTok = tradeToken(chainId, tokenIn);
    const rawOutTok = tradeToken(chainId, tokenOut);
    /* Peach and Elysium launch tokens are intentionally not in the static registry.
       The async launch check below proves the pool/token relationship; here we
       only allow the known quote-token side through the shape gate. */
    const inTok =
      ((peach && tokenOut.toLowerCase() === PEACH_QUOTE_TOKEN.toLowerCase()) ||
        (synthraLaunchpad && isSynthraLaunchpadQuote(chainId, tokenOut)) ||
        (elysium && isElysiumQuoteToken(tokenOut))) &&
      !rawInTok.ok &&
      ethers.isAddress(tokenIn)
        ? {
            ok: true,
            verified: false,
            symbol: str(s.symbolIn),
            decimals: num(s.decimalsIn) ?? 0,
          }
        : rawInTok;
    const outTok =
      ((peach && tokenIn.toLowerCase() === PEACH_QUOTE_TOKEN.toLowerCase()) ||
        (synthraLaunchpad && isSynthraLaunchpadQuote(chainId, tokenIn)) ||
        (elysium && isElysiumQuoteToken(tokenIn))) &&
      !rawOutTok.ok &&
      ethers.isAddress(tokenOut)
        ? {
            ok: true,
            verified: false,
            symbol: str(s.symbolOut),
            decimals: num(s.decimalsOut) ?? 0,
          }
        : rawOutTok;
    if (!inTok.ok)
      reasons.push(`input is not a token address: ${tokenIn || "(none)"}`);
    if (!outTok.ok)
      reasons.push(`output is not a token address: ${tokenOut || "(none)"}`);
    if (tokenIn && tokenIn.toLowerCase() === tokenOut.toLowerCase())
      reasons.push("input and output token are the same");

    const amount = positive(s.amountIn);
    if (amount === null) reasons.push("swap amount is missing or not positive");

    const decimals = num(s.decimalsIn);
    if (decimals === null) reasons.push("input token decimals are missing");
    else if (inTok.verified && decimals !== inTok.decimals)
      reasons.push(
        `decimals say ${decimals} but ${inTok.symbol} has ${inTok.decimals}`,
      );

    if (num(s.amountOutMin) === null)
      reasons.push(
        "no minimum output — the swap would execute at any price. Slippage protection is required.",
      );

    reasons.push(...requireAddresses(s, "to", "spender"));
    if (chainId === undefined)
      reasons.push("no chain to check the swap router against");
    else if (
      /* 0x is checked from its calldata in auditPlan, against the Settler
         registry: a native sale calls the Settler, whose address changes. */
      str(s.venue) !== "0x" &&
      !isKnownSwapRouter(chainId, str(s.to)) &&
      !isKnownFlyTradeRouter(chainId, str(s.to)) &&
      !(str(s.venue) === "synthra" && isSynthraRouter(chainId, str(s.to))) &&
      !(synthraLaunchpad && ethers.isAddress(str(s.to))) &&
      !isKnownLifiSwapRouter(chainId, str(s.to)) &&
      !(elysium && isKnownElysiumLaunchRouter(chainId, str(s.to)))
    )
      reasons.push(
        "the swap router is not one recognised on the chain this plan targets",
      );
    if (str(s.spender).toLowerCase() !== str(s.to).toLowerCase())
      reasons.push("the approval address is not the contract the swap calls");

    if (peach) {
      if (chainId !== PEACH_CHAIN_ID)
        reasons.push("Peach launchpad trades are Arc-mainnet only");
      if (
        tokenIn.toLowerCase() !== PEACH_QUOTE_TOKEN.toLowerCase() &&
        tokenOut.toLowerCase() !== PEACH_QUOTE_TOKEN.toLowerCase()
      )
        reasons.push("a Peach trade must have Arc USDC as one side");
    }

    if (elysium) {
      if (chainId !== ELYSIUM_CHAIN_ID)
        reasons.push("Elysium launchpad trades are Elysium-mainnet only");
      if (!isElysiumQuoteToken(tokenIn) && !isElysiumQuoteToken(tokenOut))
        reasons.push(
          "an Elysium launchpad trade must have USDC, WHYPE, or KNTQ as one side",
        );
    }

    if (synthraLaunchpad && chainId !== 4663 && chainId !== 5042) {
      reasons.push(
        "Synthra LaunchPad direct trades are Arc or Robinhood mainnet only",
      );
    }

    const nativeIn = isNativeSentinel(tokenIn, "dex");
    if (nativeIn && amount !== null && decimals !== null) {
      try {
        const expected =
          ethers.parseUnits(str(s.amountIn), decimals) *
          (synthraLaunchpad && chainId === 5042 ? 1_000_000_000_000n : 1n);
        if (BigInt(str(s.value)) !== expected)
          reasons.push(
            "the aggregator's native value does not equal the reviewed input amount",
          );
      } catch {
        reasons.push("the aggregator's native value is malformed");
      }
    } else if (num(s.value) !== 0) {
      reasons.push("an ERC20 aggregator swap must not attach native value");
    }

    const price = tradePriced(inTok, outTok, amount, num(s.amountOutMin));
    reasons.push(...price.reasons);
    const notes = [
      "the aggregator's calldata is not parsed here — the router enforces the output floor, and the per-action USD cap bounds the trade",
      ...(nativeIn
        ? [
            "the attached native value exactly matches the reviewed input amount",
          ]
        : []),
      ...price.notes,
    ];
    return {
      reasons,
      notes,
      ...(price.priced ? { priced: price.priced } : {}),
    };
  },

  /* An Argus-launchpad swap: direct v4 through the UniversalRouter. Argus tokens
     are NOT in the static registry, so — unlike the swap rules above — this does
     NOT call knownToken (which would reject them). Instead it validates the
     structure, pins the router to Argus's UniversalRouter constant, and prices
     the notional by the USDC (quote) leg so the per-action USD cap still binds.
     The v4 calldata itself is opaque here; amountOutMin (baked into it) enforces
     the output floor at the router, exactly as for aggregatorSwap. */
  argusSwap: (s, chainId) => {
    const reasons: string[] = [];
    const tokenIn = str(s.tokenIn);
    const tokenOut = str(s.tokenOut);
    reasons.push(...requireAddresses(s, "to", "tokenIn", "tokenOut", "hook"));
    if (tokenIn && tokenIn.toLowerCase() === tokenOut.toLowerCase())
      reasons.push("input and output token are the same");
    if (positive(s.amountIn) === null)
      reasons.push("swap amount is missing or not positive");
    if (num(s.decimalsIn) === null)
      reasons.push("input token decimals are missing");
    if (num(s.amountOutMin) === null)
      reasons.push(
        "no minimum output — the swap would execute at any price. Slippage protection is required.",
      );
    if (num(s.value) !== 0)
      reasons.push("an Argus swap must not attach native value");
    if (chainId !== ARGUS_CHAIN_ID)
      reasons.push("Argus swaps run only on Arc mainnet (5042)");
    if (str(s.to).toLowerCase() !== ARGUS_V4.universalRouter.toLowerCase())
      reasons.push("the swap router is not the Argus UniversalRouter");
    /* Price by whichever leg is USDC — the quote asset — so the USD cap applies
       to a buy (USDC in) and a sell (USDC out) alike. */
    const usdc = ARC_USDC.toLowerCase();
    const usdcLeg =
      tokenIn.toLowerCase() === usdc
        ? positive(s.amountIn)
        : tokenOut.toLowerCase() === usdc
          ? positive(s.amountOut)
          : null;
    const notes = [
      "the Argus v4 calldata is not parsed here — the router enforces the output floor via amountOutMin, and the per-action USD cap bounds the USDC leg",
    ];
    return { reasons, notes, ...priceIf("USDC", usdcLeg) };
  },

  /* Permit2 authorisation for an Argus swap — grants the UniversalRouter the
     Permit2 allowance the v4 swap spends. Moves nothing itself; the paired swap
     carries the notional. Pinned to Argus's router constant so it can never
     authorise an arbitrary spender. */
  permit2Approve: (s, chainId) => {
    const reasons: string[] = [];
    reasons.push(...requireAddresses(s, "token", "spender"));
    if (chainId !== ARGUS_CHAIN_ID)
      reasons.push("Permit2 authorisation here is only for Arc mainnet (5042)");
    if (str(s.spender).toLowerCase() !== ARGUS_V4.universalRouter.toLowerCase())
      reasons.push(
        "Permit2 would authorise a spender that is not the Argus UniversalRouter",
      );
    /* The expiry is what bounds this grant (it may be the uint160 maximum — see
       `unlimited`), so it must be real and short: in the future, and no more
       than ~30 days out. */
    const expiration = num(s.expiration);
    const nowSec = Math.floor(Date.now() / 1000);
    if (expiration === null || expiration <= nowSec)
      reasons.push("the Permit2 authorisation has no future expiry");
    else if (expiration > nowSec + 31 * 24 * 60 * 60)
      reasons.push("the Permit2 authorisation lasts longer than 30 days");
    return {
      reasons,
      notes: [
        "authorises the UniversalRouter to pull the input via Permit2; it moves nothing on its own — the paired Argus swap carries the notional and the USD cap",
      ],
    };
  },

  /* ------------------------------------------------------------ cctp mint -- */
  /**
   * The destination leg of a CCTP transfer: `receiveMessage` on
   * MessageTransmitterV2, minting the USDC a source-chain burn released. Unlike
   * every debit in this table it moves nothing of the signer's — the attested
   * message names the recipient and the amount, and the transmitter validates
   * Circle's signature over both — so there is no notional to price. What this
   * holds: the call goes to the transmitter this app recognises, on a CCTP
   * chain, signed on that same (destination) chain, with attested calldata.
   */
  cctpReceive: (s, chainId) => {
    const reasons: string[] = [];
    reasons.push(...requireAddresses(s, "to"));
    if (!isKnownCctpTransmitter(str(s.to)))
      reasons.push("the CCTP target is not MessageTransmitterV2");

    const signedChain = num(s.chainId);
    if (signedChain === null || !isCctpDomainChain(signedChain))
      reasons.push("the mint's destination is not a CCTP chain");
    else if (chainId !== undefined && signedChain !== chainId)
      reasons.push("the mint's chain is not the connected chain");

    const data = str(s.data);
    if (data === "" || data === "0x")
      reasons.push("the attested message calldata is missing");

    const notes =
      reasons.length === 0
        ? [
            "this mints USDC Circle attested from your own burn — it debits nothing from this wallet, so no notional is priced",
          ]
        : undefined;
    return { reasons, notes };
  },

  /* -------------------------------------------------------------- wrap -- */
  /*
   * Wrap / unwrap the native currency against the chain's wrapped-native. A 1:1
   * deposit()/withdraw() on that one contract, so the whole check is: the target
   * is the chain's registered `wrappedNative` (pinned, the same way orders and
   * the faucet are), a positive amount, and the connected chain. No external
   * address, no approve; priced by the amount so the per-action cap still bounds
   * it, since it is the signer's own funds moving.
   */
  wrapNative: (s, chainId) => {
    const reasons: string[] = [];
    reasons.push(...requireAddresses(s, "to"));
    reasons.push(
      ...pinned(
        str(s.to),
        getContracts(chainId).wrappedNative,
        "wrapped-native",
      ),
    );
    const amount = positive(s.amount);
    if (amount === null) reasons.push("wrap amount is missing or not positive");
    const signed = num(s.chainId);
    if (chainId !== undefined && signed !== null && signed !== chainId)
      reasons.push("the wrap's chain is not the connected chain");
    const notes =
      reasons.length === 0
        ? [
            "wrapping is a 1:1 deposit into the chain's wrapped-native — reversible any time by unwrapping",
          ]
        : undefined;
    return { reasons, notes, ...priceIf(str(s.symbol), amount) };
  },
  unwrapNative: (s, chainId) => {
    const reasons: string[] = [];
    reasons.push(...requireAddresses(s, "to"));
    reasons.push(
      ...pinned(
        str(s.to),
        getContracts(chainId).wrappedNative,
        "wrapped-native",
      ),
    );
    const amount = positive(s.amount);
    if (amount === null)
      reasons.push("unwrap amount is missing or not positive");
    const signed = num(s.chainId);
    if (chainId !== undefined && signed !== null && signed !== chainId)
      reasons.push("the unwrap's chain is not the connected chain");
    const notes =
      reasons.length === 0
        ? [
            "unwrapping is a 1:1 withdraw of your own wrapped balance back to native",
          ]
        : undefined;
    /* Priced by the native symbol received (the wrapped symbol may not be in the
       price table); 1:1 with the wrapped amount either way. */
    return { reasons, notes, ...priceIf(str(s.nativeSymbol), amount) };
  },

  /* ------------------------------------------------------------ lending -- */

  /*
   * The five token-carrying lending rules validate against what the market on
   * this chain is REGISTERED to accept, on the side that step uses — not against
   * the chain registry, and no longer against the offered currency list. A token
   * that is real on this chain but unregistered on the market is precisely the
   * plan worth refusing before it is signed; and the two sides are different
   * mappings, so a token can be depositable and not borrowable. See lendingToken.
   *
   * The sides come from ProtocolFacet, not from a naming convention:
   * depositCollateral requires the token to be in `s_collateralToken` (with a
   * feed), withdrawCollateral carries `_isTokenAllowed` (`s_priceFeeds[token] !=
   * 0`), createLendingRequest and createLoanListing check `s_isLoanable`.
   * repayLoan is gated on neither and is not checked here.
   */

  depositCollateral: (s, chainId) => {
    const tok = lendingToken(chainId, "collateral", str(s.token));
    const amount = positive(s.amount);
    const reasons = [
      ...diamondReasons(s, chainId),
      ...(tok.ok
        ? []
        : [
            notAcceptedMessage(
              chainId,
              "collateral",
              "deposit token",
              str(s.token) || "(no token)",
            ),
          ]),
      ...(amount === null ? ["deposit amount is missing or not positive"] : []),
      ...(num(s.decimals) === null ? ["token decimals are missing"] : []),
    ];

    /* Declared decimals against the registry's. The builder reads both from the
       same row, so a disagreement means the step was assembled elsewhere — and
       the consequence is a 10^12 misparse on USDC, which is worth a block
       rather than a note.

       Guarded on `tok.decimals !== undefined` as well as `tok.ok`, because those
       are now two different things: a registered token this registry cannot name
       passes `ok` with no decimals, and `!== undefined` would otherwise compare
       the step's 6 against undefined and block a correct plan. Nothing to check
       against is not a disagreement. */
    if (
      tok.ok &&
      tok.decimals !== undefined &&
      num(s.decimals) !== null &&
      num(s.decimals) !== tok.decimals
    )
      reasons.push(
        `decimals say ${num(s.decimals)} but ${tok.symbol} has ${tok.decimals}`,
      );

    /* `isNative` decides whether the resolver sends `value` or calls
       transferFrom. Wrong either way is a failed or misdirected transaction:
       ETH sent as an ERC20 approves a non-token, and a token sent as value
       arrives with no accounting. */
    const wantsNative = isNativeSentinel(str(s.token), "lending");
    if (s.isNative !== undefined && Boolean(s.isNative) !== wantsNative)
      reasons.push("isNative does not match the token");

    return { reasons, ...priceIf(tok.symbol, amount) };
  },

  withdrawCollateral: (s, chainId, limits) => {
    const tok = lendingToken(chainId, "collateral", str(s.token));
    const amount = positive(s.amount);
    const reasons = [
      ...diamondReasons(s, chainId),
      ...(tok.ok
        ? []
        : [
            notAcceptedMessage(
              chainId,
              "collateral",
              "withdraw token",
              str(s.token) || "(no token)",
            ),
          ]),
      ...(amount === null
        ? ["withdraw amount is missing or not positive"]
        : []),
      ...(num(s.decimals) === null ? ["token decimals are missing"] : []),
    ];

    /* The one step in the lending family that can move a position toward
       liquidation. The health floor is the user's stated limit and this rule
       cannot read a position to apply it, so it is surfaced rather than
       enforced — and enforced on-chain by AgentPermissionFacet's own floor. */
    const notes =
      reasons.length === 0 && limits.minHealthFactor !== undefined
        ? [
            `withdrawing collateral lowers your health factor; your ${limits.minHealthFactor} floor is enforced on-chain, not here`,
          ]
        : [];

    return { reasons, notes, ...priceIf(tok.symbol, amount) };
  },

  repayLoan: (s, chainId) => {
    const raw = rawUnits(s.amountRaw);
    const reasons = [
      ...diamondReasons(s, chainId),
      ...(idOf(s.requestId) === null ? ["request id is missing"] : []),
      /* Base units, and the whole figure. The contract takes the raw total
         repayment; a human-rounded amount underpays and leaves the loan open,
         which is the failure this field's existence is designed to prevent. */
      ...(raw === null
        ? ["repayment amount is not a positive base-unit figure"]
        : []),
    ];

    /* Priced from the human mirror when it agrees with the raw figure. The two
       are one number in two units, so a disagreement is a bug on whichever side
       is displayed — and the displayed one is what the user reads before
       signing.

       Loanable side, because that is the only side a loan's principal can have
       come from. `repayLoan` itself is ungated on-chain, so this resolves
       decimals and never refuses: an unresolvable symbol skips the cross-check
       rather than blocking a repayment. */
    const symbol = str(s.symbol);
    const human = positive(s.amount);
    const decimals = findRegisteredLendingAsset(
      chainId,
      "loanable",
      symbol,
    )?.decimals;
    if (raw !== null && human !== null && decimals !== undefined) {
      const fromRaw = Number(ethers.formatUnits(raw, decimals));
      if (fromRaw > 0 && Math.abs(fromRaw - human) / fromRaw > 0.01)
        reasons.push(
          `displayed amount ${human} ${symbol} does not match the ${fromRaw} being repaid`,
        );
    }

    return { reasons, ...priceIf(symbol || undefined, human) };
  },

  createLendingRequest: (s, chainId) => {
    const tok = lendingToken(chainId, "loanable", str(s.token));
    const amount = positive(s.amount);
    return {
      reasons: [
        ...diamondReasons(s, chainId),
        ...(tok.ok
          ? []
          : [
              notAcceptedMessage(
                chainId,
                "loanable",
                "borrow token",
                str(s.token) || "(no token)",
              ),
            ]),
        ...(amount === null
          ? ["borrow amount is missing or not positive"]
          : []),
        ...(num(s.decimals) === null ? ["token decimals are missing"] : []),
        ...interestReasons(s.interestPct),
        ...futureUnix(s.returnDate, "return date"),
      ],
      ...priceIf(tok.symbol, amount),
    };
  },

  createLoanListing: (s, chainId) => {
    const tok = lendingToken(chainId, "loanable", str(s.token));
    const amount = positive(s.amount);
    const min = positive(s.minAmount);
    const max = positive(s.maxAmount);
    const reasons = [
      ...diamondReasons(s, chainId),
      ...(tok.ok
        ? []
        : [
            notAcceptedMessage(
              chainId,
              "loanable",
              "listing token",
              str(s.token) || "(no token)",
            ),
          ]),
      ...(amount === null ? ["listing amount is missing or not positive"] : []),
      ...(num(s.decimals) === null ? ["token decimals are missing"] : []),
      ...interestReasons(s.interestPct),
      ...futureUnix(s.returnDate, "return date"),
    ];

    /* The draw-size window. Inverted or out-of-range bounds are how a listing
       ends up undrawable — or drawable for more than was offered. */
    if (min === null || max === null)
      reasons.push("listing needs both a minimum and a maximum draw");
    else {
      if (min > max) reasons.push("minimum draw is above the maximum");
      if (amount !== null && max > amount)
        reasons.push("maximum draw is more than the amount being lent");
    }

    return { reasons, ...priceIf(tok.symbol, amount) };
  },

  borrowFromListing: (s, chainId) => {
    const amount = positive(s.amount);
    return {
      reasons: [
        ...diamondReasons(s, chainId),
        ...(idOf(s.listingId) === null ? ["listing id is missing"] : []),
        ...(amount === null
          ? ["borrow amount is missing or not positive"]
          : []),
        ...(num(s.decimals) === null ? ["token decimals are missing"] : []),
        /* Symbol-only: the intent carries no token address, because the listing
           on-chain decides the currency. Priced by symbol below. */
        ...(str(s.symbol) ? [] : ["no token symbol on the draw"]),
      ],
      ...priceIf(str(s.symbol) || undefined, amount),
    };
  },

  fillRequest: (s, chainId) => {
    /* Loanable side: the request being serviced could only have been created
       with a loanable token, so that is the set to check the principal against.
       `serviceRequest` itself carries no re-check, and `s_loanableToken` is
       append-only — nothing in the facet removes from it — so this cannot refuse
       a fill the contract would have accepted. What it does catch is a token
       address on a step that did not come from a market row, which is the one
       field here that reaches an ERC20 approve. */
    const tok = lendingToken(chainId, "loanable", str(s.token));
    const amount = positive(s.amount);
    const reasons = [
      ...diamondReasons(s, chainId),
      ...(idOf(s.requestId) === null ? ["request id is missing"] : []),
      ...(tok.ok
        ? []
        : [
            notAcceptedMessage(
              chainId,
              "loanable",
              "principal token",
              str(s.token) || "(no token)",
            ),
          ]),
      /* The principal actually leaves the lender's wallet here, so the amount
         is real money and not a display field. */
      ...(amount === null ? ["principal is missing or not positive"] : []),
      ...(num(s.decimals) === null ? ["token decimals are missing"] : []),
    ];

    const wantsNative = isNativeSentinel(str(s.token), "lending");
    if (s.isNative !== undefined && Boolean(s.isNative) !== wantsNative)
      reasons.push("isNative does not match the token");

    return { reasons, ...priceIf(tok.symbol, amount) };
  },

  /* Cancellations. No token, no amount, nothing at risk — an id and the
     Diamond are the whole surface, and the contract rejects an id the caller
     does not own. */
  closeListing: (s, chainId) => ({
    reasons: [
      ...diamondReasons(s, chainId),
      ...(idOf(s.listingId) === null ? ["listing id is missing"] : []),
    ],
  }),

  closeRequest: (s, chainId) => ({
    reasons: [
      ...diamondReasons(s, chainId),
      ...(idOf(s.requestId) === null ? ["request id is missing"] : []),
    ],
  }),

  /* --------------------------------------------------------- stablecoin -- */

  /*
   * The kfUSD family pins its contracts rather than validating tokens, because
   * the token IS the contract: mintStable's target is kfUSD itself, and a
   * wrong address here is a transfer into something that is not the vault. The
   * collateral leg resolves through kfUSD's OWN accepted set — see
   * stableCollateral for why that is not the lending market's.
   */

  mintStable: (s, chainId) => {
    const tok = stableCollateral(chainId, str(s.collateralToken));
    const amount = positive(s.collateralAmount);
    const reasons = [
      ...pinned(str(s.kfUSD), stableContracts(chainId).kfUSD, "kfUSD"),
      ...(tok.ok
        ? []
        : [
            `${str(s.collateralToken) || "(no token)"} is not accepted as kfUSD collateral`,
          ]),
      ...(amount === null
        ? ["collateral amount is missing or not positive"]
        : []),
      ...(num(s.collateralDecimals) === null
        ? ["collateral decimals are missing"]
        : []),
    ];

    if (
      tok.ok &&
      tok.decimals !== undefined &&
      num(s.collateralDecimals) !== null &&
      num(s.collateralDecimals) !== tok.decimals
    )
      reasons.push(
        `decimals say ${num(s.collateralDecimals)} but ${tok.symbol} has ${tok.decimals}`,
      );

    return { reasons, ...priceIf(tok.symbol, amount) };
  },

  redeemStable: (s, chainId) => {
    const amount = positive(s.amount);
    return {
      reasons: [
        ...pinned(str(s.kfUSD), stableContracts(chainId).kfUSD, "kfUSD"),
        ...(amount === null
          ? ["redeem amount is missing or not positive"]
          : []),
        ...requireAddresses(s, "outputToken"),
        ...(str(s.outputSymbol) ? [] : ["no output token symbol"]),
      ],
      /* Priced as kfUSD, the token leaving the wallet. */
      ...priceIf("kfUSD", amount),
    };
  },

  lockStable: (s, chainId) => {
    const sc = stableContracts(chainId);
    const amount = positive(s.amount);
    return {
      reasons: [
        ...pinned(str(s.kafUSD), sc.kafUSD, "kafUSD"),
        ...pinned(str(s.kfUSD), sc.kfUSD, "kfUSD"),
        ...(amount === null ? ["lock amount is missing or not positive"] : []),
      ],
      ...priceIf("kfUSD", amount),
    };
  },

  requestStableWithdrawal: (s, chainId) => {
    const amount = positive(s.amount);
    return {
      reasons: [
        ...pinned(str(s.kafUSD), stableContracts(chainId).kafUSD, "kafUSD"),
        ...(amount === null
          ? ["withdrawal amount is missing or not positive"]
          : []),
      ],
      /* kafUSD shares, priced as kfUSD. The vault's share price is at or above
         1:1 by construction, so this reads the notional low rather than high —
         the safe direction for a cap. */
      ...priceIf("kfUSD", amount),
    };
  },

  /* Claims. Nothing leaves the wallet, so there is no amount and nothing to
     cap — the contract pays out whatever it already owes. */
  completeStableWithdrawal: (s, chainId) => ({
    reasons: [
      ...pinned(str(s.kafUSD), stableContracts(chainId).kafUSD, "kafUSD"),
      ...requireAddresses(s, "outputToken"),
      ...(str(s.outputSymbol) ? [] : ["no output token symbol"]),
    ],
  }),

  claimStableYield: (s, chainId) => ({
    reasons: [
      ...pinned(
        str(s.yieldTreasury),
        stableContracts(chainId).YieldTreasury,
        "yield treasury",
      ),
      ...requireAddresses(s, "asset"),
      ...(str(s.assetSymbol) ? [] : ["no asset symbol"]),
    ],
  }),

  compoundStableYield: (s, chainId) => {
    const sc = stableContracts(chainId);
    return {
      reasons: [
        ...pinned(str(s.yieldTreasury), sc.YieldTreasury, "yield treasury"),
        ...pinned(str(s.kfUSD), sc.kfUSD, "kfUSD"),
      ],
    };
  },

  /* --------------------------------------------------------------- pool -- */

  /*
   * Both are exits and neither is priceable here: a position's value lives in
   * the NFT, and reading it means an on-chain call these synchronous rules
   * cannot make. So the check is that the step names the app's own position
   * manager and a real token id — a wrong manager address is a call into an
   * unknown contract, and that is what this can actually prove.
   */

  /**
   * Opening a position — the one pool action that spends, and the one step in
   * this table whose main risk isn't a wrong address.
   *
   * A mint with a well-formed range and the right contracts can still be a bad
   * transaction, in a way no other kind here can be: a range that doesn't
   * straddle the market opens the position one-sided, it earns nothing, and
   * nothing reverts. So the ticks are checked as ticks, not merely as numbers —
   * ordered, and aligned to the tier's spacing, because `flipTick`
   * (dex-v3/core/libraries/TickBitmap.sol:31) requires `tick % tickSpacing == 0`
   * as a bare require with no reason string, and a fresh position flips both.
   *
   * The minimums are the other half. `NonfungiblePositionManager` checks
   * `amount0 >= amount0Min && amount1 >= amount1Min`, and a pair of zeroes
   * satisfies it for any execution at all — which is what the Pool page shipped
   * until it was fixed. One side may legitimately be zero, when the range sits
   * entirely above or below the price and the position is single-sided; both
   * cannot, and `mintMinimums` never produces both.
   *
   * Not pinned to a diamond, and it has no mandate action, because the position
   * manager is not the diamond: `LibAgentPermission.enforce()` runs inside
   * diamond calls and this transaction never enters one. Same standing as
   * `transfer` — bounded here or not at all.
   */
  mintPoolPosition: (s, chainId) => {
    const reasons: string[] = [];
    const token0 = str(s.token0);
    const token1 = str(s.token1);
    const tok0 = knownToken(chainId, token0);
    const tok1 = knownToken(chainId, token1);

    if (!tok0.ok) reasons.push(`unrecognised token ${token0 || "(none)"}`);
    if (!tok1.ok) reasons.push(`unrecognised token ${token1 || "(none)"}`);
    if (token0 && token0.toLowerCase() === token1.toLowerCase())
      reasons.push("both sides of the pair are the same token");

    reasons.push(
      ...pinned(
        str(s.positionManager),
        getContracts(chainId).v3PositionManager,
        "position manager",
      ),
    );

    const amount0 = num(s.amount0);
    const amount1 = num(s.amount1);
    if (amount0 === null || amount0 <= 0)
      reasons.push("the first token's amount is missing or not positive");
    if (amount1 === null || amount1 <= 0)
      reasons.push("the second token's amount is missing or not positive");
    if (num(s.decimals0) === null || num(s.decimals1) === null)
      reasons.push(
        "token decimals are missing, so the amounts cannot be parsed",
      );

    const fee = num(s.fee);
    /* Two questions, not one. `spacingFor` answers "does the library know a
       spacing for this?", which the ticks below need; `isTradedTier` answers
       "can a pool exist at this tier here?", which the transaction needs. The
       0.01% tier passes the first and fails the second — TICK_SPACINGS carries it
       because Uniswap's does, and this factory has it disabled — so checking only
       the spacing would clear a mint that reverts inside the factory with two
       approvals already signed. */
    const spacing = fee === null ? null : spacingFor(fee);
    if (spacing === null) {
      reasons.push("no pool fee tier, or one we don't trade");
    } else if (!isTradedTier(fee!)) {
      reasons.push(
        `the ${fee! / 10_000}% tier isn't one this DEX has a pool for`,
      );
    }

    const tickLower = num(s.tickLower);
    const tickUpper = num(s.tickUpper);
    if (tickLower === null || tickUpper === null) {
      reasons.push("the price range is missing");
    } else if (tickUpper <= tickLower) {
      reasons.push("the range's upper bound is not above its lower bound");
    } else if (spacing !== null) {
      const unaligned = [tickLower, tickUpper].filter(
        (t) => !Number.isInteger(t) || t % spacing !== 0,
      );
      if (unaligned.length > 0)
        reasons.push(
          `range bounds ${unaligned.join(" and ")} are not multiples of the ${fee! / 10_000}% tier's ${spacing}-tick spacing, so the mint would revert unexplained`,
        );
    }

    /* Both floors zero means the mint accepts any execution — the same hole the
       Pool page had. One may be zero for a single-sided range. */
    const min0 = num(s.amount0Min);
    const min1 = num(s.amount1Min);
    if (min0 === null || min1 === null) {
      reasons.push(
        "no minimum amounts — the deposit would be accepted at any price. Slippage protection is required.",
      );
    } else if (min0 <= 0 && min1 <= 0) {
      reasons.push(
        "both minimum amounts are zero, which is no slippage protection at all",
      );
    }

    return {
      reasons,
      /* Both legs, so the per-action cap covers the whole deposit. */
      ...(tok0.ok && amount0 !== null && amount0 > 0
        ? { priced: { symbol: tok0.symbol!, amount: String(amount0) } }
        : {}),
      ...(tok0.ok &&
      amount0 !== null &&
      amount0 > 0 &&
      tok1.ok &&
      amount1 !== null &&
      amount1 > 0
        ? { pricedAlso: [{ symbol: tok1.symbol!, amount: String(amount1) }] }
        : {}),
    };
  },

  /**
   * Adding to a position that already exists.
   *
   * The same money leaves the wallet as for a mint, so both legs are priced and
   * the floors are required for the identical reason — `increaseLiquidity` checks
   * `amount0 >= amount0Min && amount1 >= amount1Min`, and zeroes accept any
   * execution. One side may legitimately be zero when the position's range sits
   * wholly above or below the price.
   *
   * What is deliberately NOT checked here: the tier, the ticks and their spacing.
   * A mint has to be audited for all three because the caller supplies them; an
   * increase cannot, because the contract reads the pair, the tier and the range
   * out of the position itself and ignores anything the intent says about them.
   * Auditing the display copy would be theatre — the fields it would check cannot
   * reach the transaction. `tokenId` is what identifies the position, and a
   * tokenId the wallet does not own reverts in `NonfungiblePositionManager`'s own
   * `isAuthorizedForToken` rather than needing a rule here.
   *
   * Not pinned to a diamond and no mandate action, for `mintPoolPosition`'s
   * reason: the position manager is not the diamond, so
   * `LibAgentPermission.enforce()` never runs on this call.
   */
  increasePoolLiquidity: (s, chainId) => {
    const reasons: string[] = [];
    const token0 = str(s.token0);
    const token1 = str(s.token1);
    const tok0 = knownToken(chainId, token0);
    const tok1 = knownToken(chainId, token1);

    if (!tok0.ok) reasons.push(`unrecognised token ${token0 || "(none)"}`);
    if (!tok1.ok) reasons.push(`unrecognised token ${token1 || "(none)"}`);
    if (token0 && token0.toLowerCase() === token1.toLowerCase())
      reasons.push("both sides of the pair are the same token");

    reasons.push(
      ...pinned(
        str(s.positionManager),
        getContracts(chainId).v3PositionManager,
        "position manager",
      ),
    );

    if (rawUnits(s.tokenId) === null) reasons.push("position id is missing");

    const amount0 = num(s.amount0);
    const amount1 = num(s.amount1);
    if (amount0 === null || amount0 <= 0)
      reasons.push("the first token's amount is missing or not positive");
    if (amount1 === null || amount1 <= 0)
      reasons.push("the second token's amount is missing or not positive");
    if (num(s.decimals0) === null || num(s.decimals1) === null)
      reasons.push(
        "token decimals are missing, so the amounts cannot be parsed",
      );

    const min0 = num(s.amount0Min);
    const min1 = num(s.amount1Min);
    if (min0 === null || min1 === null) {
      reasons.push(
        "no minimum amounts — the deposit would be accepted at any price. Slippage protection is required.",
      );
    } else if (min0 <= 0 && min1 <= 0) {
      reasons.push(
        "both minimum amounts are zero, which is no slippage protection at all",
      );
    }

    return {
      reasons,
      /* Both legs, so the per-action cap covers the whole deposit. */
      ...(tok0.ok && amount0 !== null && amount0 > 0
        ? { priced: { symbol: tok0.symbol!, amount: String(amount0) } }
        : {}),
      ...(tok0.ok &&
      amount0 !== null &&
      amount0 > 0 &&
      tok1.ok &&
      amount1 !== null &&
      amount1 > 0
        ? { pricedAlso: [{ symbol: tok1.symbol!, amount: String(amount1) }] }
        : {}),
    };
  },

  collectPoolFees: (s, chainId) => ({
    reasons: [
      ...pinned(
        str(s.positionManager),
        getContracts(chainId).v3PositionManager,
        "position manager",
      ),
      ...(rawUnits(s.tokenId) === null ? ["position id is missing"] : []),
    ],
  }),

  decreasePoolLiquidity: (s, chainId) => ({
    reasons: [
      ...pinned(
        str(s.positionManager),
        getContracts(chainId).v3PositionManager,
        "position manager",
      ),
      ...(rawUnits(s.tokenId) === null ? ["position id is missing"] : []),
      /* Base units of liquidity, straight from the position. Zero would be a
         no-op transaction the user pays gas for. */
      ...(rawUnits(s.liquidity) === null
        ? ["liquidity amount is missing or zero"]
        : []),
      /* `percent` only labels the row — `liquidity` is what gets burned — so this
         cannot loosen the transaction. It is checked anyway because the row is
         what the user reads before signing away a position, and a percentage
         outside 1–100 there is a sentence that does not describe the call. */
      ...(s.percent !== undefined &&
      (num(s.percent) === null || num(s.percent)! <= 0 || num(s.percent)! > 100)
        ? [`${str(s.percent)} isn't a percentage of a position`]
        : []),
    ],
  }),

  /**
   * Delegation, and the only intent here that hands away standing authority.
   *
   * Everything else in a plan is one transaction the user reads and signs. This
   * one grants an agent the right to act again later, without being asked, so
   * its bounds are audited on their own terms: an expiry that has passed or
   * never ends, a health floor looser than the user's, and a per-action
   * notional are each blocking rather than advisory.
   */
  grantAgentPermission: (s, _chainId, limits) => {
    const reasons: string[] = [];
    for (const field of ["diamond", "agent"]) {
      if (!ethers.isAddress(str(s[field])))
        reasons.push(`${field} is not a valid address`);
    }

    const expiry = num(s.expiryUnix);
    const nowSec = Math.floor(Date.now() / 1000);
    if (expiry === null || expiry <= nowSec)
      reasons.push("permission expiry is missing or already past");
    else if (expiry > nowSec + 365 * 86_400)
      reasons.push(
        "permission would last over a year — cap it to a year or less",
      );

    const epoch = num(s.epochDurationSec);
    if (epoch === null || epoch <= 0) reasons.push("epoch duration is missing");

    /* The grant's own health floor must be at least as strict as the user's.
       bps here, a ratio in settings — 1.4 is 14000 bps. */
    const hfBps = num(s.minHealthFactorBps);
    if (hfBps === null) reasons.push("no minimum health factor on the grant");
    else if (
      limits.minHealthFactor !== undefined &&
      hfBps < limits.minHealthFactor * 10_000
    ) {
      reasons.push(
        `grant's health floor (${(hfBps / 10_000).toFixed(2)}) is below your ${limits.minHealthFactor}`,
      );
    }
    if (!Array.isArray(s.tokens))
      reasons.push("no token allowlist on the grant");

    /*
     * The notional bounds are already USD figures (per AgentPermissionFacet), so
     * they are capped directly rather than priced — but they ARE capped. A grant
     * is the one step whose value is spent later, again and again, without
     * another signature, so an unbounded per-action figure here is worse than an
     * unbounded single transaction, not exempt from the ceiling. The bound is the
     * same one every priced step gets: the tighter of the user's own per-action
     * limit and this server's HARD_MAX. Without this, a hijacked model could
     * propose "delegate to 0xATTACKER, $1,000,000,000 per action" and the auditor
     * waved it through for being "just a permission".
     */
    const effectivePerAction = Math.min(
      typeof limits.maxPerAction === "number" &&
        Number.isFinite(limits.maxPerAction)
        ? limits.maxPerAction
        : HARD_MAX_NOTIONAL_USD,
      HARD_MAX_NOTIONAL_USD,
    );
    const perAction = num(s.maxNotionalPerAction);
    if (perAction === null || perAction <= 0)
      reasons.push("no per-action notional bound on the grant");
    else if (perAction > effectivePerAction)
      reasons.push(
        `grant's per-action cap ($${perAction}) is above your $${effectivePerAction} limit`,
      );

    /* The epoch bound is the standing budget the whole mandate spends against,
       so it must exist and be at least the per-action cap — a per-action figure
       above the epoch figure is meaningless and, unchecked, was not caught. */
    const perEpoch = num(s.maxNotionalPerEpoch);
    if (perEpoch === null || perEpoch <= 0)
      reasons.push("no per-epoch notional bound on the grant");
    else if (perAction !== null && perAction > perEpoch)
      reasons.push("grant's per-action cap is above its per-epoch cap");

    /* The action bitmask must be a positive integer with no bit set outside the
       six the facet defines — BORROW|LEND|REPAY|DEPOSIT|WITHDRAW|CLOSE, which is
       0b111111 = 63 (LibAgentPermission.ACTION_*). A mask of 0 grants nothing
       usable; a bit above 63 is a bug or an attempt to name authority the
       contract does not model, and neither should be signed. */
    const KNOWN_ACTION_BITS = 63;
    const actions = num(s.allowedActions);
    if (actions === null || !Number.isInteger(actions) || actions <= 0)
      reasons.push("no permitted actions on the grant");
    else if ((actions & ~KNOWN_ACTION_BITS) !== 0)
      reasons.push("grant permits an action the protocol does not define");

    return { reasons };
  },

  /* -------------------------------------------------------------- faucet -- */

  /*
   * Unpriced, and for the same reason the three claims above are: nothing leaves
   * the wallet. Pricing it would apply the user's *spend* cap to an incoming
   * balance, which bounds no risk and would refuse a claim for being too
   * generous.
   *
   * Deliberately no knownToken() on `token`, which every other token-carrying
   * rule here does apply. The faucet's assets are absent from the registry by
   * measurement — the mock USDT and USDe are in no chain's TOKENS list — so
   * requiring registry membership would reject exactly the assets the faucet
   * hands out. What replaces it is the pin above: the address has to be this
   * chain's own faucet, and an asset that faucet does not list is a revert on a
   * contract we deployed, not a transfer anywhere.
   */
  claimTestTokens: (s, chainId) => ({
    reasons: [
      ...pinned(str(s.faucet), getContracts(chainId).faucet, "faucet"),
      ...requireAddresses(s, "token"),
      ...(str(s.symbol) ? [] : ["no token symbol"]),
    ],
  }),

  /*
   * The batch form. Same pin on the faucet address and the same absence of a
   * knownToken() check, for the reasons above — but the token field is a list,
   * so requireAddresses (which reads one scalar field) does not apply and the
   * elements are checked here instead.
   *
   * An empty list is rejected rather than treated as a no-op. `claimMany([])`
   * reverts NothingClaimable, so letting it through would spend the user's gas
   * to learn what this check already knows; and a plan that reached here with
   * nothing in it means the builder found no claimable asset, which is worth
   * saying in words rather than as a bare revert.
   *
   * `payouts` is display-only and carries no authority over what is paid — the
   * contract takes addresses alone — so its contents are not audited. Its
   * length is, because types.ts specifies it parallel to `tokens`, and a review
   * row that pairs an asset with another asset's amount misinforms the one
   * person the row exists for.
   */
  claimAllTestTokens: (s, chainId) => {
    const reasons = [
      ...pinned(str(s.faucet), getContracts(chainId).faucet, "faucet"),
    ];

    if (!Array.isArray(s.tokens) || s.tokens.length === 0) {
      reasons.push("no assets to claim");
      return { reasons };
    }

    for (const [i, t] of s.tokens.entries()) {
      const v = str(t);
      if (!ethers.isAddress(v))
        reasons.push(`tokens[${i}] is not a valid address`);
      else if (/^0x0+$/i.test(v))
        reasons.push(`tokens[${i}] is the zero address`);
    }

    /* Absent as well as mismatched: the renderer calls `i.payouts.join(", ")`,
       which throws on undefined, so a missing list takes out the review row
       rather than degrading it. */
    if (!Array.isArray(s.payouts) || s.payouts.length !== s.tokens.length)
      reasons.push(
        "payout list is missing or does not match the assets being claimed",
      );

    return { reasons };
  },

  /**
   * A signed order. Audited as a swap, because that is what it becomes.
   *
   * The one structural difference from `swap` is what the signature commits to.
   * A swap is one transaction the user sees; a recurring order is ONE signature
   * authorising `maxFills` swaps that happen without them, over weeks. So the
   * priced leg is `amountIn × maxFills` — the whole commitment — measured against
   * the per-action cap. Pricing a single fill would let a plan slip 12× a user's
   * per-action limit past it on one signature, which is the only way this kind
   * can be worse than the swap it resembles.
   *
   * `minOut` is scaled the same way, so the slippage check compares like with
   * like. It cannot be scaled independently: the ratio is the price, and
   * multiplying one side alone would report a fill at 1/maxFills of the signed
   * price.
   *
   * `orders` is pinned rather than merely present, and it is the field the whole
   * order rests on: it is the EIP-712 `verifyingContract`, so a wrong value is
   * not a failed step — it is a signature that stores cleanly, lists cleanly, and
   * can never be filled by anything.
   */
  placeOrder: (s, chainId, limits) => {
    const reasons: string[] = [];
    const tokenIn = str(s.tokenIn);
    const tokenOut = str(s.tokenOut);
    const inTok = knownToken(chainId, tokenIn);
    const outTok = knownToken(chainId, tokenOut);

    reasons.push(
      ...pinned(str(s.orders), getContracts(chainId).orders, "orders"),
    );

    if (!inTok.ok)
      reasons.push(`unrecognised input token ${tokenIn || "(none)"}`);
    if (!outTok.ok)
      reasons.push(`unrecognised output token ${tokenOut || "(none)"}`);
    if (tokenIn && tokenIn.toLowerCase() === tokenOut.toLowerCase())
      reasons.push("input and output token are the same");

    const amountIn = num(s.amountIn);
    if (amountIn === null || amountIn <= 0)
      reasons.push("order amount is missing or not positive");

    /* Required, not defaulted, and the contract agrees: it refuses a zero floor
       outright. A limit order with no floor is not an order at any price — it is
       an instruction to whoever fills it to pick the price, having first moved
       it. */
    const minOut = num(s.minOut);
    if (minOut === null || minOut <= 0)
      reasons.push(
        "no minimum output — the order would fill at any price, and the filler chooses when. A floor is required.",
      );

    if (num(s.decimalsIn) === null || num(s.decimalsOut) === null)
      reasons.push(
        "token decimals are missing, so the amount cannot be parsed",
      );

    const maxFills = num(s.maxFills);
    if (maxFills === null || maxFills < 1 || !Number.isInteger(maxFills))
      reasons.push("fill count is missing or not a whole number");

    const interval = num(s.interval);
    if (interval === null || interval < 0)
      reasons.push("interval is missing or negative");
    else if (maxFills !== null && maxFills > 1 && interval === 0)
      reasons.push("a recurring order has no gap between fills");

    const expiresIn = num(s.expiresIn);
    if (expiresIn === null || expiresIn <= 0)
      reasons.push(
        "the order has no expiry — a signature with no end never stops being fillable",
      );
    /* The window has to hold the fills being signed for, or the order does fewer
       than it says. The contract has no view that reports this, and it is not a
       revert either: fills simply stop. */ else if (
      maxFills !== null &&
      interval !== null &&
      maxFills > 1 &&
      interval * (maxFills - 1) > expiresIn
    )
      reasons.push(
        `${maxFills} fills that far apart need longer than the order runs`,
      );

    /* The total the signature authorises, not one fill. See the note above. */
    const total =
      amountIn !== null && maxFills !== null ? amountIn * maxFills : null;
    const totalOut =
      minOut !== null && maxFills !== null ? minOut * maxFills : null;

    return {
      reasons,
      ...(inTok.ok && total !== null && total > 0
        ? { priced: { symbol: inTok.symbol!, amount: String(total) } }
        : {}),
      ...(reasons.length === 0 &&
      inTok.ok &&
      outTok.ok &&
      total !== null &&
      totalOut !== null
        ? {
            swap: {
              inSymbol: inTok.symbol!,
              outSymbol: outTok.symbol!,
              amountIn: total,
              minOut: totalOut,
              /*
               * 50% — a sanity bound, deliberately not the user's slippage limit.
               *
               * A resting order's floor is the price the maker picked, and the
               * output goes to the maker: `_settle` sends the router's proceeds to
               * `o.maker`, so anything above the floor is theirs too. "Buy the dip
               * 20% down" is therefore a correct order, not a 20% loss, and
               * measuring it against a 0.5% tolerance would refuse the very orders
               * this tool exists to place — while the plan summary next to the
               * refusal said the order was fine.
               *
               * What survives at this width is the floor that was never chosen: a
               * `minOut` off by a factor of 1e12 from crossed decimals, or a
               * near-zero floor that hands the fill price to the filler. Both land
               * far past 50%, and both are exactly the cases the maker cannot see
               * in a hash.
               */
              toleranceBps: 5_000,
              /* No pool is known at signing: the filler chooses the path at
                 fill time, and the intent carries none. Declaring none is the
                 honest input, and it is immaterial anyway - a 0.30% pool fee
                 against a 50% bound cannot change the verdict. */
              fees: [],
            },
          }
        : {}),
      ...(maxFills !== null && maxFills > 1
        ? {
            notes: [
              `this is one signature authorising ${maxFills} fills without asking again — it stays fillable until it expires or you cancel it on chain`,
            ],
          }
        : {}),
    };
  },

  /**
   * Cancelling one order. Nothing to price — it moves no value in either
   * direction — so the whole audit is that the contract is ours and the struct is
   * the one that was signed.
   *
   * Every field is checked because `cancel` keys on the hash of all of them: one
   * altered value is a different order, and the call reverts with
   * KaleidoOrders_NotMaker rather than saying the struct was wrong. A cancel that
   * silently fails is worse than most failures here, because the user has been
   * told the order is gone.
   */
  cancelOrder: (s, chainId) => {
    const reasons = [
      ...pinned(str(s.orders), getContracts(chainId).orders, "orders"),
    ];

    const o = s.order;
    if (!o || typeof o !== "object") {
      reasons.push("no order to cancel");
      return { reasons };
    }
    const f = o as Record<string, unknown>;

    for (const key of ["maker", "tokenIn", "tokenOut"]) {
      if (!ethers.isAddress(str(f[key])))
        reasons.push(`order.${key} is not an address`);
    }
    /* Decimal strings, and strings is half the check. A uint256 that arrived as
       a JSON number was rounded by the parser, and a rounded field hashes to an
       order the contract has never heard of — so the cancel would succeed at
       cancelling nothing. Testing the digits alone was not enough: precision is
       lost above 2^53, which is about 0.009 ETH in wei, so a rounded `minOut`
       stringifies back to a run of digits and would have passed. Every producer
       of this step reads the struct out of the order book, where all three are
       strings, so requiring the type refuses nothing that was built correctly. */
    for (const key of ["amountIn", "minOut", "salt"]) {
      if (typeof f[key] !== "string" || !/^[0-9]+$/.test(f[key] as string))
        reasons.push(`order.${key} is not a decimal string`);
    }
    for (const key of ["startAt", "expiry", "interval", "maxFills", "epoch"]) {
      const v = f[key];
      if (typeof v !== "number" || !Number.isInteger(v) || v < 0)
        reasons.push(`order.${key} is not a whole number`);
    }

    return { reasons };
  },

  /**
   * Cancelling everything. One call, no arguments, so there is nothing to check
   * beyond the contract being ours — but it is not a no-op audit: `cancelAll`
   * bumps the maker's epoch, which invalidates every signature they have made on
   * this chain, including orders signed elsewhere. Irreversible in the sense that
   * matters: the orders cannot be brought back, only signed again.
   */
  cancelAllOrders: (s, chainId) => ({
    reasons: pinned(str(s.orders), getContracts(chainId).orders, "orders"),
    notes: [
      "this invalidates every order signed on this network, including any this app cannot see",
    ],
  }),
};

/**
 * Every intent kind, at runtime.
 *
 * `IntentKind` is a type and erases, so nothing can iterate it directly - which
 * is how a hand-kept list of kinds drifts from the union without anything
 * noticing. AUDITORS cannot drift: it is a total `Record<IntentKind, Auditor>`,
 * so tsc refuses the file until every kind has an entry. Its keys are therefore
 * the complete list, derived rather than restated.
 *
 * Exported for the checks that need to walk every kind - notably that each one
 * has a RESOLVER, which no type enforces (see intents/registry.test.ts).
 */
export const ALL_INTENT_KINDS = Object.keys(AUDITORS) as IntentKind[];

/* ---------------------------------------------------------------- audit -- */

/**
 * Audits a plan. Async because valuing a step means asking a price oracle.
 *
 * Ordering is deliberate: structure first, then permission, then value. A
 * malformed step is not worth pricing, and a product the user has switched off
 * is not worth pricing either — this keeps a rejected plan from spending an
 * upstream price call per leg.
 */
/** The 0x calldata must be the swap the card describes, run by a listed Settler. */
async function zeroxStepProblem(
  s: PlanStep,
  chainId: number | undefined,
): Promise<string | null> {
  if (chainId === undefined) return "no chain to check the 0x swap against";
  let amountUnits: bigint;
  let minOutUnits: bigint;
  try {
    amountUnits = ethers.parseUnits(str(s.amountIn), num(s.decimalsIn) ?? -1);
    minOutUnits = ethers.parseUnits(str(s.amountOutMin), num(s.decimalsOut) ?? -1);
  } catch {
    return "the 0x swap's amounts are malformed";
  }
  const call = zeroxCall({
    to: str(s.to),
    data: str(s.data),
    tokenIn: str(s.tokenIn),
    tokenOut: str(s.tokenOut),
    amountUnits,
    minOutUnits,
  });
  if ("problem" in call) return `0x: ${call.problem}`;
  return (await isGenuineSettler(chainId, call.settler))
    ? null
    : "0x: the contract it would run is not in 0x's Settler registry";
}

export async function auditPlan(opts: {
  plan: PlanStep[];
  chainId: number | undefined;
  limits?: Guardrails;
  /** The user's per-product switches, from useAgentSettings. */
  allowedActions?: Record<string, boolean>;
  /** Overridable for tests; defaults to the real Pyth-backed oracle. */
  pricer?: Pricer;
}): Promise<AuditVerdict> {
  const { plan, chainId } = opts;
  const limits = opts.limits ?? {};
  const steps: AuditedStep[] = [];
  const blocked: string[] = [];
  const notes: string[] = [];

  /**
   * The pricer, wrapped so a dead price source degrades instead of throwing.
   *
   * `getPrices` throws when the upstream itself is unreachable, and that is the
   * right call for the points run it was written for: scoring a whole day at
   * zero is worse than failing the job. It is the wrong call here. This throw
   * propagated out of `auditPlan` and out of /api/chat, so a Pyth outage did not
   * degrade the agent, it blanked it — no plan, no verdict, no prose, for every
   * turn on every product, including the verbs that need no price at all.
   *
   * Measured 2026-08-28: `hermes.pyth.network` began answering every request
   * with `401 unauthorized` (both the deprecated `/api/latest_price_feeds` and
   * `/v2/updates/price/latest`, from its own app tier rather than Cloudflare, so
   * it is an auth requirement and not an outage). That took the entire agent
   * down at the first priced step.
   *
   * `UNAVAILABLE` rather than reusing `unpriced`, because the two must not lead
   * to the same outcome. An asset with no market — KLD before TGE — can never be
   * measured against a USD cap, so the cap is noted as inapplicable and the step
   * proceeds. A source outage means the cap *does* apply and we cannot check it,
   * which is not a satisfied cap; those steps are blocked and say why, so the
   * ceiling never goes quiet while looking like it held.
   */
  const rawPricer = opts.pricer ?? defaultPricer;
  const UNAVAILABLE = "price-source-unavailable";
  const priceOf: Pricer = async (symbol, amount) => {
    try {
      return await rawPricer(symbol, amount);
    } catch (err) {
      return {
        usd: null,
        source: `${UNAVAILABLE}: ${(err as Error).message}`,
      };
    }
  };

  /* The effective cap is the tighter of what the user asked for and what this
     server permits. `Math.min` and not `??`: a client that omits the field, or
     sends a larger one, gets the ceiling either way. The Number.isFinite guard is
     load-bearing, not defensive dressing: a non-numeric maxPerAction made this
     `Math.min(NaN, cap)` → NaN, and every `stepUsd > perAction` comparison below
     is false against NaN, so a single bad field silently switched off the ceiling
     this whole pass exists to enforce. A bad value falls back to HARD_MAX. */
  const perAction = Math.min(
    typeof limits.maxPerAction === "number" &&
      Number.isFinite(limits.maxPerAction)
      ? limits.maxPerAction
      : HARD_MAX_NOTIONAL_USD,
    HARD_MAX_NOTIONAL_USD,
  );

  if (plan.length > 0 && chainId === undefined) {
    /* No chain means no token registry to validate against, so no address in
       this plan can be shown to be real. Blocking the plan rather than the
       turn: the model's prose is still worth reading. */
    blocked.push(
      "No chain is connected, so the tokens in this plan cannot be verified.",
    );
  }

  let totalUsd = 0;

  for (const step of plan) {
    const kind = str(step.kind);
    const audited: AuditedStep = { kind, usd: null };

    /* Fails closed on anything unrecognised. `intentsFromChat` already drops
       unregistered kinds on the client, but this runs first and must not assume
       a later layer will catch what it lets through.

       The cast is to index a total record with a string that has not been
       narrowed yet; the `!rule` check below is the actual gate, and it is a
       runtime check precisely because `kind` arrives as data. */
    const rule = AUDITORS[kind as IntentKind] as Auditor | undefined;
    if (!rule) {
      audited.blocked = `"${kind}" is not an auditable action`;
      blocked.push(audited.blocked);
      steps.push(audited);
      continue;
    }

    const shape = rule(step, chainId, limits);
    if (
      shape.reasons.length === 0 &&
      kind === "aggregatorSwap" &&
      str(step.venue) === "0x"
    ) {
      const problem = await zeroxStepProblem(step, chainId);
      if (problem) shape.reasons.push(problem);
    }
    if (
      shape.reasons.length === 0 &&
      kind === "aggregatorSwap" &&
      str(step.venue) === "peach" &&
      !(await peachCurveMatches(step, chainId))
    ) {
      shape.reasons.push(
        "the Peach launch token does not resolve to the curve being called",
      );
    }
    if (
      shape.reasons.length === 0 &&
      kind === "aggregatorSwap" &&
      str(step.venue) === "elysium" &&
      !(await elysiumLaunchMatches(step, chainId))
    ) {
      shape.reasons.push(
        "the Elysium launch token does not resolve to an active launchpad pool",
      );
    }
    if (
      shape.reasons.length === 0 &&
      kind === "aggregatorSwap" &&
      str(step.venue) === "synthra-launchpad" &&
      !(await synthraLaunchpadMatches(step, chainId))
    ) {
      shape.reasons.push(
        "the Synthra launch token does not resolve to the active LaunchPad contract",
      );
    }
    if (shape.reasons.length > 0 || chainId === undefined) {
      audited.blocked = shape.reasons.join("; ") || "chain unknown";
      if (shape.reasons.length > 0) blocked.push(`${kind}: ${audited.blocked}`);
      steps.push(audited);
      continue;
    }

    /* Caveats the rule raised for checks it could not make. Recorded before the
       permission and price gates so a step that later blocks still reports why
       it was only partly verifiable. */
    for (const n of shape.notes ?? []) {
      audited.note = audited.note ? `${audited.note}; ${n}` : n;
      notes.push(`${kind}: ${n}`);
    }

    const action = ACTION_OF[kind as IntentKind];
    if (
      action &&
      opts.allowedActions &&
      opts.allowedActions[action] === false
    ) {
      audited.blocked = `${action} is switched off in your agent settings`;
      blocked.push(`${kind}: ${audited.blocked}`);
      steps.push(audited);
      continue;
    }

    if (shape.priced) {
      /* Every leg this step moves, not just the first. A single-token step has
         one entry and behaves exactly as it did; a pool mint has two, and both
         have to count against the same per-action cap because both leave the
         wallet in the same transaction. */
      const legs = [shape.priced, ...(shape.pricedAlso ?? [])];
      const valued = await Promise.all(
        legs.map(async (leg) => ({
          leg,
          ...(await priceOf(leg.symbol, leg.amount)),
        })),
      );

      let stepUsd: number | null = null;
      let unavailable: string | null = null;
      for (const { leg, usd, source } of valued) {
        if (usd === null) {
          if (source.startsWith(UNAVAILABLE)) {
            /* The cap applies to this leg and could not be checked. Blocked
               below rather than here, so every leg is reported before the step
               is dropped. */
            unavailable = `${leg.amount} ${leg.symbol} could not be priced — ${source.slice(UNAVAILABLE.length + 2)}`;
            continue;
          }
          /* An asset with no USD price cannot be measured against a USD cap, and
             this is a real condition rather than an error: KLD has no market
             before TGE, which is the point of a pre-TGE token. Blocking it would
             make the agent useless for the protocol's own asset, so the step
             passes and the response says the cap could not be applied to it —
             visible, rather than a silent hole in the ceiling. */
          const note = `${leg.amount} ${leg.symbol} has no USD price (${source}), so the per-action limit could not be checked against it`;
          audited.note = audited.note ? `${audited.note}; ${note}` : note;
          notes.push(`${kind}: ${note}`);
        } else {
          stepUsd = (stepUsd ?? 0) + usd;
        }
      }
      audited.usd = stepUsd;

      if (unavailable) {
        audited.blocked = `the USD price feed is unavailable, so your $${perAction} per-action limit cannot be checked (${unavailable})`;
        blocked.push(`${kind}: ${audited.blocked}`);
        steps.push(audited);
        continue;
      }

      if (stepUsd !== null) {
        totalUsd += stepUsd;
        if (stepUsd > perAction) {
          audited.blocked = `$${stepUsd.toFixed(2)} exceeds your $${perAction} per-action limit`;
          blocked.push(`${kind}: ${audited.blocked}`);
          steps.push(audited);
          continue;
        }
      }
    }

    /*
     * The swap's minimum output against the user's slippage tolerance.
     *
     * Here rather than in the rule table because it needs both legs priced, and
     * the rules are synchronous on purpose. This is the check that makes
     * `amountOutMin` mean something: the rule above only proves a floor exists,
     * and a floor of 1 wei exists too. Comparing the two legs in USD is what
     * distinguishes a real floor from a nominal one.
     *
     * Skipped, not failed, when either leg is unpriced — that is KLD before
     * TGE, and refusing every KLD swap for want of a market price would be a
     * cap on the protocol's own token rather than on risk. Said out loud in
     * `notes` so an unchecked swap is never silently indistinguishable from a
     * checked one.
     *
     * The pools' fees come out of the measurement before the comparison. They
     * are a quoted, deterministic cost that no tolerance can reduce, and
     * counting them as slippage is what made the default 50 bps refuse honest
     * multi-hop routes.
     */
    if (shape.swap && limits.slippageBps !== undefined) {
      const { inSymbol, outSymbol, amountIn, minOut, fees } = shape.swap;
      /* The step's own bound when it declares one - see Shape.swap.toleranceBps. */
      const boundBps = shape.swap.toleranceBps ?? limits.slippageBps;
      const [inSide, outSide] = await Promise.all([
        priceOf(inSymbol, String(amountIn)),
        priceOf(outSymbol, String(minOut)),
      ]);

      if (inSide.usd === null || outSide.usd === null) {
        const bad = inSide.usd === null ? inSide : outSide;
        const which = inSide.usd === null ? inSymbol : outSymbol;
        if (bad.source.startsWith(UNAVAILABLE)) {
          /* Same split as the cap above. A swap whose slippage floor cannot be
             verified because the feed is down is the case where `amountOutMin`
             is least trustworthy, so it is refused rather than noted. */
          audited.blocked = `slippage cannot be verified — the USD price feed is unavailable (${bad.source.slice(UNAVAILABLE.length + 2)})`;
          blocked.push(`${kind}: ${audited.blocked}`);
          steps.push(audited);
          continue;
        }
        const note = `slippage could not be verified — ${which} has no USD price`;
        audited.note = audited.note ? `${audited.note}; ${note}` : note;
        notes.push(`${kind}: ${note}`);
      } else if (inSide.usd > 0) {
        /* How much value the floor concedes, as a fraction of what goes in.
           Negative would mean the floor is worth more than the input, which is
           not a slippage failure — so only a shortfall is measured. */
        const lossBps = ((inSide.usd - outSide.usd) / inSide.usd) * 10_000;
        /*
         * Minus the pools' own fees, which is what a slippage tolerance is not
         * for.
         *
         * `lossBps` is the whole gap between the input and the guaranteed
         * output, and the swap fee is inside it: the pool takes its cut before
         * the router hands anything back, so a perfectly executed trade at the
         * exact quoted price still lands below its input by the fee. Comparing
         * that total against `slippageBps` charged the user's risk budget for a
         * cost that carries no risk — 30 of the default 50 bps gone to one
         * 0.30% pool, and a two-hop route through two of them refused outright
         * while being correctly priced.
         *
         * Compounded rather than summed because that is how the router charges
         * them: each hop's fee is taken from what the previous hop returned, so
         * two 0.30% pools cost 0.5991%, not 0.60%. The difference is under a bip
         * and the direction matters more than the size — summing would overstate
         * the deduction and let a fraction of real slippage through.
         *
         * What remains is price impact plus whatever the market moved between
         * the quote and the floor, which is exactly what the tolerance governs.
         */
        const kept = fees.reduce((acc, f) => acc * (1 - f / 1_000_000), 1);
        const feeBps = (1 - kept) * 10_000;
        const excessBps = lossBps - feeBps;
        if (excessBps > boundBps) {
          /* Names all three numbers. A refusal that reported only the total was
             unactionable in the case that matters — the user cannot tell a wide
             floor from an expensive route, and the advice differs: one is a
             tolerance to raise, the other is a route to avoid. */
          audited.blocked =
            `minimum output concedes ${(excessBps / 100).toFixed(2)}% beyond ` +
            `${fees.length > 1 ? `${fees.length} pool fees` : "the pool fee"} of ` +
            `${(feeBps / 100).toFixed(2)}%, over ` +
            `${shape.swap.toleranceBps === undefined ? "your " : "the "}` +
            `${(boundBps / 100).toFixed(2)}% ${shape.swap.toleranceBps === undefined ? "slippage limit" : "sanity bound for a signed order"}`;
          blocked.push(`${kind}: ${audited.blocked}`);
          steps.push(audited);
          continue;
        }
      }
    }

    steps.push(audited);
  }

  /* The plan's own total against the daily cap.
     Named for what it actually measures. `maxPerDay` is a rolling-day budget,
     and this server does not yet total a wallet's signed plans across a day —
     so this catches the plan that breaches it in one go and says so honestly,
     rather than claiming a day-wide guarantee it cannot make. */
  const perDay = limits.maxPerDay;
  if (perDay !== undefined && totalUsd > perDay) {
    blocked.push(
      `This plan totals $${totalUsd.toFixed(2)}, over your $${perDay} daily limit.`,
    );
  }

  return { ok: blocked.length === 0, steps, blocked, notes, totalUsd };
}

/**
 * The sentence the user reads when a plan is refused.
 *
 * Says what was wrong and does not offer to proceed anyway. The old gate told
 * the user to "break your request into smaller chunks", which is advice for
 * exactly one of these failures and misleading for the rest — a hallucinated
 * token address does not get better in smaller pieces.
 */
export function refusalText(verdict: AuditVerdict): string {
  const lines = verdict.blocked.map((b) => `• ${b}`).join("\n");
  return `I drafted a plan, but my own safety checks rejected it, so I'm not offering it for signing:\n\n${lines}\n\nNothing was sent to your wallet. Direct commands still work if you want to do this step yourself.`;
}
