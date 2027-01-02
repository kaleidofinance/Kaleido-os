import { ethers } from "ethers";
import {
  buildOrder,
  describeDuration,
  describeInterval,
  signOrder,
  submitOrder,
} from "@/lib/dex/orders";
import { formatInterestRate } from "@/constants/utils/FormatInterestRate";
import agentPermissionAbi from "@/abi/AgentPermissionFacet.json";
import { getContracts, isNativeSentinel } from "@/constants/registry";
import { CHAINS_BY_ID } from "@/constants/chains";
import { initialSqrtPriceX96, sortMintParams } from "@/lib/dex/liquidity";
import { encodeV3Path } from "@/lib/dex/route";
import { getKyberSwapExecution } from "@/lib/swap/kyberswap";
import { getFlyTradeExecution } from "@/lib/swap/flytrade";
import { getLifiSwapExecution } from "@/lib/swap/lifi";
import { getZeroxSwapExecution } from "@/lib/swap/zerox";
import { getSynthraExecution } from "@/lib/swap/synthra";
import { getPeachTradeExecution } from "@/lib/peach/route";
import { getSynthraLaunchpadTradeExecution } from "@/lib/synthraLaunchpad/route";
import { getElysiumTradeExecution } from "@/lib/elysium/route";
import { PERMIT2 } from "@/lib/argus/swap";
import { register } from "./registry";
import { LENDING_ABI } from "./lendingAbi";
import type { Intent } from "./types";

/**
 * Intent definitions. Each pairs a pure renderer with a resolver that builds an
 * ethers contract from ctx.signer and sends — the same execution shape the
 * legacy hooks use internally, just decoupled from React so the registry can
 * drive it. Importing this module registers everything (see ./index).
 */

const ERC20_ABI = [
  "function approve(address spender, uint256 amount) external returns (bool)",
  "function allowance(address owner, address spender) external view returns (uint256)",
  "function transfer(address to, uint256 amount) external returns (bool)",
];

/*
 * Both router entry points, checked against
 * smart-contract/contracts/dex-v3/periphery/interfaces/ISwapRouter.sol.
 *
 * `exactInput` takes the packed path as its first tuple member and has no
 * `sqrtPriceLimitX96` — a multi-hop swap cannot express a per-pool price limit,
 * which is why `amountOutMinimum` is the only protection a path has and why the
 * auditor treats a missing one as fatal rather than defaulting it.
 *
 * The last two are the native-currency path, from PeripheryPayments and
 * Multicall. `multicall` is `payable` and uses `delegatecall`, so `msg.sender`
 * and `msg.value` are the user's inside the swap — which is what lets one
 * signature both wrap and unwrap. `refundETH` is deliberately absent: it matters
 * for exact-OUTPUT swaps, where the router may keep change, and every swap this
 * app builds is exact-input, so the whole `value` is always consumed.
 */
const V3_ROUTER_ABI = [
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96)) external payable returns (uint256 amountOut)",
  "function exactInput((bytes path, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum)) external payable returns (uint256 amountOut)",
  "function unwrapWETH9(uint256 amountMinimum, address recipient) external payable",
  "function multicall(bytes[] data) external payable returns (bytes[] results)",
];

/**
 * Sends one of the two router entry points, wrapping or unwrapping as the
 * intent's native flags ask.
 *
 * Shared by both swap resolvers because the native handling is identical and the
 * only difference is which function the calldata names — and because a second
 * copy of it is exactly how the quote path and the signing path came apart
 * before (see useV3SwapRouter's docstring).
 *
 * THREE SHAPES, ONE SIGNATURE EACH:
 *
 *   - Neither end native: the plain call, recipient is the user.
 *   - `nativeIn`: the same call with `value` attached. `PeripheryPayments.pay()`
 *     wraps `msg.value` when the token it is asked to pull is WETH9, so there is
 *     no approve and no separate wrap transaction.
 *   - `nativeOut`: `multicall([swap, unwrapWETH9])` with the swap's recipient
 *     left as the zero address, which `exactInputInternal` maps to the router
 *     itself (SwapRouter.sol:86). The router therefore holds the WETH9 when
 *     `unwrapWETH9` runs, withdraws it and forwards ether to the user.
 *
 * `amountOutMinimum` is passed to `unwrapWETH9` as its own floor, not zero. It
 * reverts rather than short-paying when the router holds less — so the slippage
 * term is enforced twice, once by the swap and once by the payout, and a
 * multicall that somehow reached the unwrap with nothing to unwrap cannot
 * silently succeed having paid the user nothing.
 */
async function sendSwap(
  router: ethers.Contract,
  recipient: string,
  fn: "exactInputSingle" | "exactInput",
  /* Every tuple member except `recipient`, which this function chooses. */
  params: Record<string, unknown>,
  o: {
    nativeIn?: boolean;
    nativeOut?: boolean;
    amountIn: bigint;
    amountOutMinimum: bigint;
  },
) {
  const overrides = o.nativeIn ? { value: o.amountIn } : {};

  if (!o.nativeOut) {
    return router.getFunction(fn)({ ...params, recipient }, overrides);
  }

  const swapData = router.interface.encodeFunctionData(fn, [
    { ...params, recipient: ethers.ZeroAddress },
  ]);
  const unwrapData = router.interface.encodeFunctionData("unwrapWETH9", [
    o.amountOutMinimum,
    recipient,
  ]);
  return router.multicall([swapData, unwrapData], overrides);
}

/*
 * Two arguments, not three. `KLDVaultV2.deposit` is `(address _token, uint256
 * _amount)` — the vault derives the receipt token from its own `stKLD` storage
 * slot and never takes it from the caller. A three-argument declaration here is
 * not a cosmetic difference: the signature is what ethers hashes into the
 * selector, so `deposit(address,address,uint256)` sent 0x8340f549 at a vault
 * that only answers to 0x47e7ef24, and every agent-driven stake reverted with
 * no matching function. `useStake.ts:86` had it right all along, because it
 * reads the generated ABI rather than restating the signature.
 */
const VAULT_ABI = [
  "function deposit(address token, uint256 amount) external",
  /* The unstake lifecycle, restated from src/abi/KLDVaultAbi.json with the same
     care as `deposit` above: `requestWithdrawal` takes NO argument (the vault
     keys the cooldown on msg.sender), `withdraw` takes the token and amount, and
     `cancelWithdrawalRequest` takes nothing. A restated arity is a restated
     selector, so these are copied, not paraphrased. */
  "function requestWithdrawal() external",
  "function withdraw(address _token, uint256 _amount) external",
  "function cancelWithdrawalRequest() external",
];

/*
 * Minimal ProtocolFacet surface. Written out rather than imported from the full
 * ABI JSON so a resolver's calldata is readable next to the intent that builds
 * it, matching how the router and vault ABIs above are handled.
 *
 * The widths are load-bearing for the same reason as the vault above: two of
 * these take a `uint128` on the facet, and restating them as `uint256` encodes
 * the identical 32-byte word behind a different selector, which a diamond
 * rejects outright with FunctionNotFound. Checked against
 * artifacts/contracts/facets/ProtocolFacet.sol/ProtocolFacet.json — change a
 * width here only when the facet's own signature changes.
 */
/* The lending calls, shared with the simulator so a simulated step is the signed one. */
const PROTOCOL_ABI = LENDING_ABI;

const KFUSD_ABI = [
  "function mint(address to, uint256 kfUsdAmount, address collateralToken, uint256 collateralAmount) external",
  "function mintWithCollateral(address collateralToken, uint256 collateralAmount) external",
  "function redeem(uint256 amount, address outputToken) external",
];

const KAFUSD_ABI = [
  "function lockAssets(address assetToken, uint256 amount) external",
  "function requestWithdrawal(address asset, uint256 amount) external",
  "function completeWithdrawal() external",
];

const YIELD_TREASURY_ABI = [
  "function claimYield(address asset) external",
  "function claimAndCompound(address asset) external",
];

