/**
 * 0x Swap API (v2, AllowanceHolder) as a same-chain swap venue.
 *
 * 0x replaces its Settler contract with every release, so the router cannot be
 * pinned the way KyberSwap's is. What is pinned is AllowanceHolder, the only
 * thing a user ever approves. Its calldata names the contract it will let pull
 * the tokens and then call, and that is checked twice: the words inside the
 * calldata here and in the auditor (`zeroxCallProblem`), and the Settler against
 * 0x's on-chain registry (`isGenuineSettler`).
 *
 * The API key is server-only (`ZEROX_API_KEY`). Without it every call returns
 * null, so the route is inert. The browser goes through /api/swap/zerox/quote.
 */
import { ethers } from "ethers";
import { providerForChain } from "@/config/provider";
import { NATIVE_SENTINEL } from "@/constants/registry";
import { swapFeeBps, swapFeeReceiver } from "./kyberswapServer";

const ZEROX_API = "https://api.0x.org";

/** Same address and identical bytecode on every chain below, read 2027-01-02. */
export const ZEROX_ALLOWANCE_HOLDER = "0x0000000000001fF3684f28c67538d4D072C22734";
/** 0x's deployer registry; token id 2 is the Settler for taker-submitted swaps. */
const SETTLER_REGISTRY = "0x00000000000004533Fe15556B1E086BB1A72cEae";
const TAKER_FEATURE = 2;

const ZEROX_CHAINS: ReadonlySet<number> = new Set([56, 4663, 5042, 57073, 99901]);

const allowanceHolder = new ethers.Interface([
  "function exec(address operator, address token, uint256 amount, address target, bytes data) payable returns (bytes)",
]);
const settler = new ethers.Interface([
  "function execute((address recipient, address buyToken, uint256 minAmountOut) slippage, bytes[] actions, bytes32 zid) payable returns (bool)",
]);

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const isNative = (token: string) => same(token, NATIVE_SENTINEL.dex);

export function hasZeroxSwap(chainId: number): boolean {
  return ZEROX_CHAINS.has(chainId);
}

/** True only for the one contract a user approves. Never for a Settler. */
export function isKnownZeroxRouter(
  chainId: number | undefined,
  address: string,
): boolean {
  return (
    chainId !== undefined &&
    ZEROX_CHAINS.has(chainId) &&
    Boolean(address) &&
    same(address, ZEROX_ALLOWANCE_HOLDER)
  );
}

export interface ZeroxExpectation {
  to: string;
  data: string;
  tokenIn: string;
  tokenOut: string;
  amountUnits: bigint;
  minOutUnits: bigint;
  /** The wallet that must receive the output. Omitted where it is not known. */
  recipient?: string;
}

/**
 * Why this calldata is not the swap described, or null when it is. Also returns
 * the Settler it will run, which still has to be checked against the registry.
 *
 * An ERC-20 sale must be `AllowanceHolder.exec` wrapping `Settler.execute`. A
 * native sale needs no approval, so 0x may call the Settler directly.
 */
export function zeroxCall(
  e: ZeroxExpectation,
): { settler: string } | { problem: string } {
  const bad = (problem: string) => ({ problem });
  try {
    let target = e.to;
    let inner = e.data;
    if (same(e.to, ZEROX_ALLOWANCE_HOLDER)) {
      const [operator, token, amount, called, data] =
        allowanceHolder.decodeFunctionData("exec", e.data);
      if (!same(operator, called))
        return bad("the contract allowed to pull the tokens is not the one called");
      if (!isNative(e.tokenIn)) {
        if (!same(token, e.tokenIn)) return bad("the calldata spends a different token");
        if (amount !== e.amountUnits) return bad("the calldata spends a different amount");
      }
      target = called;
      inner = data;
    } else if (!isNative(e.tokenIn)) {
      return bad("a token sale must go through AllowanceHolder");
    }
    const [slippage] = settler.decodeFunctionData("execute", inner);
    if (e.recipient && !same(slippage.recipient, e.recipient))
      return bad("the output goes to a different wallet");
    if (!same(slippage.buyToken, e.tokenOut))
      return bad("the calldata buys a different token");
    if (slippage.minAmountOut <= 0n || slippage.minAmountOut < e.minOutUnits)
      return bad("the calldata's minimum output is below the reviewed floor");
    return { settler: ethers.getAddress(target) };
  } catch {
    return bad("the calldata is not a 0x swap");
  }
}

export type ReadSettlers = (chainId: number) => Promise<string[]>;

