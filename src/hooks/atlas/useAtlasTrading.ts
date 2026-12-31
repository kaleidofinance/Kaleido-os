"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ethers, type Signer } from "ethers";
import { providerForChain } from "@/config/provider";
import type { SymbolInfo } from "@/lib/atlas/api.generated";
import {
  bindInstructionKey,
  cancelAllOrders,
  marketFromId,
  moveIsolatedMargin,
  newClientOrderId,
  placeOrder,
  transfer,
  type EncodedCommand,
} from "@/lib/atlas/commands";
import { enableStatements, type TermsToAccept } from "@/lib/atlas/enable";
import {
  MIN_MOVE,
  RELAY_API,
  RELAY_DEPOSITORY,
  assetKey,
  checkTopUp,
  checkWithdrawal,
  relayStatus,
  type FundingAsset,
  type FundingRequest,
  type RelayStatus,
  type TopUp,
  type Withdrawal,
} from "@/lib/atlas/funding";
import { KALEIDO_PERP_FEE_CAP_BPS } from "@/lib/atlas/config";
import { sendPerpsNotification } from "@/lib/notifications/emit";
import { sendCommand, sendEnable } from "@/lib/atlas/send";
import { buildTransaction, nextTimestampNonce, signAtlas } from "@/lib/atlas/signing";
import {
  cancelWaiting,
  closeOrder,
  needsEnabling,
  openOrder,
  planOpen,
  refusal,
  type Account,
  type OpenPlan,
  type OpenPosition,
  type Quote,
  type WaitingOrder,
} from "@/lib/atlas/trade";
import {
  getWalletSigner,
  useSwitchWalletChain,
  useWalletAccountHandle,
  useWalletAddress,
  useWalletChainHandle,
  useWalletChainId,
} from "@/lib/wallet";
import { atlas, loadAccount } from "./useAtlasAccount";

const ERC20 = [
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
];
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const TAKES_TOO_LONG_MS = 3 * 60_000;
/** A payment Relay never saw after this long was never made. */
const FORGET_MS = 30 * 60_000;

/** Money between the wallet and ATLAS that hasn't landed yet. Kept across page loads. */
export interface Move {
  requestId: string;
  direction: "in" | "out";
  usdt: string;
  label: string;
  at: number;
}
const storeKey = (wallet: string) => `kaleido-atlas-move:${wallet.toLowerCase()}`;
function savedMove(wallet: string): Move | null {
  try {
    return JSON.parse(localStorage.getItem(storeKey(wallet)) ?? "null") as Move | null;
  } catch {
    return null;
  }
}

export async function fetchFunding(r: FundingRequest): Promise<unknown> {
  const res = await fetch("/api/atlas/relay/quote", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...r, asset: assetKey(r.asset) }),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body) throw new Error(body?.error ?? "Relay didn't answer. Try again.");
  return body;
}

async function readRelay(requestId: string): Promise<{ state: RelayStatus; seen: boolean } | null> {
  try {
    const res = await fetch(`${RELAY_API}/intents/status/v3?requestId=${requestId}`);
    if (!res.ok) return null;
    const { status } = (await res.json()) as { status?: string };
    return { state: relayStatus(status), seen: status !== "waiting" };
  } catch {
    return null;
  }
}

async function freshQuote(marketId: number): Promise<Quote> {
  const [bbo, ticker] = await Promise.all([
    atlas.call("atlas.getOrderBook", { marketId, depth: 200 }),
    atlas.call("atlas.getTicker", { marketId }),
  ]);
  return {
    bids: bbo.bids.map((l) => ({ price: Number(l.price), size: Number(l.size) })),
    asks: bbo.asks.map((l) => ({ price: Number(l.price), size: Number(l.size) })),
    mark: Number(ticker.markPrice ?? 0),
  };
}

function explain(e: unknown): string {
  const err = e as { code?: unknown; message?: string; shortMessage?: string };
  if (err?.code === 4001 || err?.code === "ACTION_REJECTED" || /reject|denied|cancel/i.test(err?.message ?? ""))
    return "You cancelled in your wallet.";
  return (err?.shortMessage ?? err?.message ?? "Something went wrong.").slice(0, 220);
}