// collect, decreaseLiquidity and increaseLiquidity need no tick math — the
// position already holds its range — while mint and the pool initialiser do,
// which is why `lib/dex/liquidity.ts` exists and why the tuples below are
// spelled out in full rather than shared with useV3Positions.
const POSITION_MANAGER_ABI = [
  "function collect((uint256 tokenId, address recipient, uint128 amount0Max, uint128 amount1Max)) external payable returns (uint256 amount0, uint256 amount1)",
  "function decreaseLiquidity((uint256 tokenId, uint128 liquidity, uint256 amount0Min, uint256 amount1Min, uint256 deadline)) external payable returns (uint256 amount0, uint256 amount1)",
  "function increaseLiquidity((uint256 tokenId, uint256 amount0Desired, uint256 amount1Desired, uint256 amount0Min, uint256 amount1Min, uint256 deadline)) external payable returns (uint128 liquidity, uint256 amount0, uint256 amount1)",
  "function mint((address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint256 amount0Desired, uint256 amount1Desired, uint256 amount0Min, uint256 amount1Min, address recipient, uint256 deadline)) external payable returns (uint256 tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
  "function createAndInitializePoolIfNecessary(address token0, address token1, uint24 fee, uint160 sqrtPriceX96) external payable returns (address pool)",
];

const V3_FACTORY_ABI = [
  "function getPool(address tokenA, address tokenB, uint24 fee) external view returns (address pool)",
];

// uint128 max — "collect everything owed," matching useV3Positions.ts's own
// collectFees/removeLiquidity, not a value invented for this file.
const UINT128_MAX = "340282366920938463463374607431768211455";

/**
 * Six significant digits, trailing zeros trimmed — for the two pool renders.
 *
 * The minimums are exact base-unit strings formatted at the token's own decimals,
 * which for an 18-decimal leg means the row read "At least 1.011174111964746435
 * WETH" — every digit true and none of them information. Trimmed in the view
 * only: the intent's own `amount0Min` is what gets parsed and sent, so shortening
 * the label cannot loosen the floor.
 *
 * The dot check is not decoration. `toPrecision(6)` on 100000 returns "100000"
 * with no decimal point, and stripping trailing zeros off that would print a
 * range bound of 1.
 */
const sig = (n: number | string) => {
  const s = Number(n).toPrecision(6);
  return s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s;
};

// No `amount` in either. KaleidoTokenFaucet fixes the drip per asset, so the
// caller chooses which tokens and nothing else — see Faucet.sol.
const FAUCET_ABI = [
  "function claim(address token) external",
  "function claimMany(address[] tokens) external returns (uint256 paid)",
];

/* ---------------------------------------------------------------- approve -- */
async function waitForAllowance(
  signer: ethers.Signer,
  owner: string,
  tokenAddress: string,
  spender: string,
  needed: bigint,
): Promise<void> {
  const token = new ethers.Contract(tokenAddress, ERC20_ABI, signer);
  await pollUntil(async () => {
    const allowance: bigint = await token.allowance(owner, spender);
    return allowance >= needed;
  }, "The token approval is not visible on-chain yet. Wait a moment and try the swap again.");
}

/**
 * Poll `ready` until it holds, for up to ~20s, then throw `message`.
 *
 * Why so long: "Run all without stopping" sends the next step the instant the
 * previous receipt lands, and the read node can trail the node that mined it
 * by several seconds (publicnode and Arc's public RPCs both do, under load).
 * The old 5s window was shorter than that lag on a slow block, so the step
 * threw "approval is not visible" for an approval that was already on chain —
 * a failure stepping manually never showed, because the click was the delay.
 * Backs off 500ms → 2s. A read that throws counts as "not yet": a transient RPC
 * error mid-wait must not fail a step whose precondition is simply arriving.
 */
async function pollUntil(
  ready: () => Promise<boolean>,
  message: string,
): Promise<void> {
  const deadline = Date.now() + 20_000;
  let delay = 500;
  for (;;) {
    try {
      if (await ready()) return;
    } catch {
      /* transient read failure — keep waiting */
    }
    if (Date.now() + delay > deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, delay));
    delay = Math.min(delay * 2, 2_000);
  }
}

/**
 * Both allowances an Argus swap spends through: the ERC20 → Permit2 allowance and
 * Permit2's own grant to the router, unexpired. The Argus twin of
 * waitForAllowance — without it, running the plan without stopping could send
 * the swap before a lagging node sees the approvals just mined, and the wallet's
 * gas estimate reverts on a trade that would have succeeded a second later.
 */
async function waitForPermit2Allowance(
  signer: ethers.Signer,
  owner: string,
  tokenAddress: string,
  router: string,
  needed: bigint,
): Promise<void> {
  const token = new ethers.Contract(tokenAddress, ERC20_ABI, signer);
  const permit2 = new ethers.Contract(
    PERMIT2,
    [
      "function allowance(address owner, address token, address spender) view returns (uint160 amount, uint48 expiration, uint48 nonce)",
    ],
    signer,
  );
  await pollUntil(async () => {
    const erc: bigint = await token.allowance(owner, PERMIT2);
    if (erc < needed) return false;
    const [amount, expiration] = (await permit2.allowance(
      owner,
      tokenAddress,
      router,
    )) as [bigint, bigint, bigint];
    return (
      amount >= needed && expiration > BigInt(Math.floor(Date.now() / 1000))
    );
  }, "The approvals for this swap are not visible on-chain yet. Wait a moment and try the swap again.");
}

register("approve", {
  render: (i) => ({
    title: `Approve ${i.symbol}`,
    detail: i.unlimited
      ? "One-time approval to Permit2, so later trades of this token skip this step. Permit2 still limits what each router can spend."
      : "One-time approval.",
  }),
  resolve: async (ctx, i) => {
    await requireTokenCode(ctx, i.token, i.symbol);
    const token = new ethers.Contract(i.token, ERC20_ABI, ctx.signer);
    const needed = ethers.parseUnits(i.amount, i.decimals);

    // No-op when the allowance already covers it — cheaper and clearer than a
    // redundant approval. The step shows as "already approved".
    // Fail open on a flaky read. A rate-limited public RPC can answer this
    // eth_call with ethers' SERVER_ERROR "missing response for request" (BSC's
    // unkeyed nodes do under load). Left to throw, it aborted the whole approve
    // before the wallet was ever prompted — the user saw the step fail and no
    // signature request. So an unreadable allowance is treated as "unknown" and
    // we fall through to the approval, the same stance pollUntil takes where a
    // throwing read counts as not-yet. Worst case is a redundant approve when one
    // was already in place, which is a dead end turned into a signable step.
    let current: bigint | null = null;
    try {
      current = await token.allowance(ctx.address, i.spender);
    } catch {
      /* allowance unreadable right now — proceed to approve rather than dead-end */
    }
    if (current !== null && current >= needed)
      return { hash: null, skipped: true };

    const tx = await token.approve(
      i.spender,
      i.unlimited ? ethers.MaxUint256 : needed,
    );
    await tx.wait();
    return { hash: tx.hash };
  },
});

/* ------------------------------------------------------------------- swap -- */
register("swap", {
  render: (i) => ({
    title: `Swap ${i.amountIn} ${i.symbolIn} for ${i.symbolOut}`,
    detail: `At least ${i.amountOutMin} ${i.symbolOut} after slippage.`,
  }),
  resolve: async (ctx, i) => {
    // `i.spender` is the V3 router for the chain this intent was built on
    // (getContracts(chainId).v3Router). It equals the paired approve step's
    // spender by construction — see the Intent type.
    const router = new ethers.Contract(i.spender, V3_ROUTER_ABI, ctx.signer);
    /* Approval and swap are deliberately sequential. Some wallet/RPC pairs
       return the approval receipt before their read endpoint reflects the new
       allowance; wait briefly for the state the swap depends on instead of
       submitting a doomed transaction and making the user sign it again. */
    const needed = ethers.parseUnits(i.amountIn, i.decimalsIn);
    await waitForAllowance(
      ctx.signer,
      ctx.address,
      i.tokenIn,
      i.spender,
      needed,
    );
    const deadline = Math.floor(Date.now() / 1000) + 60 * (i.deadlineMin ?? 20);
    const amountIn = needed;
    const amountOutMinimum = ethers.parseUnits(i.amountOutMin, i.decimalsOut);
    /* `tokenIn`/`tokenOut` are already the wrapped addresses on a native swap —
       the substitution happens where the route is chosen, so the same two fields
       are what got quoted and what the auditor checked. See poolSide() in
       lib/dex/route.ts. */
    const tx = await sendSwap(
      router,
      ctx.address,
      "exactInputSingle",
      {
        tokenIn: i.tokenIn,
        tokenOut: i.tokenOut,
        fee: i.fee,
        deadline,
        amountIn,
        amountOutMinimum,
        sqrtPriceLimitX96: 0,
      },
      {
        nativeIn: i.nativeIn,
        nativeOut: i.nativeOut,
        amountIn,
        amountOutMinimum,
      },
    );
    await tx.wait();
    return { hash: tx.hash };
  },
});