/** The current and previous Settler: 0x's API lags a new release for a while. */
const readSettlers: ReadSettlers = async (chainId) => {
  const provider = providerForChain(chainId);
  if (!provider) return [];
  const registry = new ethers.Contract(
    SETTLER_REGISTRY,
    [
      "function ownerOf(uint256) view returns (address)",
      "function prev(uint128) view returns (address)",
    ],
    provider,
  );
  /* ownerOf reverts while 0x has the feature paused, and then nothing passes. */
  const current: string = await registry.ownerOf(TAKER_FEATURE);
  const previous: string = await registry.prev(TAKER_FEATURE).catch(() => "");
  return [current, previous].filter(Boolean);
};

export async function isGenuineSettler(
  chainId: number,
  address: string,
  read: ReadSettlers = readSettlers,
): Promise<boolean> {
  try {
    return (await read(chainId)).some((known) => same(known, address));
  } catch {
    return false;
  }
}

export interface ZeroxSwapExecution {
  to: string;
  data: string;
  value: string;
  spender: string;
  amountOut: string;
  minimumOut: string;
}

interface ZeroxArgs {
  chainId: number;
  tokenIn: string;
  tokenOut: string;
  amountUnits: string;
  address: string;
  slippageBps: number;
  fetchImpl?: typeof fetch;
  readSettlersImpl?: ReadSettlers;
}

export async function resolveZeroxSwap(
  args: ZeroxArgs,
): Promise<ZeroxSwapExecution | null> {
  const key = process.env.ZEROX_API_KEY;
  if (!key || !ZEROX_CHAINS.has(args.chainId)) return null;
  try {
    const qs = new URLSearchParams({
      chainId: String(args.chainId),
      sellToken: args.tokenIn,
      buyToken: args.tokenOut,
      sellAmount: args.amountUnits,
      taker: args.address,
      slippageBps: String(Math.max(1, Math.min(args.slippageBps, 5000))),
    });
    const receiver = swapFeeReceiver();
    if (receiver && swapFeeBps() > 0) {
      qs.set("swapFeeRecipient", receiver);
      qs.set("swapFeeBps", String(swapFeeBps()));
      qs.set("swapFeeToken", args.tokenOut);
    }
    const doFetch = args.fetchImpl ?? fetch;
    const res = await doFetch(`${ZEROX_API}/swap/allowance-holder/quote?${qs}`, {
      headers: { "0x-api-key": key, "0x-version": "v2" },
      cache: "no-store",
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return null;
    const quote = (await res.json()) as {
      liquidityAvailable?: boolean;
      buyAmount?: string;
      minBuyAmount?: string;
      transaction?: { to?: string; data?: string; value?: string };
    };
    const tx = quote.transaction;
    const digits = /^[1-9]\d*$/;
    if (
      !quote.liquidityAvailable ||
      !tx?.to ||
      !tx.data ||
      !digits.test(quote.buyAmount ?? "") ||
      !digits.test(quote.minBuyAmount ?? "")
    )
      return null;

    const value = isNative(args.tokenIn) ? args.amountUnits : "0";
    if (BigInt(tx.value ?? "0") !== BigInt(value)) return null;

    const call = zeroxCall({
      to: tx.to,
      data: tx.data,
      tokenIn: args.tokenIn,
      tokenOut: args.tokenOut,
      amountUnits: BigInt(args.amountUnits),
      minOutUnits: BigInt(quote.minBuyAmount!),
      recipient: args.address,
    });
    if ("problem" in call) {
      console.warn(`[swap/0x] refused a quote on ${args.chainId}: ${call.problem}`);
      return null;
    }
    if (!(await isGenuineSettler(args.chainId, call.settler, args.readSettlersImpl)))
      return null;

    return {
      to: tx.to,
      data: tx.data,
      value,
      spender: tx.to,
      amountOut: quote.buyAmount!,
      minimumOut: quote.minBuyAmount!,
    };
  } catch {
    return null;
  }
}

export async function getZeroxSwapExecution(
  args: ZeroxArgs,
): Promise<ZeroxSwapExecution | null> {
  if (typeof window === "undefined") return resolveZeroxSwap(args);
  try {
    const qs = new URLSearchParams({
      chainId: String(args.chainId),
      tokenIn: args.tokenIn,
      tokenOut: args.tokenOut,
      amountUnits: args.amountUnits,
      address: args.address,
      slippageBps: String(args.slippageBps),
    });
    const res = await fetch(`/api/swap/zerox/quote?${qs}`);
    if (!res.ok) return null;
    const body = (await res.json()) as ZeroxSwapExecution;
    return body?.to && body?.data ? body : null;
  } catch {
    return null;
  }
}
