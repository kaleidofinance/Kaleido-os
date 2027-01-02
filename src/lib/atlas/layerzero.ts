import { ethers } from "ethers";
import { transfer } from "./commands";
import { ATLAS_MAINNET } from "./config";
import { MIN_MOVE, USDT, costCheck, shown, type FundingRequest, type TopUp, type Withdrawal } from "./funding";
import { buildTransaction, type Unsigned } from "./signing";

/**
 * Moving money between a wallet and its ATLAS account through LayerZero's Value
 * Transfer API.
 *
 * The API can answer with several routes, some run by other companies (Relay among
 * them). Only LayerZero's own solver is accepted, because its payments can be read
 * in full: who pays, who receives, on which chain, which coin and how much. Any
 * other answer is refused. If LayerZero moves these addresses, transfers stop until
 * this file is updated.
 */
export const LZ_API = "https://transfer.layerzero-api.com/v1";
/** The solver's contract, the same address on every chain in `LZ_CHAINS`. */
export const LZ_SOLVER = "0xB443e2FA426B2Cc805b35097E856Ce55Fe452646";
/** The solver's own ATLAS account, which receives withdrawals before paying them out. */
export const LZ_ATLAS_ACCOUNT = "0xB18cBE9633F16c2b2CDbF59285A46fF00BfD7a2b";

const LZ_CHAINS: Record<number, string> = { 1: "ethereum", 56: "bsc", 5042: "arc", 8453: "base" };
/** The share a payment may lose between the quote and its arrival, in percent. */
const TOLERANCE = 0.5;

/** One priced route, cut down to what the app reads. */
export interface LzQuote {
  id: string;
  srcAmount: string;
  /** What arrives at the very least. */
  least: string;
  expected: string;
  expiresAt?: number;
}

/** The body of a quote for paying exactly `amount` base units. The money always goes to the same person. */
export function lzQuoteBody(r: FundingRequest, amount: bigint, signingChainId?: number) {
  const key = LZ_CHAINS[r.asset.chainId];
  if (!key) throw new Error("There's no route for this coin right now.");
  if (Number(r.usdt) < MIN_MOVE) throw new Error(`The smallest amount is ${MIN_MOVE} USDT.`);
  const wallet = { chain: key, token: r.asset.address };
  const atlas = { chain: "zeroatlas", token: String(USDT.id) };
  const [from, to] = r.direction === "in" ? [wallet, atlas] : [atlas, wallet];
  return {
    srcChainKey: from.chain,
    srcTokenAddress: from.token,
    srcWalletAddress: r.user,
    dstChainKey: to.chain,
    dstTokenAddress: to.token,
    dstWalletAddress: r.user,
    amount: amount.toString(),
    options: {
      amountType: "EXACT_SRC_AMOUNT",
      feeTolerance: { type: "PERCENT", amount: TOLERANCE },
      dstNativeDropAmount: "0",
      ...(signingChainId ? { signatureChainId: signingChainId } : {}),
    },
  };
}

const whole = (v: unknown) => (typeof v === "string" || typeof v === "number") && /^\d+$/.test(String(v));

/** The usable routes in an answer, best first. */
export function lzQuotes(answer: unknown): LzQuote[] {
  const list = (answer as { quotes?: unknown[] } | null)?.quotes;
  return (Array.isArray(list) ? (list as Record<string, unknown>[]) : [])
    .filter((q) => ethers.isHexString(q?.id, 32) && whole(q.srcAmount) && whole(q.dstAmount))
    .map((q) => ({
      id: q.id as string,
      srcAmount: String(q.srcAmount),
      least: String(whole(q.dstAmountMin) ? q.dstAmountMin : q.dstAmount),
      expected: String(q.dstAmount),
      ...(whole(q.expiresAt) ? { expiresAt: Number(q.expiresAt) } : {}),
    }))
    .sort((a, b) => (BigInt(b.least) > BigInt(a.least) ? 1 : BigInt(b.least) < BigInt(a.least) ? -1 : 0));
}