/* --------------------------------------------------------- swapMultiHop -- */
register("swapMultiHop", {
  render: (i) => ({
    title: `Swap ${i.amountIn} ${i.symbolIn} for ${i.symbolOut}`,
    /* The route is the whole reason this kind exists, so it leads the detail
       line: the user is being asked to sign a transaction that touches a token
       they never named, and the confirmation is the only place that says so. */
    detail: `Through ${[i.hops[0].symbolIn, ...i.hops.map((h) => h.symbolOut)].join(" → ")}. At least ${i.amountOutMin} ${i.symbolOut} after slippage.`,
  }),
  resolve: async (ctx, i) => {
    const router = new ethers.Contract(i.spender, V3_ROUTER_ABI, ctx.signer);
    const amountIn = ethers.parseUnits(i.amountIn, i.decimalsIn);
    const tokenIn = i.hops[0]?.tokenIn;
    if (tokenIn) {
      await waitForAllowance(
        ctx.signer,
        ctx.address,
        tokenIn,
        i.spender,
        amountIn,
      );
    }
    const deadline = Math.floor(Date.now() / 1000) + 60 * (i.deadlineMin ?? 20);

    /*
     * Re-encoded here, and the carried `path` is required to match.
     *
     * The intent carries `path` so the auditor can check the bytes rather than a
     * description of them, and this resolver derives them again from `hops`
     * rather than trusting the string it was handed. Both halves matter: a path
     * that disagrees with the hops means the row the user read described a
     * different route than the calldata performs, and there is no revert for
     * that — the swap succeeds, through pools nobody agreed to.
     */
    const encoded = encodeV3Path(
      [i.hops[0].tokenIn, ...i.hops.map((h) => h.tokenOut)],
      i.hops.map((h) => h.fee),
    );
    if (encoded === "0x" || encoded !== i.path.toLowerCase()) {
      throw new Error(
        "This route's encoded path doesn't match the pools it names. Nothing was sent.",
      );
    }

    const amountOutMinimum = ethers.parseUnits(i.amountOutMin, i.decimalsOut);
    const tx = await sendSwap(
      router,
      ctx.address,
      "exactInput",
      { path: encoded, deadline, amountIn, amountOutMinimum },
      {
        nativeIn: i.nativeIn,
        nativeOut: i.nativeOut,
        amountIn,
        amountOutMinimum,
      },
    );
    await tx.wait();
    return { hash: tx.hash };
  },
});

/* ------------------------------------------------------------------ stake -- */
register("stake", {
  render: (i) => ({
    title: `Stake ${i.amount} ${i.symbol}`,
    detail: "Deposits into the KLD vault and mints liquid stKLD.",
  }),
  resolve: async (ctx, i) => {
    const vault = new ethers.Contract(i.vault, VAULT_ABI, ctx.signer);
    const amount = ethers.parseUnits(i.amount, 18);
    const tx = await vault.deposit(i.token, amount);
    await tx.wait();
    return { hash: tx.hash };
  },
});

/* The three unstake steps. Same calls the Stake page's useRequestWithdrawal,
   useWithdrawStake and useCancelWithdrawalRequest make — which is the parity
   this file is held to, and the reason each is one call with no scaling of its
   own: the vault takes the amount at withdraw time and nothing else. */
register("requestStakeWithdrawal", {
  render: () => ({
    title: "Request to unstake",
    detail:
      "Starts the vault's cooldown. Nothing pays out until it ends; ask again then to withdraw.",
  }),
  resolve: async (ctx, i) => {
    const vault = new ethers.Contract(i.vault, VAULT_ABI, ctx.signer);
    const tx = await vault.requestWithdrawal();
    await tx.wait();
    return { hash: tx.hash };
  },
});

register("withdrawStake", {
  render: (i) => ({
    title: `Withdraw ${i.amount} ${i.symbol} from the vault`,
    detail: "Burns stKLD and returns KLD. The cooldown has already elapsed.",
  }),
  resolve: async (ctx, i) => {
    const vault = new ethers.Contract(i.vault, VAULT_ABI, ctx.signer);
    const tx = await vault.withdraw(i.token, ethers.parseUnits(i.amount, 18));
    await tx.wait();
    return { hash: tx.hash };
  },
});

register("cancelStakeWithdrawal", {
  render: () => ({
    title: "Cancel the unstake request",
    detail: "Abandons the cooldown and keeps the position staked.",
  }),
  resolve: async (ctx, i) => {
    const vault = new ethers.Contract(i.vault, VAULT_ABI, ctx.signer);
    const tx = await vault.cancelWithdrawalRequest();
    await tx.wait();
    return { hash: tx.hash };
  },
});

/* --------------------------------------------------------------- transfer -- */
/*
 * The one resolver that calls nothing of ours. Native leaves as a bare value
 * transaction; an ERC20 goes straight to the token's own `transfer`.
 *
 * No allowance branch, unlike approve above, and not an omission: a transfer
 * moves the caller's own balance, so there is nothing to pre-authorise and no
 * redundant step that could ever be skipped.
 */
/**
 * Refuse to call a token that has no contract on the chain the wallet is
 * signing on. An ERC20 call to an empty address returns success and does
 * nothing, so without this a wrong-chain send or approve reports "confirmed"
 * with a real hash while no funds move.
 */
async function requireTokenCode(
  ctx: { signer: ethers.Signer; chainId: number },
  token: string,
  symbol: string,
): Promise<void> {
  const provider = ctx.signer.provider;
  if (!provider) return;
  const code = await provider.getCode(token);
  if (!code || code === "0x")
    throw new Error(
      `${symbol} has no contract at ${token} on ${CHAINS_BY_ID[ctx.chainId]?.shortName ?? `chain ${ctx.chainId}`} — this step belongs to another chain. Nothing was sent.`,
    );
}

register("transfer", {
  render: (i) => ({
    title: `Send ${i.amount} ${i.symbol}${
      i.chainId != null
        ? ` on ${CHAINS_BY_ID[i.chainId]?.shortName ?? `chain ${i.chainId}`}`
        : ""
    }`,
    /*
     * The full address, deliberately, where grantAgentPermission below
     * abbreviates its agent. Address-poisoning attacks work by seeding your
     * history with an address whose first and last four hex digits match your
     * intended recipient, so a `0x1234…abcd` row renders the attacker's
     * address and the real one identically. The only display that defeats that
     * is the whole thing, and this is the one row where getting it wrong costs
     * the balance rather than a permission scope.
     */
    detail: `To ${i.to}. Irreversible once signed.`,
  }),
  resolve: async (ctx, i) => {
    /* A send asked for on a named chain carries that chain's token address.
       Signed anywhere else it would be a different token, or none — refuse. */
    if (i.chainId != null && ctx.chainId !== i.chainId) {
      throw new Error(
        `This send is for ${CHAINS_BY_ID[i.chainId]?.shortName ?? `chain ${i.chainId}`} — switch your wallet to it and try again.`,
      );
    }
    const value = ethers.parseUnits(i.amount, i.decimals);

    /* `i.token` is deliberately unused here. There is no contract to address,
       and naming either NATIVE_SENTINEL convention would imply a protocol this
       transaction does not touch. */
    if (i.isNative) {
      const tx = await ctx.signer.sendTransaction({ to: i.to, value });
      await tx.wait();
      return { hash: tx.hash };
    }

    /* A token transfer to an address with no contract SUCCEEDS on any EVM chain
       and moves nothing — the wallet reports success over an empty call. So the
       token must exist on the chain actually signing (defence in depth beside
       the chain pin above). */
    await requireTokenCode(ctx, i.token, i.symbol);
    const token = new ethers.Contract(i.token, ERC20_ABI, ctx.signer);
    const tx = await token.transfer(i.to, value);
    await tx.wait();
    return { hash: tx.hash };
  },
});

