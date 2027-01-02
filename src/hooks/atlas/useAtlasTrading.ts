"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ethers, type Signer } from "ethers";
import { providerForChain } from "@/config/provider";
import type { AdvancedOrder, SymbolInfo } from "@/lib/atlas/api.generated";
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
import { lzDeposit, lzStatus, lzTopUp, lzTransferOut, lzWithdrawal, type LzQuote } from "@/lib/atlas/layerzero";
import { KALEIDO_PERP_FEE_BPS, KALEIDO_PERP_FEE_CAP_BPS } from "@/lib/atlas/config";
import { sendPerpsNotification } from "@/lib/notifications/emit";
import { sendCommand, sendEnable } from "@/lib/atlas/send";
import { atlasSignature, buildAdvanced, buildReadPermit, buildTransaction, nextTimestampNonce, signAtlas } from "@/lib/atlas/signing";
import {
  cancelWaiting,
  closeOrder,
  needsEnabling,
  openOrder,
  planOpen,
  refusal,
  viaKaleido,
  type Account,
  type OpenPlan,
  type OpenPosition,
  type Quote,
  type WaitingOrder,
} from "@/lib/atlas/trade";
import {
  cancelTpSl,
  changes,
  createTpSl,
  exitsFor,
  noteFrom,
  planExits,
  rejection,
  updateTpSl,
  type ExitNote,
  type ExitState,
  type Exits,
} from "@/lib/atlas/tpsl";
import {
  getWalletSigner,
  useSwitchWalletChain,
  useWalletAccountHandle,
  useWalletAddress,
  useWalletChainHandle,
  useWalletChainId,
} from "@/lib/wallet";
import { atlas, freshQuote, loadAccount } from "@/lib/atlas/account";

const ERC20 = [
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
];
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const TAKES_TOO_LONG_MS = 3 * 60_000;
/** A payment that was never seen after this long was never made. */
const FORGET_MS = 30 * 60_000;

