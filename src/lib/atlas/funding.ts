import { ethers } from "ethers";
import { toMantissa } from "./bytes";
import { ATLAS_MAINNET } from "./config";

/**
 * Moving money between a wallet and its ATLAS account through Relay.
 *
 * Relay's answer is somebody else's instructions for spending the user's money, so
 * nothing in it is trusted: `checkTopUp` and `checkWithdrawal` rebuild what we
 * asked for and refuse anything that differs, including the contracts, which are
 * pinned here. If Relay ever moves them, transfers stop until this file is updated.
 */
export interface FundingAsset {
  chainId: number;
  chain: string;
  symbol: string;
  address: string;
  decimals: number;
  /** What the network fee is paid in. */
  gas: string;
}

/** The stablecoins we move, in the order we would rather spend them. */
export const FUNDING_ASSETS: FundingAsset[] = [
  { chainId: 5042, chain: "Arc", symbol: "USDC", address: "0x3600000000000000000000000000000000000000", decimals: 6, gas: "USDC" },
  { chainId: 8453, chain: "Base", symbol: "USDC", address: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", decimals: 6, gas: "ETH" },
  { chainId: 8453, chain: "Base", symbol: "USDT", address: "0xfde4c96c8593536e31f229ea8f37b2ada2699bb2", decimals: 6, gas: "ETH" },
  { chainId: 56, chain: "BNB Chain", symbol: "USDT", address: "0x55d398326f99059ff775485246999027b3197955", decimals: 18, gas: "BNB" },
  { chainId: 56, chain: "BNB Chain", symbol: "USDC", address: "0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d", decimals: 18, gas: "BNB" },
  { chainId: 1, chain: "Ethereum", symbol: "USDC", address: "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", decimals: 6, gas: "ETH" },
  { chainId: 1, chain: "Ethereum", symbol: "USDT", address: "0xdac17f958d2ee523a2206206994597c13d831ec7", decimals: 6, gas: "ETH" },
];

export const assetKey = (a: Pick<FundingAsset, "chainId" | "address">) =>
  `${a.chainId}:${a.address.toLowerCase()}`;
export const findAsset = (key: string): FundingAsset | undefined =>
  FUNDING_ASSETS.find((a) => assetKey(a) === key);

export const USDT = { id: 1, decimals: 8 } as const;
export const RELAY_API = "https://api.relay.link";
/** Relay's depository, the same address on every EVM chain above. */
export const RELAY_DEPOSITORY = "0x4cd00e387622c35bddb9b4c962c136462338bc31";
/** Relay's own ATLAS account, which receives withdrawals before paying them out. */
export const RELAY_ATLAS_ACCOUNT = "0x3ba7435c259b7a31afb387e6fce9ee22d780644a";

/** Smallest move either way, in USDT. ATLAS's own withdrawal minimum is the same. */
export const MIN_MOVE = 1;
/** The most a move may cost: this share of it, plus a flat part for small ones. */
const MAX_COST = { share: 0.02, flat: 0.5 };

export interface FundingRequest {
  direction: "in" | "out";
  user: string;
  asset: FundingAsset;
  /** USDT on the ATLAS side: what must arrive, or what leaves. */
  usdt: string;
}

/** The body of a Relay quote. The money always goes back to the same person. */
export function quoteBody(r: FundingRequest) {
  const amount = toMantissa(r.usdt, USDT.decimals);
  if (Number(r.usdt) < MIN_MOVE) throw new Error(`The smallest amount is ${MIN_MOVE} USDT.`);
  const wallet = { chain: r.asset.chainId, currency: r.asset.address };
  const atlas = { chain: ATLAS_MAINNET.chainId, currency: String(USDT.id) };
  const [from, to] = r.direction === "in" ? [wallet, atlas] : [atlas, wallet];
  return {
    user: r.user,
    recipient: r.user,
    originChainId: from.chain,
    originCurrency: from.currency,
    destinationChainId: to.chain,
    destinationCurrency: to.currency,
    tradeType: r.direction === "in" ? "EXACT_OUTPUT" : "EXACT_INPUT",
    amount: amount.toString(),
  };
}

export interface TopUp {
  via: "layerzero" | "relay";
  requestId: string;
  /** LayerZero only: routes that would do, best first. One is built once the user goes ahead. */
  routes?: string[];
  asset: FundingAsset;
  /** Token base units the wallet pays. */
  pay: bigint;
  payText: string;
  usdt: string;
  /** The contract that is approved and paid. */
  to: string;
  data: string;
}
export interface Withdrawal {
  via: "layerzero" | "relay";
  requestId: string;
  routes?: string[];
  asset: FundingAsset;
  usdt: string;
  toAccount: string;
  memo: string;
  /** Token base units expected, and the least Relay will pay. */
  receive: bigint;
  receiveText: string;
  leastText: string;
}

const DEPOSIT = new ethers.Interface([
  "function depositErc20(address depositor, address token, uint256 amount, bytes32 id)",
]);

type Json = Record<string, any>;
const same = (a: unknown, b: string) =>
  typeof a === "string" && a.toLowerCase() === b.toLowerCase();
const must = (ok: unknown, what: string): void => {
  if (!ok) throw new Error(`Relay's quote doesn't match the request (${what}). Nothing was sent.`);
};
const units = (v: unknown, what: string): bigint => {
  must(typeof v === "string" && /^\d+$/.test(v), what);
  return BigInt(v as string);
};
export const shown = (v: bigint, decimals: number) =>
  Number(ethers.formatUnits(v, decimals)).toFixed(2);

function checkParties(r: FundingRequest, d: Json) {
  const body = quoteBody(r);
  must(same(d?.sender, r.user) && same(d?.recipient, r.user), "wallet");
  must(d.currencyIn?.currency?.chainId === body.originChainId, "source chain");
  must(same(d.currencyIn?.currency?.address, body.originCurrency), "source token");
  must(d.currencyOut?.currency?.chainId === body.destinationChainId, "destination chain");
  must(same(d.currencyOut?.currency?.address, body.destinationCurrency), "destination token");
  return body;
}

/**
 * The quote's steps in order. Relay's v3 quote puts `data` on the step; v2, still
 * used without a key, puts it in the step's `items`.
 */
const stepsOf = (q: Json): Json[] =>
  (Array.isArray(q.steps) ? (q.steps as Json[]) : []).flatMap((s) =>
    Array.isArray(s?.items) ? s.items.map((i: Json) => ({ id: s.id, data: i?.data })) : [s],
  );

function requestIdOf(q: Json): string {
  const id = q.requestId ?? q.steps?.at(-1)?.requestId;
  must(ethers.isHexString(id, 32), "request id");
  return id;
}

export function costCheck(paid: number, got: number) {
  if (paid - got > paid * MAX_COST.share + MAX_COST.flat)
    throw new Error("Moving this amount costs too much right now. Try again later or from another chain.");
}

export function checkTopUp(r: FundingRequest, quote: unknown): TopUp {
  const q = (quote ?? {}) as Json;
  const body = checkParties(r, q.details);
  const pay = units(q.details.currencyIn.amount, "amount to pay");
  const out = units(q.details.currencyOut.minimumAmount ?? q.details.currencyOut.amount, "amount to arrive");
  must(out >= BigInt(body.amount), "amount to arrive");
  costCheck(Number(ethers.formatUnits(pay, r.asset.decimals)), Number(r.usdt));

  const steps = stepsOf(q);
  const step = steps.at(-1);
  must(step?.id === "deposit" && step.data, "steps");
  must(steps.slice(0, -1).every((s) => s?.id === "approve"), "steps");
  const tx = step!.data as Json;
  must(tx.chainId === r.asset.chainId, "chain");
  must(same(tx.to, RELAY_DEPOSITORY), "contract");
  must(BigInt(tx.value ?? 0) === BigInt(0), "native amount");
  let call: ethers.Result;
  try {
    call = DEPOSIT.decodeFunctionData("depositErc20", tx.data);
  } catch {
    throw new Error("Relay's quote uses a payment we don't recognise. Nothing was sent.");
  }
  must(same(call.depositor, r.user), "depositor");
  must(same(call.token, r.asset.address), "token");
  must(call.amount === pay, "amount to pay");
  return {
    via: "relay",
    requestId: requestIdOf(q),
    asset: r.asset,
    pay,
    payText: shown(pay, r.asset.decimals),
    usdt: r.usdt,
    to: RELAY_DEPOSITORY,
    data: tx.data,
  };
}

export function checkWithdrawal(r: FundingRequest, quote: unknown): Withdrawal {
  const q = (quote ?? {}) as Json;
  const body = checkParties(r, q.details);
  const steps = stepsOf(q);
  must(steps.length === 1, "steps");
  const t = steps[0]?.data?.atlasRawTransfer as Json | undefined;
  must(t, "transfer");
  must(same(t!.fromAccountAddress, r.user), "account");
  must(same(t!.toAccountAddress, RELAY_ATLAS_ACCOUNT), "receiving account");
  must(t!.assetId === USDT.id && t!.assetDecimals === USDT.decimals, "asset");
  must(String(t!.amount) === body.amount, "amount");
  must(ethers.isHexString(t!.memo, 64), "memo");
  const receive = units(q.details.currencyOut.amount, "amount to receive");
  const least = units(q.details.currencyOut.minimumAmount ?? q.details.currencyOut.amount, "least amount");
  costCheck(Number(r.usdt), Number(ethers.formatUnits(receive, r.asset.decimals)));
  return {
    via: "relay",
    requestId: requestIdOf(q),
    asset: r.asset,
    usdt: r.usdt,
    toAccount: RELAY_ATLAS_ACCOUNT,
    memo: t!.memo,
    receive,
    receiveText: shown(receive, r.asset.decimals),
    leastText: shown(least, r.asset.decimals),
  };
}

export type RelayStatus = "moving" | "done" | "failed";
/** Relay's status words. Anything unfamiliar is still moving: never call money lost by guessing. */
export function relayStatus(status: unknown): RelayStatus {
  if (status === "success") return "done";
  if (status === "refund" || status === "refunded" || status === "failure") return "failed";
  return "moving";
}