/* ----------------------------------------------------------------- bridge -- */
/*
 * The other resolver that calls nothing of ours — a raw transaction to a portal
 * or aggregator router, whose `to`/`data`/`value` came from a trusted resolver
 * and are sent here untouched. For native currency `value` carries the amount
 * and this step stands alone; for a token `value` is zero, the amount moves by
 * the allowance the paired approve step granted, and that step has already been
 * mined by the time this runs — plans execute in sequence, each awaiting its
 * receipt.
 *
 * Fire-and-forget on the fast direction: this signs and confirms the
 * source-chain deposit and reports the ETA. The async withdrawal/claim leg for
 * the slow direction is deferred, and nothing here forecloses adding it.
 */
register("bridge", {
  render: (i) => {
    /*
     * An ETA only when the resolver returned one. A canonical deposit has no
     * honest estimate, so it states the direction rather than inventing a
     * number — the sourcing rule this whole path is built under.
     */
    const arrival =
      i.etaSeconds != null
        ? `Arrives on ${i.toChainName} in about ${Math.round(
            i.etaSeconds / 60,
          )} min. Signed on this chain; irreversible once sent.`
        : i.provider === "synthra"
          ? `Source transaction is signed; Synthra will settle it on ${i.toChainName}. Luca will check the provider status before calling it complete.`
          : `Signed on this chain and delivered to ${i.toChainName}. Irreversible once sent.`;
    /*
     * A cross-asset bridge (BNB → USDC) swaps as it moves, so — exactly like an
     * aggregator swap's row — the user must see what they will RECEIVE and the
     * guaranteed floor, not just what leaves the wallet. The expected figure is
     * the provider's quote; the floor is the minimum the route guarantees and the
     * auditor requires. A same-asset bridge carries neither and reads as before.
     */
    const out =
      i.toSymbol && i.amountOutMin
        ? `Receive about ${i.amountOut ?? i.amountOutMin} ${i.toSymbol}, at least ${i.amountOutMin} ${i.toSymbol} after slippage. `
        : "";
    return {
      title:
        i.toSymbol && i.toSymbol.toUpperCase() !== i.symbol.toUpperCase()
          ? `Bridge ${i.amount} ${i.symbol} to ${i.toSymbol} on ${i.toChainName}`
          : `Bridge ${i.amount} ${i.symbol} to ${i.toChainName}`,
      /* A third-party delivery prints the FULL address first: a bridge to the
         wrong address is unrecoverable, and the reader checks it here. */
      detail:
        (i.recipient
          ? `Delivered to ${i.recipient} on ${i.toChainName} — not your wallet. Check every character. `
          : "") +
        out +
        arrival,
      chain: `→ ${i.toChainName}`,
    };
  },
  resolve: async (ctx, i) => {
    /* The gas floor is set only for a canonical deposit, whose portal burns gas
       in a gasleft() loop that makes estimateGas underrun. */
    const tx = await ctx.signer.sendTransaction({
      to: i.to,
      data: i.data,
      value: BigInt(i.value),
      ...(i.gasLimit ? { gasLimit: BigInt(i.gasLimit) } : {}),
    });
    await tx.wait();
    return { hash: tx.hash };
  },
});

/**
 * The executable call for an aggregator swap, fetched NOW.
 *
 * The calldata captured at quote time is perishable (see the resolver below), so
 * both the one-step resolver and the bundled path build it at signing through
 * this one function — one place for the rebuild and for the refusal to sign a
 * rebuild that points anywhere the paired approve did not authorise. Non-Kyber
 * venues return the intent's own call unchanged.
 */
export async function freshAggregatorCall(
  i: Extract<Intent, { kind: "aggregatorSwap" }>,
  address: string,
): Promise<{ to: string; data: string; value: string }> {
  if (i.venue === "synthra-launchpad") {
    const fresh = await getSynthraLaunchpadTradeExecution({
      chainId: i.chainId,
      tokenIn: i.tokenIn,
      tokenOut: i.tokenOut,
      amountUnits: ethers.parseUnits(i.amountIn, i.decimalsIn).toString(),
      address,
      slippageBps: i.slippageBps,
    });
    if (
      !fresh ||
      fresh.to.toLowerCase() !== i.to.toLowerCase() ||
      fresh.spender.toLowerCase() !== i.spender.toLowerCase() ||
      BigInt(fresh.value) !== BigInt(i.value) ||
      BigInt(fresh.minimumOut) <
        ethers.parseUnits(i.amountOutMin, i.decimalsOut)
    ) {
      throw new Error(
        "The Synthra launchpad quote changed or expired. Request a fresh quote.",
      );
    }
    return { to: fresh.to, data: fresh.data, value: fresh.value };
  }
  if (i.venue === "synthra") {
    const fresh = await getSynthraExecution({
      chainId: i.chainId,
      tokenIn: i.tokenIn,
      tokenOut: i.tokenOut,
      decimalsIn: i.decimalsIn,
      decimalsOut: i.decimalsOut,
      amountUnits: ethers.parseUnits(i.amountIn, i.decimalsIn).toString(),
      address,
      slippageBps: i.slippageBps,
    });
    if (
      !fresh ||
      fresh.to.toLowerCase() !== i.to.toLowerCase() ||
      fresh.spender.toLowerCase() !== i.spender.toLowerCase() ||
      BigInt(fresh.value) !== BigInt(i.value) ||
      BigInt(fresh.minimumOut) <
        ethers.parseUnits(i.amountOutMin, i.decimalsOut)
    ) {
      throw new Error(
        "The Synthra route changed or expired. Request and review a fresh quote.",
      );
    }
    return { to: fresh.to, data: fresh.data, value: fresh.value };
  }
  if (
    i.venue !== "kyberswap" &&
    i.venue !== "fly" &&
    i.venue !== "peach" &&
    i.venue !== "synthra-launchpad" &&
    i.venue !== "elysium" &&
    i.venue !== "lifi" &&
    i.venue !== "0x"
  )
    return { to: i.to, data: i.data, value: i.value };
  const resolver =
    i.venue === "kyberswap"
      ? getKyberSwapExecution
      : i.venue === "fly"
        ? getFlyTradeExecution
        : i.venue === "lifi"
          ? getLifiSwapExecution
          : i.venue === "0x"
          ? getZeroxSwapExecution
          : i.venue === "elysium"
            ? getElysiumTradeExecution
            : getPeachTradeExecution;
  const fresh = await resolver({
    chainId: i.chainId,
    tokenIn: i.tokenIn,
    tokenOut: i.tokenOut,
    amountUnits: ethers.parseUnits(i.amountIn, i.decimalsIn).toString(),
    address,
    slippageBps: i.slippageBps,
  });
  if (!fresh) {
    throw new Error(
      "The swap route expired before it could be signed. Close this and request a fresh quote.",
    );
  }
  if (
    fresh.to.toLowerCase() !== i.to.toLowerCase() ||
    fresh.spender.toLowerCase() !== i.spender.toLowerCase()
  ) {
    throw new Error(
      "The swap router changed unexpectedly between quote and signing; the swap was not sent.",
    );
  }
  if (BigInt(fresh.value) !== BigInt(i.value)) {
    throw new Error(
      "The swap's native value changed; request and review a new quote.",
    );
  }
  return { to: fresh.to, data: fresh.data, value: fresh.value };
}

register("aggregatorSwap", {
  render: (i) => ({
    title: `Swap ${i.amountIn} ${i.symbolIn} for ${i.symbolOut}`,
    detail: `At least ${i.amountOutMin} ${i.symbolOut} after slippage.`,
  }),
  resolve: async (ctx, i) => {
    /* Aggregator intents encode native input through the transaction value;
       unlike the canonical swap shape they do not carry a nativeIn flag. */
    if (!isNativeSentinel(i.tokenIn, "dex")) {
      await waitForAllowance(
        ctx.signer,
        ctx.address,
        i.tokenIn,
        i.spender,
        ethers.parseUnits(i.amountIn, i.decimalsIn),
      );
    }
    const address = await ctx.signer.getAddress();

    /* Build-at-sign-time for an aggregator route.
     *
     * The router calldata built when the quote was shown is perishable: it bakes
     * in the exact pool amounts at quote time and a fixed recipient. By the time
     * the user signs — and the paired approve above has just mined a block, which
     * on its own moves the chain forward — those amounts no longer match and
     * KyberSwap's router reverts ("Invalid msg.value"); a recipient captured
     * while the wallet was still connecting reverts "sender != recipient". So we
     * discard the stale bytes and rebuild NOW, with the connected signer as both
     * sender and recipient, the instant before we send. This is the same split
     * 1inch/0x/Jupiter integrate on: the quote is indicative, the executable
     * transaction is fetched at execution — never reused from quote time. */
    /* The router and the spender the approve authorised are the audited trust
       boundary, and a fixed constant per chain — freshAggregatorCall refuses a
       rebuild that points anywhere else. */
    const { to, data, value } = await freshAggregatorCall(i, address);

    const tx = await ctx.signer.sendTransaction({
      to,
      data,
      value: BigInt(value),
      ...(i.gasLimit ? { gasLimit: BigInt(i.gasLimit) } : {}),
    });
    await tx.wait();
    return { hash: tx.hash };
  },
});