export type Outcome = { ok: true; text: string } | { ok: false; text: string };

/** Keeps what went through in the notification panel, after the form has moved on. */
const noted =
  <A extends unknown[]>(title: string, work: (...a: A) => Promise<Outcome>) =>
  async (...a: A): Promise<Outcome> => {
    const out = await work(...a);
    if (out.ok) sendPerpsNotification(title, out.text);
    return out;
  };

export function useAtlasTrading() {
  const address = useWalletAddress();
  const chainId = useWalletChainId();
  const account = useWalletAccountHandle();
  const chain = useWalletChainHandle();
  const switchChain = useSwitchWalletChain();
  const queries = useQueryClient();
  const [step, setStep] = useState<string | null>(null);
  const [move, setMoveState] = useState<Move | null>(null);
  const busy = useRef(false);
  const lastStamp = useRef(BigInt(0));
  /* The last nonce we know ATLAS accepted. Its own reads lag a little behind. */
  const used = useRef<Record<string, bigint>>({});

  const live = useRef({ address, chainId, account, chain });
  useEffect(() => {
    live.current = { address, chainId, account, chain };
  });

  const setMove = useCallback((wallet: string, m: Move | null) => {
    try {
      if (m) localStorage.setItem(storeKey(wallet), JSON.stringify(m));
      else localStorage.removeItem(storeKey(wallet));
    } catch {
      /* Private mode: it just won't survive a reload. */
    }
    if (live.current.address?.toLowerCase() === wallet.toLowerCase()) setMoveState(m);
  }, []);

  const refresh = useCallback(
    () =>
      Promise.all([
        queries.invalidateQueries({ queryKey: ["atlas-account"] }),
        queries.invalidateQueries({ queryKey: ["atlas-wallet-funds"] }),
      ]),
    [queries],
  );

  /* Follow money that was still moving when the page was left. */
  useEffect(() => setMoveState(address ? savedMove(address) : null), [address]);
  useEffect(() => {
    if (!address || !move) return;
    let stop = false;
    const look = async () => {
      const r = await readRelay(move.requestId);
      if (stop || !r) return;
      if (r.state !== "moving" || (!r.seen && Date.now() - move.at > FORGET_MS)) {
        setMove(address, null);
        void refresh();
      }
    };
    void look();
    const timer = setInterval(look, 5_000);
    return () => {
      stop = true;
      clearInterval(timer);
    };
  }, [address, move, refresh, setMove]);

  /** The wallet as it is now, refusing if the user switched to another one mid-way. */
  const signerFor = (wallet: string): { signer: Signer; chainId: number } => {
    const w = live.current;
    if (!w.address || w.chainId === undefined) throw new Error("Connect your wallet first.");
    if (w.address.toLowerCase() !== wallet.toLowerCase())
      throw new Error("The connected wallet changed. Start again.");
    return { signer: getWalletSigner(w.account, w.chain), chainId: w.chainId };
  };

  const goTo = async (wallet: string, asset: FundingAsset) => {
    if (signerFor(wallet).chainId !== asset.chainId) {
      setStep(`Switch to ${asset.chain} in your wallet`);
      await switchChain(asset.chainId);
      for (let i = 0; i < 50 && live.current.chainId !== asset.chainId; i++) await sleep(100);
      if (live.current.chainId !== asset.chainId)
        throw new Error(`Switch your wallet to ${asset.chain} and try again.`);
    }
    return signerFor(wallet).signer;
  };

  /** Signs one command with the wallet's trading permission or as owner, and sends it. */
  const command = async (
    wallet: string,
    a: Account,
    as: "trader" | "owner",
    c: EncodedCommand,
    label: string,
  ) => {
    const { signer, chainId: domainChainId } = signerFor(wallet);
    const stamped = as === "trader" && a.key?.mode === "increasing";
    if (as === "trader" && !a.key?.full) throw new Error(refusal({ code: 30 }));
    const slot = `${wallet.toLowerCase()}:${as}`;
    const read = as === "owner" ? a.ownerNonce : (a.key?.last ?? BigInt(0));
    const known = used.current[slot] ?? BigInt(0);
    const value = (read > known ? read : known) + BigInt(1);
    const serverNow = await atlas.call("atlas.getTime", {});
    const skew = serverNow - Date.now();
    const until = stamped ? serverNow + 60_000 : serverNow + 5 * 60_000;
    if (stamped) lastStamp.current = nextTimestampNonce(serverNow, lastStamp.current);
    setStep(`${label} in your wallet`);
    const signed = await signAtlas(
      signer,
      buildTransaction({
        atlasChainId: atlas.network.chainId,
        domainChainId,
        signer: wallet,
        nonce: stamped
          ? { timestamp: lastStamp.current }
          : { value, expiresAt: Math.floor(until / 1000) },
        command: c,
      }),
    );
    setStep("Sending to ATLAS…");
    const r = await sendCommand(atlas, wallet.toLowerCase(), signed, {
      until: until - skew,
      onChecking: () => setStep("Checking with ATLAS what happened…"),
    });
    if (r.status === "applied") {
      if (!stamped) used.current[slot] = value;
      return r.result;
    }
    if (r.status === "refused") {
      /* Whatever we remembered was wrong if the number wasn't the next one. */
      if (r.error.code === 290) delete used.current[slot];
      throw new Error(refusal(r.error));
    }
    throw new Error(
      "ATLAS didn't confirm this, so it may or may not have gone through. Check your balance and positions before trying again.",
    );
  };

  const signEnable = async (wallet: string, a: Account, terms: TermsToAccept) => {
    const { signer, chainId: domainChainId } = signerFor(wallet);
    const statements = enableStatements(terms);
    const nonce = a.ownerNonce + BigInt(1);
    const serverNow = await atlas.call("atlas.getTime", {});
    const until = Date.now() + 30 * 60_000;
    setStep("Approve Enable Trading in your wallet");
    const signed = await signAtlas(
      signer,
      buildTransaction({
        atlasChainId: atlas.network.chainId,
        domainChainId,
        signer: wallet,
        nonce: { value: nonce, expiresAt: Math.floor(serverNow / 1000) + 30 * 60 },
        command: bindInstructionKey({
          account: wallet,
          instructionKey: wallet,
          scope: "full",
          builderFeeCapBps: { perp: KALEIDO_PERP_FEE_CAP_BPS, spot: "0" },
          statements,
          nonceMode: a.key?.mode,
        }),
      }),
    );
    return async () => {
      setStep("Turning on trading…");
      const r = await sendEnable(atlas, signed.raw, statements, { until });
      if (r.status === "refused") throw new Error(refusal(r.error));
      if (r.status === "unknown") throw new Error("ATLAS didn't confirm that trading is on. Try again.");
      used.current[`${wallet.toLowerCase()}:owner`] = nonce;
      for (let i = 0; i < 20; i++) {
        const now = await loadAccount(wallet).catch(() => null);
        if (now && !needsEnabling(now)) return;
        await sleep(1_000);
      }
      throw new Error("ATLAS is still turning on trading. Try again in a moment.");
    };
  };

  /** Pays from the wallet and waits until ATLAS shows the money. */
  const topUp = async (wallet: string, before: Account, t: TopUp) => {
    const label = `${t.payText} ${t.asset.symbol} from ${t.asset.chain}`;
    const signer = await goTo(wallet, t.asset);
    const token = new ethers.Contract(t.asset.address, ERC20, signer);
    const provider = providerForChain(t.asset.chainId);
    const gas = await provider?.getBalance(wallet).catch(() => null);
    if (gas === BigInt(0))
      throw new Error(`You need a little ${t.asset.gas} on ${t.asset.chain} for the network fee.`);
    if ((await token.balanceOf(wallet)) < t.pay)
      throw new Error(`There isn't enough ${t.asset.symbol} on ${t.asset.chain}.`);
    const allowed: bigint = await token.allowance(wallet, RELAY_DEPOSITORY);
    if (allowed < t.pay) {
      /* USDT on Ethereum won't change an approval that isn't zero. */
      if (allowed > BigInt(0) && t.asset.chainId === 1 && t.asset.symbol === "USDT") {
        setStep("Reset the old USDT approval in your wallet");
        await (await token.approve(RELAY_DEPOSITORY, 0)).wait();
      }
      setStep(`Allow ${t.payText} ${t.asset.symbol} in your wallet`);
      const receipt = await (await token.approve(RELAY_DEPOSITORY, t.pay)).wait();
      if (receipt?.status === 0) throw new Error("The approval failed. Nothing was sent.");
    }
    setStep(`Approve sending ${label} in your wallet`);
    const tx = await signerFor(wallet).signer.sendTransaction({ to: t.to, data: t.data, value: 0 });
    setMove(wallet, { requestId: t.requestId, direction: "in", usdt: t.usdt, label, at: Date.now() });
    setStep(`Moving ${label}…`);
    try {
      await tx.wait();
    } catch (e) {
      if ((e as { code?: string }).code === "CALL_EXCEPTION") {
        setMove(wallet, null);
        throw new Error("The payment failed on chain, so nothing was moved.");
      }
      /* Not seeing it confirm isn't the same as failing. Keep watching below. */
    }
    const target = before.free + Number(t.usdt) - 0.02;
    for (const end = Date.now() + TAKES_TOO_LONG_MS; Date.now() < end; await sleep(2_000)) {
      const now = await loadAccount(wallet).catch(() => null);
      if (now && now.free >= target) {
        setMove(wallet, null);
        return;
      }
      const relay = await readRelay(t.requestId);
      if (relay?.state === "failed") {
        setMove(wallet, null);
        throw new Error(`Relay couldn't deliver this and is returning your ${t.asset.symbol} to your wallet.`);
      }
    }
    throw new Error("Your money is still on its way. It will show in your ATLAS balance when it lands, then you can open the position.");
  };

  /** One action at a time, always ending in a sentence about what happened. */
  const run = async (work: (wallet: string) => Promise<string>): Promise<Outcome> => {
    if (busy.current) return { ok: false, text: "Finish the current step first." };
    const wallet = live.current.address;
    if (!wallet) return { ok: false, text: "Connect your wallet first." };
    busy.current = true;
    setStep("Checking…");
    try {
      return { ok: true, text: await work(wallet) };
    } catch (e) {
      return { ok: false, text: explain(e) };
    } finally {
      busy.current = false;
      setStep(null);
      void refresh();
    }
  };

  const open = (o: {
    market: SymbolInfo;
    shown: OpenPlan;
    fund: FundingAsset | null;
    quoted: { topUp: TopUp; at: number } | null;
    terms: TermsToAccept | null;
  }) =>
    run(async (wallet) => {
      const { market, shown } = o;
      const plan = (a: Account, quote: Quote) => {
        const p = planOpen({ market, side: shown.side, margin: shown.margin, leverage: shown.leverage, limitPrice: shown.type === "limit" ? shown.limit : undefined, quote, free: a.free });
        if ("problem" in p) throw new Error(p.problem);
        return p;
      };
      let a = await loadAccount(wallet);
      if (!a.owner) throw new Error("This ATLAS account is controlled by another wallet.");
      if (a.state === "exit_only") throw new Error(refusal({ code: 219 }));
      if (a.orders.some((x) => x.marketId === shown.marketId))
        throw new Error("You already have an order waiting in this market.");
      if (a.pools.includes(shown.marketId) || a.positions.some((p) => p.marketId === shown.marketId))
        throw new Error("You already have a position or margin in this market.");
      let p = plan(a, await freshQuote(shown.marketId));

      /* A new user's wallet signs before any money moves. Only a plain wallet can,
         so nobody can pay into an ATLAS account they would be unable to open. */
      let enable: (() => Promise<void>) | null = null;
      if (needsEnabling(a)) {
        if (!o.terms) throw new Error("Accept ATLAS's terms first.");
        enable = await signEnable(wallet, a, o.terms);
      }

      let moved = "";
      if (p.shortfall > 0) {
        if (!o.fund) throw new Error("There isn't enough in your wallet for this.");
        const usdt = Math.max(p.shortfall, MIN_MOVE).toFixed(2);
        if (Number(usdt) > Math.max(shown.shortfall, MIN_MOVE) * 1.02 + 0.05)
          throw new Error("The amount needed from your wallet changed. Check it and try again.");
        const kept = o.quoted && o.quoted.topUp.usdt === usdt && Date.now() - o.quoted.at < 25_000;
        const ask: FundingRequest = { direction: "in", user: wallet, asset: o.fund, usdt };
        await topUp(wallet, a, kept ? o.quoted!.topUp : checkTopUp(ask, await fetchFunding(ask)));
        moved = ` Your ${usdt} USDT is safe in your ATLAS balance.`;
      }
      try {
        await enable?.();
        if (moved || enable) {
          a = await loadAccount(wallet);
          const now = plan(a, await freshQuote(shown.marketId));
          const worse = shown.side === "long" ? now.entry / p.entry - 1 : 1 - now.entry / p.entry;
          if (worse > 0.005) throw new Error("The price moved while your account was being set up, so no position was opened.");
          if (now.shortfall > 0.03) throw new Error("The price moved, so this now needs a little more USDT. No position was opened.");
          p = now;
        }
        const done = await command(wallet, a, "trader", placeOrder(openOrder(wallet, p)), `Approve the ${market.baseAsset} order`);
        if (done && "type" in done && done.type === "placeOrderAccepted") {
          const dir = p.side === "long" ? "Long" : "Short";
          if (p.type === "limit" && Number(done.filledSize) < Number(p.size))
            return Number(done.filledSize) === 0
              ? `${dir} ${p.size} ${market.baseAsset} is waiting at ${p.limit}.`
              : `${dir} ${done.filledSize} ${market.baseAsset} opened at ${done.avgFillPrice}. The rest is waiting at ${p.limit}.`;
          if (Number(done.filledSize) === 0)
            throw new Error("There weren't enough offers within 1% of the price, so nothing was opened. Try a smaller size.");
          return `${dir} ${done.filledSize} ${market.baseAsset} opened at ${done.avgFillPrice}.`;
        }
        return "ATLAS accepted the order. It will show here in a moment.";
      } catch (e) {
        if (!moved) throw e;
        throw new Error(explain(e) + moved);
      }
    });

  const moveBack = async (wallet: string, marketId: number, wasOpen: boolean): Promise<string | null> => {
    let a = await loadAccount(wallet);
    for (let i = 0; wasOpen && !a.leftover[marketId] && i < 8; i++) {
      if (!a.positions.some((p) => p.marketId === marketId) && !a.pools.includes(marketId)) return null;
      await sleep(1_000);
      a = await loadAccount(wallet);
    }
    const amount = a.leftover[marketId];
    if (!amount) return null;
    await command(
      wallet,
      a,
      "trader",
      moveIsolatedMargin({ account: wallet, market: marketFromId(marketId), direction: "remove", amount }),
      "Approve moving your USDT back",
    );
    return Number(amount).toFixed(2);
  };

  /** Waits until ATLAS stops listing an order, then reads the account. */
  const settled = async (wallet: string, still: (a: Account) => boolean) => {
    let a = await loadAccount(wallet);
    for (let i = 0; still(a) && i < 8; i++) {
      await sleep(1_000);
      a = await loadAccount(wallet);
    }
    return a;
  };

  const cancel = (order: WaitingOrder, base: string) =>
    run(async (wallet) => {
      const isIt = (o: WaitingOrder) => o.marketId === order.marketId && o.seq === order.seq;
      const before = await loadAccount(wallet);
      if (!before.orders.some(isIt)) throw new Error(refusal({ code: 44 }));
      await command(wallet, before, "trader", cancelWaiting(wallet, order), `Approve cancelling the ${base} order`);
      const gone = `${base} order cancelled.`;
      try {
        const a = await settled(wallet, (x) => x.orders.some(isIt));
        if (a.positions.some((p) => p.marketId === order.marketId))
          return `${gone} The part that filled is still open.`;
        if (a.orders.some((o) => o.marketId === order.marketId) || !a.pools.includes(order.marketId)) return gone;
        const back = await moveBack(wallet, order.marketId, true);
        return back ? `${gone} ${back} USDT is back in your ATLAS balance.` : gone;
      } catch (e) {
        return `${gone} Its USDT hasn't moved back yet: ${explain(e)}`;
      }
    });

  const close = (position: OpenPosition, base: string) =>
    run(async (wallet) => {
      let a = await loadAccount(wallet);
      const waiting = (x: Account) => x.orders.some((o) => o.marketId === position.marketId);
      if (waiting(a)) {
        /* Left waiting, it could open the position again right after this closes it. */
        await command(
          wallet,
          a,
          "trader",
          cancelAllOrders({ account: wallet, market: marketFromId(position.marketId), clientOrderId: newClientOrderId() }),
          `Approve cancelling your waiting ${base} orders`,
        );
        a = await settled(wallet, waiting);
        if (waiting(a)) throw new Error("ATLAS is still cancelling your waiting order. Try closing again in a moment.");
      }
      const now = a.positions.find((p) => p.marketId === position.marketId);
      if (!now || now.side !== position.side) throw new Error("This position has already changed. Check it again.");
      const done = await command(wallet, a, "trader", placeOrder(closeOrder(wallet, now, a)), `Approve closing ${base}`);
      if (done && "type" in done && done.type === "placeOrderAccepted") {
        if (Number(done.filledSize) === 0) throw new Error("Nobody was there to take the other side. Try again.");
        if (Number(done.filledSize) < Number(now.size))
          return `Closed ${done.filledSize} of ${now.size} ${base}. Close again for the rest.`;
      }
      const closed = `${base} position closed.`;
      if (now.mode !== "isolated") return closed;
      try {
        const back = await moveBack(wallet, now.marketId, true);
        return back ? `${closed} ${back} USDT is back in your ATLAS balance.` : closed;
      } catch (e) {
        return `${closed} Its USDT hasn't moved back yet: ${explain(e)}`;
      }
    });

  const collect = (marketId: number) =>
    run(async (wallet) => {
      const back = await moveBack(wallet, marketId, false);
      if (!back) throw new Error("There's nothing left to move back.");
      return `${back} USDT is back in your ATLAS balance.`;
    });

  const withdraw = (shown: Withdrawal) =>
    run(async (wallet) => {
      const a = await loadAccount(wallet);
      if (!a.owner) throw new Error("This ATLAS account is controlled by another wallet.");
      if (Number(shown.usdt) > a.free) throw new Error(`You can withdraw up to ${a.freeText} USDT.`);
      const ask: FundingRequest = { direction: "out", user: wallet, asset: shown.asset, usdt: shown.usdt };
      const w = checkWithdrawal(ask, await fetchFunding(ask));
      if (Number(w.receiveText) < Number(shown.receiveText) * 0.995 - 0.02)
        throw new Error("The amount you'd receive changed. Check it and try again.");
      const label = `${w.receiveText} ${w.asset.symbol} to ${w.asset.chain}`;
      const m: Move = { requestId: w.requestId, direction: "out", usdt: w.usdt, label, at: Date.now() };
      await command(
        wallet,
        a,
        "owner",
        transfer({ account: wallet, toAccount: w.toAccount, asset: 1, amount: w.usdt, memo: w.memo }),
        `Approve withdrawing ${w.usdt} USDT`,
      );
      setMove(wallet, m);
      setStep(`Sending ${label}…`);
      for (let i = 0; i < 30; i++) {
        const relay = await readRelay(w.requestId);
        if (relay?.state === "done") {
          setMove(wallet, null);
          return `About ${label} is in your wallet.`;
        }
        if (relay?.state === "failed") {
          setMove(wallet, null);
          throw new Error("Relay couldn't pay this out and is returning it to your ATLAS balance.");
        }
        await sleep(2_000);
      }
      return `${label} is on its way.`;
    });

  return {
    address,
    chainId,
    step,
    move,
    open: noted("Perps order placed", open),
    cancel: noted("Perps order cancelled", cancel),
    close: noted("Perps position closed", close),
    collect: noted("Perps margin returned", collect),
    withdraw: noted("ATLAS withdrawal", withdraw),
  };
}