/** Money between the wallet and ATLAS that hasn't landed yet. Kept across page loads. */
export interface Move {
  /** Missing on moves saved before LayerZero was added, which were all Relay's. */
  via?: "layerzero" | "relay";
  requestId: string;
  /** The payment's transaction, which LayerZero needs to find some of them. */
  tx?: string;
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

const noteKey = (wallet: string) => `kaleido-atlas-exits:${wallet.toLowerCase()}`;
function savedNote(wallet: string): ExitNote | null {
  try {
    const n = JSON.parse(localStorage.getItem(noteKey(wallet)) ?? "null") as ExitNote | null;
    return n && /^\d+$/.test(n.nonce) && n.set ? n : null;
  } catch {
    return null;
  }
}
const omsNonce = async (wallet: string) =>
  (await atlas.call("atlas.getOmsNonce", { signerAddress: wallet.toLowerCase() })).gaplessNonce;

async function funding<T>(body: Record<string, unknown>): Promise<T> {
  const res = await fetch("/api/atlas/funding", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const answer = await res.json().catch(() => null);
  if (!res.ok || !answer) throw new Error(answer?.error ?? "Moving money isn't answering. Try again.");
  return answer as T;
}
type Priced = { via: "layerzero"; quotes: LzQuote[] } | { via: "relay"; quote: unknown };
const priced = (r: FundingRequest, signingChainId?: number) =>
  funding<Priced>({ direction: r.direction, user: r.user, usdt: r.usdt, asset: assetKey(r.asset), signingChainId });

/** What a top-up costs now, checked against what was asked. */
export async function priceTopUp(r: FundingRequest): Promise<TopUp> {
  const a = await priced(r);
  return a.via === "layerzero" ? lzTopUp(r, a.quotes) : checkTopUp(r, a.quote);
}
/** What a withdrawal pays now. `signingChainId` is the network the wallet will sign on. */
export async function priceWithdrawal(r: FundingRequest, signingChainId?: number): Promise<Withdrawal> {
  const a = await priced(r, signingChainId);
  return a.via === "layerzero" ? lzWithdrawal(r, a.quotes) : checkWithdrawal(r, a.quote);
}
/** Null while the answer isn't known; then the sentence to show, or "" when money can move. */
export function useFundingNotice(user: string | undefined): string | null {
  const { data } = useQuery({
    queryKey: ["atlas-funding", user?.toLowerCase()],
    enabled: !!user,
    refetchInterval: 60_000,
    queryFn: async () => {
      const res = await fetch(`/api/atlas/funding?user=${user}`);
      if (!res.ok) throw new Error("No answer");
      return (await res.json()) as { open: boolean; notice?: string };
    },
  });
  return data ? (data.open ? "" : (data.notice ?? "Top-ups and withdrawals are paused.")) : null;
}

/** Builds the routes in turn and returns the first that passes our checks. */
async function buildRoute<T>(user: string, routes: string[], check: (id: string, steps: unknown) => T): Promise<T> {
  let why: unknown = new Error("The price expired. Try again.");
  for (const id of routes.slice(0, 4)) {
    try {
      return check(id, await funding({ action: "steps", user, id }));
    } catch (e) {
      why = e;
    }
  }
  throw why;
}

async function readMove(user: string, m: Pick<Move, "via" | "requestId" | "tx">): Promise<{ state: RelayStatus; seen: boolean } | null> {
  try {
    if (m.via === "layerzero") return lzStatus(await funding({ action: "status", user, id: m.requestId, tx: m.tx }));
    const res = await fetch(`${RELAY_API}/intents/status/v3?requestId=${m.requestId}`);
    if (!res.ok) return null;
    const { status } = (await res.json()) as { status?: string };
    return { state: relayStatus(status), seen: status !== "waiting" };
  } catch {
    return null;
  }
}

function explain(e: unknown): string {
  const err = e as { code?: unknown; message?: string; shortMessage?: string };
  if (err?.code === 4001 || err?.code === "ACTION_REJECTED" || /reject|denied|cancel/i.test(err?.message ?? ""))
    return "You cancelled in your wallet.";
  return (err?.shortMessage ?? err?.message ?? "Something went wrong.").slice(0, 220);
}

/** `warn`: it went through, but part of what was asked did not. */
export type Outcome = { ok: true; text: string; warn?: boolean } | { ok: false; text: string };

const exitText = (e: Exits) =>
  `${[e.tp && `Take profit at ${e.tp}`, e.sl && `${e.tp ? "s" : "S"}top loss at ${e.sl}`].filter(Boolean).join(", ")}.`;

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
  const [note, setNoteState] = useState<ExitNote | null>(null);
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

  const saveNote = useCallback((wallet: string, n: ExitNote) => {
    try {
      localStorage.setItem(noteKey(wallet), JSON.stringify(n));
    } catch {
      /* Private mode: after a reload the user presses Check instead. */
    }
    if (live.current.address?.toLowerCase() === wallet.toLowerCase()) setNoteState(n);
  }, []);
  useEffect(() => setNoteState(address ? savedNote(address) : null), [address]);
  const { data: exitNonce } = useQuery({
    queryKey: ["atlas-exits", address?.toLowerCase()],
    enabled: !!address,
    refetchInterval: 20_000,
    queryFn: () => omsNonce(address!),
  });

  const refresh = useCallback(
    () =>
      Promise.all([
        queries.invalidateQueries({ queryKey: ["atlas-account"] }),
        queries.invalidateQueries({ queryKey: ["atlas-exits"] }),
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
      const r = await readMove(address, move);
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

  /** ATLAS's own key for closing positions by itself, allowed by the user the first time. */
  const allowClosing = async (wallet: string, a: Account): Promise<{ key: string; asked: boolean }> => {
    const read = () => atlas.call("atlas.getOmsDelegateKey", { accountAddress: wallet.toLowerCase() });
    const { omsDelegateKey, status } = await read();
    const key = ethers.computeAddress(omsDelegateKey).toLowerCase();
    const has = a.helpers.find((h) => h.address === key);
    const asked = !has || has.feeCapBps < Number(KALEIDO_PERP_FEE_BPS);
    if (asked)
      await command(
        wallet,
        a,
        "owner",
        bindInstructionKey({
          account: wallet,
          instructionKey: key,
          scope: "reduceOnly",
          builderFeeCapBps: { perp: KALEIDO_PERP_FEE_CAP_BPS, spot: "0" },
          statements: [],
          nonceMode: "increasing",
        }),
        "Allow ATLAS to close positions for you",
      );
    else if (status === "bound") return { key, asked };
    setStep("Turning on automatic closing…");
    for (let i = 0; i < 30; i++) {
      if ((await read().catch(() => null))?.status === "bound") return { key, asked };
      await sleep(1_000);
    }
    throw new Error(refusal({ code: -11111 }));
  };

  /** Sends one take-profit or stop-loss command. They have their own counter. */
  const advanced = async (wallet: string, c: EncodedCommand, label: string): Promise<{ parentOrderId: string; nonce: string }> => {
    const { signer, chainId: domainChainId } = signerFor(wallet);
    const slot = `${wallet.toLowerCase()}:exits`;
    const [read, serverNow] = await Promise.all([omsNonce(wallet), atlas.call("atlas.getTime", {})]);
    const known = used.current[slot] ?? BigInt(0);
    const value = (BigInt(read) > known ? BigInt(read) : known) + BigInt(1);
    const until = serverNow + 5 * 60_000;
    setStep(`${label} in your wallet`);
    const signed = await signAtlas(
      signer,
      buildAdvanced({
        atlasChainId: atlas.network.chainId,
        domainChainId,
        signer: wallet,
        nonce: { value, expiresAt: Math.floor(until / 1000) },
        command: c,
      }),
    );
    setStep("Sending to ATLAS…");
    const r = await sendCommand(atlas, wallet.toLowerCase(), signed, {
      until: until - (serverNow - Date.now()),
      onChecking: () => setStep("Checking with ATLAS what happened…"),
    });
    if (r.status === "refused") {
      if (r.error.code === 290) delete used.current[slot];
      throw new Error(refusal(r.error));
    }
    const said = r.status === "applied" && r.result && "parentOrderId" in r.result ? r.result : null;
    if (!said) throw new Error("ATLAS didn't confirm this, so it may or may not be set. Press Check to find out.");
    used.current[slot] = value;
    /* Only a note with nothing missing before this may count this one as seen. */
    const before = savedNote(wallet) ?? { nonce: "0", set: {} };
    if (BigInt(before.nonce) === value - BigInt(1)) saveNote(wallet, { ...before, nonce: String(value) });
    if (said.result !== "accepted") throw new Error(rejection(said.result.rejected));
    return { parentOrderId: said.parentOrderId ?? "", nonce: String(value) };
  };

  /** Writes down what is now set on a position, if our note is complete up to here. */
  const remember = (wallet: string, nonce: string, p: OpenPosition, key: string, parentOrderId: string, exits: Exits) => {
    const n = savedNote(wallet);
    if (!n || n.nonce !== nonce) return;
    const set = { ...n.set };
    if (exits.tp === undefined && exits.sl === undefined) delete set[p.marketId];
    else set[p.marketId] = { ...exits, parentOrderId, side: p.side, size: p.size, entry: p.entry, key };
    saveNote(wallet, { nonce, set });
  };

  /** A position that ended took its take profit and stop loss with it. */
  const forget = (wallet: string, marketId: number) => {
    const n = savedNote(wallet);
    if (!n?.set[marketId]) return;
    const set = { ...n.set };
    delete set[marketId];
    saveNote(wallet, { ...n, set });
  };

  const checkExits = (p: OpenPosition, exits: Exits, mark: number) => {
    const plan = planExits({ side: p.side, size: p.size, entry: p.entry ?? mark, liquidation: p.liquidation, mark, exits });
    if ("problem" in plan) throw new Error(plan.problem);
  };

  const createExits = async (wallet: string, p: OpenPosition, key: string, exits: Exits) => {
    const made = await advanced(
      wallet,
      createTpSl({
        account: wallet,
        market: marketFromId(p.marketId),
        clientOrderId: newClientOrderId(),
        mode: p.mode,
        exits,
        builderFee: viaKaleido(KALEIDO_PERP_FEE_BPS),
      }),
      `Approve your ${exits.tp && exits.sl ? "take profit and stop loss" : exits.tp ? "take profit" : "stop loss"}`,
    );
    remember(wallet, made.nonce, p, key, made.parentOrderId, exits);
  };

  /** Pays from the wallet and waits until ATLAS shows the money. */
  const topUp = async (wallet: string, before: Account, quoted: TopUp) => {
    let t = quoted;
    const label = `${t.payText} ${t.asset.symbol} from ${t.asset.chain}`;
    const signer = await goTo(wallet, t.asset);
    const token = new ethers.Contract(t.asset.address, ERC20, signer);
    const provider = providerForChain(t.asset.chainId);
    const gas = await provider?.getBalance(wallet).catch(() => null);
    if (gas === BigInt(0))
      throw new Error(`You need a little ${t.asset.gas} on ${t.asset.chain} for the network fee.`);
    if ((await token.balanceOf(wallet)) < t.pay)
      throw new Error(`There isn't enough ${t.asset.symbol} on ${t.asset.chain}.`);
    if (t.via === "layerzero") {
      setStep("Preparing the payment…");
      const ask: FundingRequest = { direction: "in", user: wallet, asset: t.asset, usdt: t.usdt };
      t = await buildRoute(wallet, t.routes ?? [], (id, steps) => lzDeposit(ask, quoted, id, steps));
    }
    const service = t.via === "layerzero" ? "LayerZero" : "Relay";
    const allowed: bigint = await token.allowance(wallet, t.to);
    if (allowed < t.pay) {
      /* USDT on Ethereum won't change an approval that isn't zero. */
      if (allowed > BigInt(0) && t.asset.chainId === 1 && t.asset.symbol === "USDT") {
        setStep("Reset the old USDT approval in your wallet");
        await (await token.approve(t.to, 0)).wait();
      }
      setStep(`Allow ${t.payText} ${t.asset.symbol} in your wallet`);
      const receipt = await (await token.approve(t.to, t.pay)).wait();
      if (receipt?.status === 0) throw new Error("The approval failed. Nothing was sent.");
    }
    setStep(`Approve sending ${label} in your wallet`);
    const tx = await signerFor(wallet).signer.sendTransaction({ to: t.to, data: t.data, value: 0 });
    const sent: Move = { via: t.via, requestId: t.requestId, tx: tx.hash, direction: "in", usdt: t.usdt, label, at: Date.now() };
    setMove(wallet, sent);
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
      const seen = await readMove(wallet, sent);
      if (seen?.state === "failed") {
        setMove(wallet, null);
        throw new Error(`${service} couldn't deliver this and is returning your ${t.asset.symbol} to your wallet.`);
      }
    }
    throw new Error("Your money is still on its way. It will show in your ATLAS balance when it lands, then you can open the position.");
  };

  /** One action at a time, always ending in a sentence about what happened. */
  const run = async (work: (wallet: string) => Promise<string | { text: string; warn: true }>): Promise<Outcome> => {
    if (busy.current) return { ok: false, text: "Finish the current step first." };
    const wallet = live.current.address;
    if (!wallet) return { ok: false, text: "Connect your wallet first." };
    busy.current = true;
    setStep("Checking…");
    try {
      const said = await work(wallet);
      return typeof said === "string" ? { ok: true, text: said } : { ok: true, ...said };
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
    /** Set right after a market order fills. */
    exits?: Exits;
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
      const exits = o.exits?.tp !== undefined || o.exits?.sl !== undefined ? o.exits : undefined;
      if (exits && shown.type !== "market") throw new Error("Set a take profit or stop loss once a limit order has filled.");
      const fits = (x: OpenPlan, quote: Quote) =>
        exits &&
        checkExits(
          { marketId: x.marketId, side: x.side, size: x.size, entry: x.entry, pnl: null, liquidation: x.liquidation, mode: "isolated", margin: null },
          exits,
          quote.mark,
        );
      const first = await freshQuote(shown.marketId);
      let p = plan(a, first);
      fits(p, first);

      /* A new user's wallet signs before any money moves. Only a plain wallet can,
         so nobody can pay into an ATLAS account they would be unable to open. */
      let enable: (() => Promise<void>) | null = null;
      let justOpened = false;
      if (needsEnabling(a)) {
        if (!o.terms) throw new Error("Accept ATLAS's terms first.");
        enable = await signEnable(wallet, a, o.terms);
        /* LayerZero only pays into an account its owner has already opened. */
        if (p.shortfall > 0 && o.quoted?.topUp.via === "layerzero") {
          await enable();
          a = await loadAccount(wallet);
          enable = null;
          justOpened = true;
        }
      }

      let moved = "";
      if (p.shortfall > 0) {
        if (!o.fund) throw new Error("There isn't enough in your wallet for this.");
        const usdt = Math.max(p.shortfall, MIN_MOVE).toFixed(2);
        if (Number(usdt) > Math.max(shown.shortfall, MIN_MOVE) * 1.02 + 0.05)
          throw new Error("The amount needed from your wallet changed. Check it and try again.");
        /* A price taken before the account existed can't be used for one that does. */
        const kept = !justOpened && o.quoted && o.quoted.topUp.usdt === usdt && Date.now() - o.quoted.at < 25_000;
        const ask: FundingRequest = { direction: "in", user: wallet, asset: o.fund, usdt };
        await topUp(wallet, a, kept ? o.quoted!.topUp : await priceTopUp(ask));
        moved = ` Your ${usdt} USDT is safe in your ATLAS balance.`;
      }
      try {
        await enable?.();
        /* Before the position opens, so it isn't left without its stop loss while the user signs this. */
        let closer: { key: string; asked: boolean } | null = null;
        if (exits) closer = await allowClosing(wallet, enable ? await loadAccount(wallet) : a);
        if (moved || enable || closer?.asked) {
          a = await loadAccount(wallet);
          const quote = await freshQuote(shown.marketId);
          const now = plan(a, quote);
          fits(now, quote);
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
          forget(wallet, p.marketId);
          const opened = `${dir} ${done.filledSize} ${market.baseAsset} opened at ${done.avgFillPrice}.`;
          if (!exits || !closer) return opened;
          try {
            const here = (x: Account) => x.positions.find((q) => q.marketId === p.marketId);
            const held = here(await settled(wallet, (x) => !here(x)));
            if (!held) throw new Error("ATLAS isn't showing the position yet.");
            checkExits(held, exits, (await freshQuote(p.marketId)).mark);
            await createExits(wallet, held, closer.key, exits);
            return `${opened} ${exitText(exits)}`;
          } catch (e) {
            return { text: `${opened} Your ${exits.sl ? "stop loss" : "take profit"} is NOT set: ${explain(e)} Set it on the position now.`, warn: true };
          }
        }
        return exits
          ? { text: "ATLAS accepted the order, but your take profit and stop loss aren't set yet. Set them on the position when it shows here.", warn: true }
          : "ATLAS accepted the order. It will show here in a moment.";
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
      forget(wallet, now.marketId);
      if (now.mode !== "isolated") return closed;
      try {
        const back = await moveBack(wallet, now.marketId, true);
        return back ? `${closed} ${back} USDT is back in your ATLAS balance.` : closed;
      } catch (e) {
        return `${closed} Its USDT hasn't moved back yet: ${explain(e)}`;
      }
    });

  /** Sets, changes or removes a position's take profit and stop loss. */
  const setExits = (position: OpenPosition, before: Extract<ExitState, { state: "set" }> | null, after: Exits, base: string) =>
    run(async (wallet) => {
      const a = await loadAccount(wallet);
      const now = a.positions.find((p) => p.marketId === position.marketId);
      if (!now || now.side !== position.side) throw new Error("This position has already changed. Check it again.");
      const { set, drop } = changes(before ?? {}, after);
      const adding = set.tp !== undefined || set.sl !== undefined;
      if (adding) checkExits(now, set, (await freshQuote(now.marketId)).mark);
      if (!before) {
        if (!adding) throw new Error("Enter a price first.");
        await createExits(wallet, now, (await allowClosing(wallet, a)).key, set);
        return `${base}: ${exitText(after)}`;
      }
      const id = before.parentOrderId;
      /* The new price first, so the position is never without the side being changed. */
      let held: Exits = { ...(before.tp ? { tp: before.tp } : {}), ...(before.sl ? { sl: before.sl } : {}) };
      if (adding) {
        const r = await advanced(wallet, updateTpSl({ account: wallet, parentOrderId: id, clientOrderId: newClientOrderId(), exits: set }), "Approve the new prices");
        held = { ...held, ...set };
        remember(wallet, r.nonce, now, before.key, id, held);
      }
      if (drop) {
        const r = await advanced(wallet, cancelTpSl({ account: wallet, parentOrderId: id, clientOrderId: newClientOrderId(), which: drop }), "Approve removing it");
        remember(wallet, r.nonce, now, before.key, id, after);
      }
      return after.tp || after.sl ? `${base}: ${exitText(after)}` : `${base} has no take profit or stop loss now.`;
    });

  /** Reads what is set from ATLAS itself, which only answers to the account's own signature. */
  const readExits = () =>
    run(async (wallet) => {
      const { signer, chainId: domainChainId } = signerFor(wallet);
      const [nonce, serverNow, a, helper] = await Promise.all([
        omsNonce(wallet),
        atlas.call("atlas.getTime", {}),
        loadAccount(wallet),
        atlas.call("atlas.getOmsDelegateKey", { accountAddress: wallet.toLowerCase() }),
      ]);
      const permit = buildReadPermit({ account: wallet, domainChainId, expiresAtMs: serverNow + 4 * 60_000 });
      setStep("Approve reading your orders in your wallet");
      const { domain, types, value } = permit.typed;
      const header = permit.seal(await signer.signTypedData({ ...domain, salt: ethers.getBytes(domain.salt) }, types, value));
      setStep("Checking with ATLAS…");
      const items: AdvancedOrder[] = [];
      for (let cursor: string | undefined; ; ) {
        const page = await atlas.call(
          "atlas.getAdvancedOrders",
          { accountAddress: wallet.toLowerCase(), strategies: ["tpSl"], state: "open", limit: 500, ...(cursor ? { cursor } : {}) },
          header,
        );
        items.push(...page.items);
        if (!page.nextCursor) break;
        cursor = page.nextCursor;
      }
      const n = noteFrom(nonce, items, a.positions, ethers.computeAddress(helper.omsDelegateKey).toLowerCase());
      saveNote(wallet, n);
      return Object.keys(n.set).length ? "Loaded from ATLAS." : "No take profit or stop loss is set.";
    });

  const exitsOf = (p: OpenPosition, a: Account): ExitState => exitsFor(note, exitNonce, p, a.helpers.map((h) => h.address));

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
      const { signer, chainId: signingChainId } = signerFor(wallet);
      const w = await priceWithdrawal(ask, signingChainId);
      if (Number(w.receiveText) < Number(shown.receiveText) * 0.995 - 0.02)
        throw new Error("The amount you'd receive changed. Check it and try again.");
      const label = `${w.receiveText} ${w.asset.symbol} to ${w.asset.chain}`;
      const m: Move = { via: w.via, requestId: w.requestId, direction: "out", usdt: w.usdt, label, at: Date.now() };
      if (w.via === "layerzero") {
        setStep("Preparing the withdrawal…");
        const nowSeconds = Math.floor((await atlas.call("atlas.getTime", {})) / 1000);
        const built = await buildRoute(wallet, w.routes ?? [], (id, steps) => ({ id, ...lzTransferOut(ask, id, steps, { signingChainId, nowSeconds }) }));
        m.requestId = built.id;
        setStep(`Approve withdrawing ${w.usdt} USDT in your wallet`);
        const { domain, types, value } = built.unsigned.typed;
        const raw = await signer.signTypedData({ ...domain, salt: ethers.getBytes(domain.salt) }, types, value);
        const signature = ethers.hexlify(atlasSignature(raw, built.unsigned.digest, wallet));
        /* Saved first: once it is handed over, a lost answer doesn't mean it wasn't sent. */
        setMove(wallet, m);
        setStep("Sending the withdrawal…");
        await funding({ action: "submit", user: wallet, id: built.id, signature });
        used.current[`${wallet.toLowerCase()}:owner`] = built.nonce;
      } else await command(
        wallet,
        a,
        "owner",
        transfer({ account: wallet, toAccount: w.toAccount, asset: 1, amount: w.usdt, memo: w.memo }),
        `Approve withdrawing ${w.usdt} USDT`,
      );
      setMove(wallet, m);
      setStep(`Sending ${label}…`);
      for (let i = 0; i < 30; i++) {
        const relay = await readMove(wallet, m);
        if (relay?.state === "done") {
          setMove(wallet, null);
          return `About ${label} is in your wallet.`;
        }
        if (relay?.state === "failed") {
          setMove(wallet, null);
          throw new Error(`${w.via === "layerzero" ? "LayerZero" : "Relay"} couldn't pay this out and is returning it to your ATLAS balance.`);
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
    exitsOf,
    readExits,
    setExits: noted("Take profit and stop loss", setExits),
    collect: noted("Perps margin returned", collect),
    withdraw: noted("ATLAS withdrawal", withdraw),
  };
}