/** Permit2's allowance width — its `amount` is a uint160. */
export const MAX_UINT160 = (1n << 160n) - 1n;

/* Permit2 authorisation for an Argus swap: Permit2.approve(token, router,
   amount, expiration). Its own signed step — the paired `approve` only granted
   the ERC20 allowance to Permit2; this grants the router the Permit2 allowance
   the v4 swap spends. Moves nothing. */
register("permit2Approve", {
  render: (i) => ({
    title: i.unlimited
      ? `Authorise the Argus router for ${i.symbol}`
      : `Authorise the router to spend ${i.amount} ${i.symbol}`,
    detail: i.unlimited
      ? `On Permit2, for 30 days, so trades in that window skip this step. Nothing leaves your wallet here.`
      : `On Permit2, so the Argus swap can pull it. Nothing leaves your wallet here.`,
  }),
  resolve: async (ctx, i) => {
    const permit2 = new ethers.Contract(
      PERMIT2,
      [
        "function approve(address token, address spender, uint160 amount, uint48 expiration)",
        "function allowance(address owner, address token, address spender) view returns (uint160 amount, uint48 expiration, uint48 nonce)",
      ],
      ctx.signer,
    );
    const amount = ethers.parseUnits(i.amount, i.decimals);
    /* No-op when the router already holds enough Permit2 allowance that won't
       lapse mid-review — the same rule as `approve`, and what makes a repeat
       trade one transaction. Two minutes of headroom on the expiry so a grant
       about to lapse is renewed rather than trusted. */
    const [have, expires] = (await permit2.allowance(
      ctx.address,
      i.token,
      i.spender,
    )) as [bigint, bigint, bigint];
    const now = BigInt(Math.floor(Date.now() / 1000));
    if (have >= amount && expires > now + 120n) {
      return { hash: null, skipped: true };
    }
    const tx = await permit2.approve(
      i.token,
      i.spender,
      i.unlimited ? MAX_UINT160 : amount,
      i.expiration,
    );
    await tx.wait();
    return { hash: tx.hash };
  },
});

/* An Argus-launchpad swap: send the pre-built UniversalRouter v4 calldata. Unlike
   aggregatorSwap this is NOT rebuilt at sign time — the v4 bytes bake no recipient
   (TAKE_ALL pays msg.sender) and carry a generous deadline, so they do not go
   stale within the review window. The paired approve + permit2Approve steps have
   already set the allowances by the time this runs. */
register("argusSwap", {
  render: (i) => ({
    title: `Swap ${i.amountIn} ${i.symbolIn} for ${i.symbolOut}`,
    detail: `At least ${i.amountOutMin} ${i.symbolOut} after slippage · Argus (Uniswap v4).`,
  }),
  resolve: async (ctx, i) => {
    await waitForPermit2Allowance(
      ctx.signer,
      ctx.address,
      i.tokenIn,
      i.to,
      ethers.parseUnits(i.amountIn, i.decimalsIn),
    );
    const tx = await ctx.signer.sendTransaction({
      to: i.to,
      data: i.data,
      value: BigInt(i.value),
    });
    await tx.wait();
    return { hash: tx.hash };
  },
});

register("cctpReceive", {
  render: (i) => ({
    title: `Complete ${i.amount} ${i.symbol} from ${i.fromChainName}`,
    detail: `Mints the USDC Circle attested from your ${i.fromChainName} burn. Signed on this chain; no approval, nothing else leaves your wallet.`,
    chain: `from ${i.fromChainName}`,
  }),
  resolve: async (ctx, i) => {
    /* A plain call to MessageTransmitterV2 — no value, no approve. The bytes are
       Circle's attested message + signature from the resolver. */
    const tx = await ctx.signer.sendTransaction({ to: i.to, data: i.data });
    await tx.wait();
    return { hash: tx.hash };
  },
});

/* WETH9 surface — the wrapped-native contract on every chain (WUSDC on Arc). */
const WRAPPED_NATIVE_ABI = [
  "function deposit() payable",
  "function withdraw(uint256 wad)",
];

register("wrapNative", {
  render: (i) => ({
    title: `Wrap ${i.amount} ${i.symbol} into ${i.wrappedSymbol}`,
    detail: "1:1, no fee.",
  }),
  resolve: async (ctx, i) => {
    const data = new ethers.Interface(WRAPPED_NATIVE_ABI).encodeFunctionData(
      "deposit",
      [],
    );
    const tx = await ctx.signer.sendTransaction({
      to: i.to,
      data,
      value: ethers.parseUnits(i.amount, i.decimals),
    });
    await tx.wait();
    return { hash: tx.hash };
  },
});

register("unwrapNative", {
  render: (i) => ({
    title: `Unwrap ${i.amount} ${i.symbol} into ${i.nativeSymbol}`,
    detail: "1:1, no fee.",
  }),
  resolve: async (ctx, i) => {
    const data = new ethers.Interface(WRAPPED_NATIVE_ABI).encodeFunctionData(
      "withdraw",
      [ethers.parseUnits(i.amount, i.decimals)],
    );
    const tx = await ctx.signer.sendTransaction({ to: i.to, data });
    await tx.wait();
    return { hash: tx.hash };
  },
});

/* ------------------------------------------------------------- lending -- */

const pct = (n: number) => `${n}%`;
const onDate = (unix: number) =>
  new Date(unix * 1000).toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
  });

register("depositCollateral", {
  render: (i) => ({
    title: `Deposit ${i.amount} ${i.symbol} as collateral`,
    detail:
      "Backs what you borrow. Withdrawable while your health factor allows.",
  }),
  resolve: async (ctx, i) => {
    const protocol = new ethers.Contract(i.diamond, PROTOCOL_ABI, ctx.signer);
    const amount = ethers.parseUnits(i.amount, i.decimals);
    // Native collateral rides along as value; an ERC20 was already approved by
    // the approve step this plan pairs it with.
    const tx = await protocol.depositCollateral(
      i.token,
      amount,
      i.isNative ? { value: amount } : {},
    );
    await tx.wait();
    return { hash: tx.hash };
  },
});

register("withdrawCollateral", {
  render: (i) => ({
    title: `Withdraw ${i.amount} ${i.symbol} collateral`,
    detail: "Reverts if it would push your health factor below the minimum.",
  }),
  resolve: async (ctx, i) => {
    const protocol = new ethers.Contract(i.diamond, PROTOCOL_ABI, ctx.signer);
    const tx = await protocol.withdrawCollateral(
      i.token,
      ethers.parseUnits(i.amount, i.decimals),
    );
    await tx.wait();
    return { hash: tx.hash };
  },
});

register("repayLoan", {
  render: (i) => ({
    title: `Repay ${i.amount} ${i.symbol}`,
    detail: i.partial
      ? `Pays down loan #${i.requestId}; the rest stays owed until you repay it.`
      : `Closes loan #${i.requestId} in full, principal plus interest.`,
  }),
  resolve: async (ctx, i) => {
    const protocol = new ethers.Contract(i.diamond, PROTOCOL_ABI, ctx.signer);
    // Already in base units: the repayment figure comes from the contract, so
    // re-deriving it from a display string could round the loan short and
    // leave it open.
    const amount = BigInt(i.amountRaw);
    const tx = await protocol.repayLoan(
      i.requestId,
      amount,
      i.isNative ? { value: amount } : {},
    );
    await tx.wait();
    return { hash: tx.hash };
  },
});