const mismatch = (what: string) => new Error(`LayerZero's answer doesn't match the request (${what}). Nothing was sent.`);
const must = (ok: unknown, what: string): void => {
  if (!ok) throw mismatch(what);
};
const same = (a: unknown, b: string) => typeof a === "string" && a.toLowerCase() === b.toLowerCase();
const noRoute = () => new Error("There's no route for this amount right now.");
const padded = (address: string) => ethers.zeroPadValue(address, 32);

/** The price of a top-up. The payment itself is built and checked only once the user goes ahead. */
export function lzTopUp(r: FundingRequest, quotes: LzQuote[]): TopUp {
  const wanted = ethers.parseUnits(r.usdt, USDT.decimals);
  const usable = quotes.filter((q) => BigInt(q.least) >= wanted);
  if (!usable.length) throw noRoute();
  const pay = BigInt(usable[0].srcAmount);
  const paid = Number(ethers.formatUnits(pay, r.asset.decimals));
  costCheck(paid, Number(r.usdt));
  return {
    via: "layerzero",
    requestId: usable[0].id,
    routes: usable.filter((q) => BigInt(q.srcAmount) === pay).map((q) => q.id),
    asset: r.asset,
    pay,
    payText: shown(pay, r.asset.decimals),
    usdt: r.usdt,
    to: LZ_SOLVER,
    data: "",
  };
}

export function lzWithdrawal(r: FundingRequest, quotes: LzQuote[]): Withdrawal {
  const amount = ethers.parseUnits(r.usdt, USDT.decimals);
  const usable = quotes.filter((q) => BigInt(q.srcAmount) === amount);
  if (!usable.length) throw noRoute();
  const best = usable[0];
  costCheck(Number(r.usdt), Number(ethers.formatUnits(best.least, r.asset.decimals)));
  /* Another route may stand in for the best one only if it pays nearly the same. */
  const close = usable.filter((q) => BigInt(q.least) * BigInt(1000) >= BigInt(best.least) * BigInt(995));
  return {
    via: "layerzero",
    requestId: best.id,
    routes: close.map((q) => q.id),
    asset: r.asset,
    usdt: r.usdt,
    toAccount: LZ_ATLAS_ACCOUNT,
    memo: "",
    receive: BigInt(best.expected),
    receiveText: shown(BigInt(best.expected), r.asset.decimals),
    leastText: shown(BigInt(close[close.length - 1].least), r.asset.decimals),
  };
}

const APPROVE = new ethers.Interface(["function approve(address spender, uint256 amount)"]);
const DEPOSIT = new ethers.Interface([
  "function deposit((bytes32 id, uint32 dstChainId, bytes32 recipient, address depositor) order, address token, uint256 amount)",
]);

type Json = Record<string, any>;
const stepList = (answer: unknown): Json[] => {
  const s = (answer as Json | null)?.userSteps;
  return Array.isArray(s) ? s : [];
};

/** The payment for one route, or an error if it does anything but pay this top-up. */
export function lzDeposit(r: FundingRequest, t: TopUp, id: string, answer: unknown): TopUp {
  const steps = stepList(answer);
  const txs = steps.map((s) => {
    must(s?.type === "TRANSACTION" && s.chainType === "EVM" && same(s.signerAddress, r.user), "steps");
    const tx = s.transaction?.encoded as Json | undefined;
    must(tx && Number(tx.chainId) === r.asset.chainId, "chain");
    must(BigInt(tx!.value ?? 0) === BigInt(0), "native amount");
    return tx!;
  });
  const last = txs.pop();
  must(last, "steps");
  /* We make our own approval, for the exact amount. Theirs still has to be for the same contract. */
  for (const tx of txs) {
    must(same(tx.to, r.asset.address), "steps");
    let spender = "";
    try {
      spender = APPROVE.decodeFunctionData("approve", tx.data).spender;
    } catch {
      /* Not an approval. */
    }
    must(same(spender, LZ_SOLVER), "approval");
  }
  must(same(last!.to, LZ_SOLVER), "contract");
  let call: ethers.Result;
  try {
    call = DEPOSIT.decodeFunctionData("deposit", last!.data);
  } catch {
    throw new Error("LayerZero's answer uses a payment we don't recognise. Nothing was sent.");
  }
  const order = call.order as ethers.Result;
  must(same(order.id, id), "transfer id");
  must(Number(order.dstChainId) === ATLAS_MAINNET.chainId, "destination");
  must(same(order.recipient, padded(r.user)), "recipient");
  must(same(order.depositor, r.user), "depositor");
  must(same(call.token, r.asset.address), "token");
  must(call.amount === t.pay, "amount to pay");
  const data = DEPOSIT.encodeFunctionData("deposit", [
    [order.id, order.dstChainId, order.recipient, order.depositor],
    call.token,
    call.amount,
  ]);
  must(same(last!.data, data), "extra data");
  return { ...t, requestId: id, data };
}