register("createLendingRequest", {
  render: (i) => ({
    title: `Request to borrow ${i.amount} ${i.symbol}`,
    detail: `At ${pct(i.interestPct)} until ${onDate(i.returnDate)}. Fills when a lender takes it.`,
  }),
  resolve: async (ctx, i) => {
    const protocol = new ethers.Contract(i.diamond, PROTOCOL_ABI, ctx.signer);
    const tx = await protocol.createLendingRequest(
      ethers.parseUnits(i.amount, i.decimals),
      formatInterestRate(i.interestPct),
      i.returnDate,
      i.token,
    );
    await tx.wait();
    return { hash: tx.hash };
  },
});

register("createLoanListing", {
  render: (i) => ({
    title: `Offer ${i.amount} ${i.symbol} to lend`,
    detail: `At ${pct(i.interestPct)} until ${onDate(i.returnDate)}. Borrowers may draw ${i.minAmount} to ${i.maxAmount}.`,
  }),
  resolve: async (ctx, i) => {
    const protocol = new ethers.Contract(i.diamond, PROTOCOL_ABI, ctx.signer);
    const amount = ethers.parseUnits(i.amount, i.decimals);
    const tx = await protocol.createLoanListing(
      amount,
      ethers.parseUnits(i.minAmount, i.decimals),
      ethers.parseUnits(i.maxAmount, i.decimals),
      i.returnDate,
      formatInterestRate(i.interestPct),
      i.token,
      i.isNative ? { value: amount } : {},
    );
    await tx.wait();
    return { hash: tx.hash };
  },
});

register("borrowFromListing", {
  render: (i) => ({
    title: `Borrow ${i.amount} ${i.symbol} from listing #${i.listingId}`,
    detail: "Draws against an existing offer at its posted rate and term.",
  }),
  resolve: async (ctx, i) => {
    const protocol = new ethers.Contract(i.diamond, PROTOCOL_ABI, ctx.signer);
    const tx = await protocol.requestLoanFromListing(
      i.listingId,
      ethers.parseUnits(i.amount, i.decimals),
    );
    await tx.wait();
    return { hash: tx.hash };
  },
});

register("fillRequest", {
  render: (i) => ({
    title: `Lend ${i.amount} ${i.symbol} to request #${i.requestId}`,
    detail:
      "Sends the principal now and takes on the loan at its posted terms.",
  }),
  resolve: async (ctx, i) => {
    const protocol = new ethers.Contract(i.diamond, PROTOCOL_ABI, ctx.signer);
    const tx = await protocol.serviceRequest(
      i.requestId,
      i.token,
      i.isNative ? { value: ethers.parseUnits(i.amount, i.decimals) } : {},
    );
    await tx.wait();
    return { hash: tx.hash };
  },
});

register("closeListing", {
  render: (i) => ({
    title: `Cancel listing #${i.listingId}`,
    detail: "Withdraws the offer and returns any unlent balance.",
  }),
  resolve: async (ctx, i) => {
    const protocol = new ethers.Contract(i.diamond, PROTOCOL_ABI, ctx.signer);
    const tx = await protocol.closeListingAd(i.listingId);
    await tx.wait();
    return { hash: tx.hash };
  },
});

register("closeRequest", {
  render: (i) => ({
    title: `Cancel request #${i.requestId}`,
    detail: "Removes your borrow request before a lender fills it.",
  }),
  resolve: async (ctx, i) => {
    const protocol = new ethers.Contract(i.diamond, PROTOCOL_ABI, ctx.signer);
    const tx = await protocol.closeRequest(i.requestId);
    await tx.wait();
    return { hash: tx.hash };
  },
});

/* ---------------------------------------------------------- stablecoin -- */

register("mintStable", {
  render: (i) => ({
    title: `Mint ${i.collateralAmount} kfUSD`,
    detail: `Backed 1:1 by ${i.collateralAmount} ${i.collateralSymbol} collateral.`,
  }),
  resolve: async (ctx, i) => {
    const kfUSDContract = new ethers.Contract(i.kfUSD, KFUSD_ABI, ctx.signer);
    const collateralAmount = ethers.parseUnits(
      i.collateralAmount,
      i.collateralDecimals,
    );
    /* mintWithCollateral, not mint — the same fix the /stable form carries (see
       useStablecoin.ts). The four-argument mint is onlyRole(MINTER_ROLE): a
       caller who set both the kfUSD amount and the collateral could mint kfUSD
       the collateral does not back, so it reverts for every ordinary wallet —
       which is exactly what made "mint 500 USDC" through Luca fail on-chain while
       the form worked. This permissionless entry point names only the collateral
       and derives the kfUSD at par on-chain (see kfUSD.sol), so the amount the
       plan quoted and the amount minted are the same 1:1 the contract honours on
       redeem — and the scaling this used to do by hand is gone with it. */
    const tx = await kfUSDContract.mintWithCollateral(
      i.collateralToken,
      collateralAmount,
    );
    await tx.wait();
    return { hash: tx.hash };
  },
});

register("redeemStable", {
  render: (i) => ({
    title: `Redeem ${i.amount} kfUSD for ${i.outputSymbol}`,
    detail: "Burns kfUSD and returns the underlying collateral.",
  }),
  resolve: async (ctx, i) => {
    const kfUSDContract = new ethers.Contract(i.kfUSD, KFUSD_ABI, ctx.signer);
    const tx = await kfUSDContract.redeem(
      ethers.parseUnits(i.amount, 18),
      i.outputToken,
    );
    await tx.wait();
    return { hash: tx.hash };
  },
});

register("lockStable", {
  render: (i) => ({
    title: `Lock ${i.amount} kfUSD in the yield vault`,
    detail:
      "Mints kafUSD 1:1. Exiting later needs a cooldown before it pays out.",
  }),
  resolve: async (ctx, i) => {
    const kafUSDContract = new ethers.Contract(
      i.kafUSD,
      KAFUSD_ABI,
      ctx.signer,
    );
    const tx = await kafUSDContract.lockAssets(
      i.kfUSD,
      ethers.parseUnits(i.amount, 18),
    );
    await tx.wait();
    return { hash: tx.hash };
  },
});

register("requestStableWithdrawal", {
  render: (i) => ({
    title: `Request withdrawal of ${i.amount} kafUSD`,
    detail: "Starts the cooldown. Nothing pays out until it completes.",
  }),
  resolve: async (ctx, i) => {
    const kafUSDContract = new ethers.Contract(
      i.kafUSD,
      KAFUSD_ABI,
      ctx.signer,
    );
    // Asset named at request time; kfUSD is the only asset this flow locks.
    const tx = await kafUSDContract.requestWithdrawal(
      i.kfUSD,
      ethers.parseUnits(i.amount, 18),
    );
    await tx.wait();
    return { hash: tx.hash };
  },
});

register("completeStableWithdrawal", {
  render: (i) => ({
    title: `Complete withdrawal to ${i.outputSymbol}`,
    detail: "Reverts if the cooldown hasn't elapsed yet.",
  }),
  resolve: async (ctx, i) => {
    const kafUSDContract = new ethers.Contract(
      i.kafUSD,
      KAFUSD_ABI,
      ctx.signer,
    );
    // Payout asset was fixed when the request was made; takes no argument now.
    const tx = await kafUSDContract.completeWithdrawal();
    await tx.wait();
    return { hash: tx.hash };
  },
});

register("claimStableYield", {
  render: (i) => ({
    title: `Claim ${i.assetSymbol} yield`,
    detail: "Pays out accrued yield without touching your principal.",
  }),
  resolve: async (ctx, i) => {
    const treasury = new ethers.Contract(
      i.yieldTreasury,
      YIELD_TREASURY_ABI,
      ctx.signer,
    );
    const tx = await treasury.claimYield(i.asset);
    await tx.wait();
    return { hash: tx.hash };
  },
});

register("compoundStableYield", {
  render: () => ({
    title: "Claim and compound kfUSD yield",
    detail:
      "Claims what's accrued and leaves it ready to lock back into the vault.",
  }),
  resolve: async (ctx, i) => {
    const treasury = new ethers.Contract(
      i.yieldTreasury,
      YIELD_TREASURY_ABI,
      ctx.signer,
    );
    const tx = await treasury.claimAndCompound(i.kfUSD);
    await tx.wait();
    return { hash: tx.hash };
  },
});

/* --------------------------------------------------------------- pool -- */

/**
 * Opening a concentrated position.
 *
 * Two things happen here that no other resolver in this file does, and both are
 * deliberate.
 *
 * It crosses frames. Everything on the intent is in the caller's token order —
 * the order the amounts were typed and the order the price bounds are labelled
 * with — and the pool only understands `token0 < token1`. `sortMintParams` is the
 * single crossing, and it moves the ticks and the amounts together; doing half of
 * it mints the mirror image of the range asked for, which succeeds and then earns
 * nothing.
 *
 * And it may send two transactions. A pool that doesn't exist has to be
 * initialised before it can be minted into, and the factory is re-read here
 * rather than trusted from `createsPool`: a pool created by somebody else between
 * planning and signing would make the plan's flag stale in the direction that
 * matters, and `createAndInitializePoolIfNecessary` would then be a no-op paid
 * for in gas. The returned hash is the mint's — that is the transaction that
 * opens the position.
 *
 * No `value`, ever. `NonfungiblePositionManager` reverts when native currency
 * arrives beside a WETH leg, so the wrapped token is the only thing that reaches
 * this point; build.ts refuses native by name before a plan is built.
 */
register("mintPoolPosition", {
  render: (i) => {
    /* `sig` is module-level — the increase render prints the same kind of floor
       and the two must trim it identically. */
    const range = i.createsPool
      ? `Opens the pool at ${sig(Number(i.amount1) / Number(i.amount0))} ${i.symbol1}/${i.symbol0}`
      : `Range ${sig(i.lowerPrice)} – ${sig(i.upperPrice)} ${i.symbol1} per ${i.symbol0}`;
    return {
      title: `Add ${i.amount0} ${i.symbol0} + ${i.amount1} ${i.symbol1} to the ${i.fee / 10_000}% pool`,
      detail: `${range}. At least ${sig(i.amount0Min)} ${i.symbol0} and ${sig(i.amount1Min)} ${i.symbol1} must be taken, or it reverts.`,
    };
  },
  resolve: async (ctx, i) => {
    const posManager = new ethers.Contract(
      i.positionManager,
      POSITION_MANAGER_ABI,
      ctx.signer,
    );

    const p = sortMintParams({
      token0: i.token0,
      token1: i.token1,
      fee: i.fee,
      tickLower: i.tickLower,
      tickUpper: i.tickUpper,
      amount0: i.amount0,
      amount1: i.amount1,
      amount0Min: i.amount0Min,
      amount1Min: i.amount1Min,
      decimals0: i.decimals0,
      decimals1: i.decimals1,
    });

    const desired0 = ethers.parseUnits(p.amount0, p.decimals0);
    const desired1 = ethers.parseUnits(p.amount1, p.decimals1);

    const v3Factory = getContracts(ctx.chainId).v3Factory;
    if (v3Factory) {
      const factory = new ethers.Contract(
        v3Factory,
        V3_FACTORY_ABI,
        ctx.signer,
      );
      const existing: string = await factory.getPool(p.token0, p.token1, p.fee);
      if (!existing || existing === ethers.ZeroAddress) {
        const initTx = await posManager.createAndInitializePoolIfNecessary(
          p.token0,
          p.token1,
          p.fee,
          initialSqrtPriceX96(desired0, desired1),
        );
        await initTx.wait();
      }
    }

    const deadline = Math.floor(Date.now() / 1000) + 60 * (i.deadlineMin ?? 20);
    /* Positional array rather than an object, matching useV3PositionManager:
       ethers v6 resolves a single-tuple parameter more reliably from one. */
    const tx = await posManager.mint([
      p.token0,
      p.token1,
      p.fee,
      p.tickLower,
      p.tickUpper,
      desired0,
      desired1,
      ethers.parseUnits(p.amount0Min, p.decimals0),
      ethers.parseUnits(p.amount1Min, p.decimals1),
      ctx.address,
      BigInt(deadline),
    ]);
    await tx.wait();
    return { hash: tx.hash };
  },
});

register("collectPoolFees", {
  render: (i) => ({
    title: `Collect fees on ${i.pairLabel} #${i.tokenId}`,
    detail: "Pays out accrued fees. The position itself is untouched.",
  }),
  resolve: async (ctx, i) => {
    const posManager = new ethers.Contract(
      i.positionManager,
      POSITION_MANAGER_ABI,
      ctx.signer,
    );
    const tx = await posManager.collect({
      tokenId: BigInt(i.tokenId),
      recipient: ctx.address,
      amount0Max: BigInt(UINT128_MAX),
      amount1Max: BigInt(UINT128_MAX),
    });
    await tx.wait();
    return { hash: tx.hash };
  },
});

/**
 * Adding to a position that already exists.
 *
 * The shortest pool resolver in the file, and every one of the things it does not
 * do is the reason why. It sorts nothing — `build.ts` put the amounts in the
 * pool's own `token0 < token1` order, which it read off the position rather than
 * inferred, so there is no frame to cross. It reads no factory — a position
 * cannot exist without its pool. It names no ticks and no tier — the contract
 * takes both from storage, which is also why `fee`, `lowerPrice` and `upperPrice`
 * on the intent are display-only and cannot disagree with what actually happens.
 *
 * The floors are the whole substance of it. `increaseLiquidity` checks
 * `amount0 >= amount0Min && amount1 >= amount1Min` exactly as `mint` does, so a
 * pair of zeroes here would accept the deposit at whatever ratio a sandwiched
 * price implied. They come from `mintMinimums` over the position's real range.
 *
 * No `value`, ever — the position manager reverts when native currency arrives
 * beside a WETH leg, and build.ts refuses native by name before a plan exists.
 */
register("increasePoolLiquidity", {
  render: (i) => ({
    title: `Add ${i.amount0} ${i.symbol0} + ${i.amount1} ${i.symbol1} to ${i.pairLabel} #${i.tokenId}`,
    detail: `Same ${i.fee / 10_000}% pool and the same ${sig(i.lowerPrice)} – ${sig(i.upperPrice)} ${i.symbol1}/${i.symbol0} range the position already has. At least ${sig(i.amount0Min)} ${i.symbol0} and ${sig(i.amount1Min)} ${i.symbol1} must be taken, or it reverts.`,
  }),
  resolve: async (ctx, i) => {
    const posManager = new ethers.Contract(
      i.positionManager,
      POSITION_MANAGER_ABI,
      ctx.signer,
    );
    const deadline = Math.floor(Date.now() / 1000) + 60 * (i.deadlineMin ?? 20);
    /* Positional, like the mint's, for the same ethers v6 reason. */
    const tx = await posManager.increaseLiquidity([
      BigInt(i.tokenId),
      ethers.parseUnits(i.amount0, i.decimals0),
      ethers.parseUnits(i.amount1, i.decimals1),
      ethers.parseUnits(i.amount0Min, i.decimals0),
      ethers.parseUnits(i.amount1Min, i.decimals1),
      BigInt(deadline),
    ]);
    await tx.wait();
    return { hash: tx.hash };
  },
});

register("decreasePoolLiquidity", {
  render: (i) => ({
    title:
      i.percent !== undefined && i.percent < 100
        ? `Remove ${i.percent}% of ${i.pairLabel} #${i.tokenId}`
        : `Remove liquidity from ${i.pairLabel} #${i.tokenId}`,
    /* The fraction is stated rather than implied. "Withdraws the full position"
       was true when there was no other option and is a false claim now that a
       percentage can be asked for — and this is the row a user reads before
       signing away a position. */
    detail:
      i.percent !== undefined && i.percent < 100
        ? `Withdraws ${i.percent}% of the position and leaves the rest earning. Fees owed are collected in the next step.`
        : "Withdraws the full position. Fees owed are collected in the next step.",
  }),
  resolve: async (ctx, i) => {
    const posManager = new ethers.Contract(
      i.positionManager,
      POSITION_MANAGER_ABI,
      ctx.signer,
    );
    const deadline = Math.floor(Date.now() / 1000) + 60 * 60;
    const tx = await posManager.decreaseLiquidity({
      tokenId: BigInt(i.tokenId),
      liquidity: BigInt(i.liquidity),
      // The floors the builder computed from the position's amounts at the pool's
      // current price (removeMinimums), so a remove reverts on a large adverse
      // move rather than accepting any split. Absent (an unread pool) is BigInt(0)
      // — the old unprotected behaviour, and no worse than the live button.
      amount0Min: BigInt(i.amount0Min ?? "0"),
      amount1Min: BigInt(i.amount1Min ?? "0"),
      deadline,
    });
    await tx.wait();
    return { hash: tx.hash };
  },
});