/**
 * The ATLAS transfer for one withdrawal route. Nothing of theirs is signed: this
 * builds our own transfer from the numbers we asked for and insists that it comes
 * out identical to theirs, down to the hash.
 */
export function lzTransferOut(
  r: FundingRequest,
  id: string,
  answer: unknown,
  o: { signingChainId: number; nowSeconds: number },
): { unsigned: Unsigned; nonce: bigint } {
  const steps = stepList(answer);
  must(steps.length === 1 && steps[0]?.type === "SIGNATURE" && same(steps[0].signerAddress, r.user), "steps");
  const typed = steps[0].signature?.typedData as Json | undefined;
  const tx = typed?.message?.transaction as Json | undefined;
  const c = tx?.command as Json | undefined;
  must(steps[0].signature?.type === "EIP712" && typed?.domain && typed.types && tx && c, "transfer");
  must(ethers.isHexString(c!.memo, 64), "memo");
  /* The memo is where the solver reads what to pay: transfer id, chain, recipient. */
  must(
    same(
      c!.memo,
      ethers.concat([ethers.dataSlice(id, 16), ethers.toBeHex(r.asset.chainId, 16), padded(r.user)]),
    ),
    "payout",
  );
  must(Number(typed!.domain.chainId) === o.signingChainId, "signing network");
  let value: bigint;
  let expiresAt: number;
  let unsigned: Unsigned;
  let theirs: string;
  try {
    value = BigInt(tx!.nonce.gapless_nonce);
    expiresAt = Number(tx!.nonce.expires_at);
    unsigned = buildTransaction({
      atlasChainId: ATLAS_MAINNET.chainId,
      domainChainId: o.signingChainId,
      signer: r.user,
      nonce: { value, expiresAt },
      command: transfer({ account: r.user, toAccount: LZ_ATLAS_ACCOUNT, asset: USDT.id, amount: r.usdt, memo: c!.memo }),
    });
    const types = Object.fromEntries(Object.entries(typed!.types as Json).filter(([k]) => k !== "EIP712Domain"));
    theirs = ethers.TypedDataEncoder.hash(typed!.domain, types, typed!.message);
  } catch {
    throw mismatch("transfer");
  }
  must(theirs === unsigned.digest, "transfer");
  must(expiresAt > o.nowSeconds && expiresAt <= o.nowSeconds + 86_400, "expiry");
  return { unsigned, nonce: value };
}

/** LayerZero's status words. Anything unfamiliar is still moving: never call money lost by guessing. */
export function lzStatus(answer: unknown): { state: "moving" | "done" | "failed"; seen: boolean } {
  const a = (answer ?? {}) as { status?: string; executionHistory?: { event?: string }[] };
  const refunded = Array.isArray(a.executionHistory) && a.executionHistory.some((e) => e?.event === "REFUNDED");
  if (a.status === "FAILED" || refunded) return { state: "failed", seen: true };
  if (a.status === "SUCCEEDED") return { state: "done", seen: true };
  return { state: "moving", seen: a.status === "PENDING" || a.status === "PROCESSING" };
}

/**
 * What to pay so that `wanted` arrives, from what paying `tried` would deliver.
 * A cent's worth of room, so the second quote doesn't land just short.
 */
export function payFor(wanted: bigint, tried: bigint, arrives: bigint, decimals: number): bigint {
  if (arrives <= BigInt(0)) throw noRoute();
  const cent = BigInt(10) ** BigInt(decimals - 2);
  const pay = (tried * wanted + arrives - BigInt(1)) / arrives + cent;
  /* Whole cents, the way the amount is shown. */
  return ((pay + cent - BigInt(1)) / cent) * cent;
}