/* ----------------------------------------------- grantAgentPermission -- */
register("grantAgentPermission", {
  render: (i) => ({
    title: `Delegate to ${i.agent.slice(0, 6)}…${i.agent.slice(-4)}`,
    /*
     * The health floor divides by 10000, not 100. This read `/ 100` and so
     * printed a 15000 bps floor as "150.00" — a hundred times the number, on the
     * one row that tells the user how much loss their delegate is allowed to
     * take them toward. Three sources agree on the scale and none of them is
     * this line: AgentPermissionFacet.sol:50 documents the parameter as "Health
     * floor in BPS (10000 = 1.0)", AgentSettings.tsx:112 converts the user's
     * setting with `settings.minHealthFactor * 10_000`, and auditor.ts:1161
     * already reports the same field as `(hfBps / 10_000).toFixed(2)`. Bps to a
     * ratio is 10000; bps to a percent is 100, and a health factor is not a
     * percentage.
     */
    /*
     * The full agent address in the detail, for the same reason `send` prints
     * its recipient in full (see the transfer render): a grant hands an address
     * standing authority over the user's position, and an abbreviated
     * `0x1234…abcd` is the exact shape an address-poisoning attack forges. On a
     * `send` the loss is the amount; here it is a mandate that keeps acting, so
     * the whole address is the one display that lets the user verify who they are
     * delegating to. The title stays abbreviated as a heading.
     */
    detail: `Agent ${i.agent}. Up to $${i.maxNotionalPerAction} per action, $${i.maxNotionalPerEpoch} per period, health floor ${(i.minHealthFactorBps / 10_000).toFixed(2)}. Revocable any time.`,
  }),
  resolve: async (ctx, i) => {
    const facet = new ethers.Contract(
      i.diamond,
      agentPermissionAbi,
      ctx.signer,
    );
    // USD notional is 1e18-scaled on-chain, matching the facet's units.
    const tx = await facet.grantAgentPermission(
      i.agent,
      ethers.parseUnits(i.maxNotionalPerAction, 18),
      ethers.parseUnits(i.maxNotionalPerEpoch, 18),
      BigInt(i.epochDurationSec),
      BigInt(i.expiryUnix),
      i.maxInterestBps,
      i.minHealthFactorBps,
      i.allowedActions,
      i.tokens,
    );
    await tx.wait();
    return { hash: tx.hash };
  },
});

/* --------------------------------------------------------------- faucet -- */
/*
 * No approve step above this one, unlike every other transfer in this file.
 * The faucet sends its own balance to the caller, so there is no allowance for
 * the user to grant — and adding a no-op approval step would make the review
 * list claim a signature the transaction never needs.
 */
register("claimTestTokens", {
  render: (i) => ({
    title: `Claim ${i.amount} ${i.symbol}`,
    detail:
      "Paid out by the testnet faucet. The amount is fixed per asset, and a cooldown applies before the next claim.",
  }),
  resolve: async (ctx, i) => {
    const faucet = new ethers.Contract(i.faucet, FAUCET_ABI, ctx.signer);
    const tx = await faucet.claim(i.token);
    await tx.wait();
    return { hash: tx.hash };
  },
});

/*
 * One transaction for the whole list, and no approve step for the same reason as
 * above.
 *
 * The number of assets is bounded by what the chain's faucet lists — six at the
 * most, on Arc — so the loop inside `claimMany` cannot grow past a block. That is
 * why the contract has no `claimAll()` for the caller to use instead: it would
 * iterate the faucet's append-only asset array, which does grow without bound.
 */
register("claimAllTestTokens", {
  render: (i) => ({
    title: `Claim ${i.tokens.length} assets`,
    detail:
      i.payouts.join(", ") +
      ". Paid out by the testnet faucet in one transaction. Anything that stops being claimable before the transaction lands is skipped rather than failing the rest.",
  }),
  resolve: async (ctx, i) => {
    const faucet = new ethers.Contract(i.faucet, FAUCET_ABI, ctx.signer);
    const tx = await faucet.claimMany(i.tokens);
    await tx.wait();
    return { hash: tx.hash };
  },
});

/*
 * KaleidoOrders. `cancel` takes the whole struct rather than a hash because the
 * contract has to check the caller is the maker, and the hash alone does not say
 * who that is. `epochOf` is read before signing, not cached: a `cancelAll` from
 * another tab bumps it, and an order signed under the old epoch is dead on
 * arrival with nothing in the UI to say so.
 */
const ORDERS_ABI = [
  "function epochOf(address maker) external view returns (uint64)",
  "function cancel((address maker, address tokenIn, address tokenOut, uint256 amountIn, uint256 minOut, uint64 startAt, uint64 expiry, uint32 interval, uint32 maxFills, uint64 epoch, uint256 salt) o) external",
  "function cancelAll() external",
];

register("placeOrder", {
  render: (i) => {
    const each = i.maxFills > 1 ? " per fill" : "";
    const schedule =
      i.maxFills > 1
        ? ` ${i.maxFills} times, every ${describeInterval(i.interval)},`
        : "";
    return {
      title:
        i.maxFills > 1
          ? `Set up a recurring ${i.symbolIn} → ${i.symbolOut} buy`
          : `Place a ${i.symbolIn} → ${i.symbolOut} limit order`,
      detail:
        `Sell ${i.amountIn} ${i.symbolIn}${each} for at least ${i.minOut} ${i.symbolOut}${each},` +
        `${schedule} any time in the next ${describeDuration(i.expiresIn)}. ` +
        "You sign this rather than send it — nothing moves until the price is there, " +
        "and the price you signed is the worst you can get. Cancelling is a transaction.",
    };
  },
  resolve: async (ctx, i) => {
    /* Read rather than assumed, and read here rather than at plan time: the
       epoch is inside the digest, so a `cancelAll` between building the plan and
       signing it would produce a signature the contract discards. */
    const contract = new ethers.Contract(i.orders, ORDERS_ABI, ctx.signer);
    const epoch: bigint = await contract.epochOf(ctx.address);

    const minOut = ethers.parseUnits(i.minOut, i.decimalsOut);
    const order = buildOrder({
      maker: ctx.address,
      tokenIn: i.tokenIn,
      tokenOut: i.tokenOut,
      amountIn: ethers.parseUnits(i.amountIn, i.decimalsIn),
      minOut,
      epoch: Number(epoch),
      expiresIn: i.expiresIn,
      interval: i.maxFills > 1 ? i.interval : null,
      maxFills: i.maxFills,
      now: Math.floor(Date.now() / 1000),
    });
    if ("error" in order) throw new Error(order.error);

    const signed = await signOrder(ctx.signer, order, ctx.chainId, i.orders);

    /* Not swallowed. Every other resolver's failure leaves the chain untouched
       and is self-evident; this one leaves a valid signature that nobody can see,
       while the user believes an order is live. */
    await submitOrder(signed);

    /* No hash, and no `skipped`: the step is done, it simply had no transaction.
       PlanReview renders that as complete and logs no history row, which is
       right — there is nothing to look up on a block explorer yet. */
    return { hash: null };
  },
});

register("cancelOrder", {
  render: (i) => ({
    title: `Cancel ${i.pairLabel} order`,
    detail:
      "On chain, because a signature is not stored state — forgetting the order here would leave it fillable by anyone who kept a copy.",
  }),
  resolve: async (ctx, i) => {
    const contract = new ethers.Contract(i.orders, ORDERS_ABI, ctx.signer);
    const tx = await contract.cancel(i.order);
    await tx.wait();
    return { hash: tx.hash };
  },
});

register("cancelAllOrders", {
  render: () => ({
    title: "Cancel every order",
    detail:
      "Invalidates every order you have signed on this network at once, including any signed on another device or that this app can't see. One transaction, and it cannot be undone — you would sign new orders instead.",
  }),
  resolve: async (ctx, i) => {
    const contract = new ethers.Contract(i.orders, ORDERS_ABI, ctx.signer);
    const tx = await contract.cancelAll();
    await tx.wait();
    return { hash: tx.hash };
  },
});
