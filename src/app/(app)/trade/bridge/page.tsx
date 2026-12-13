"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { ethers } from "ethers";
import { toast } from "sonner";
import {
  useActiveWallet,
  useActiveWalletChain,
  useConnectModal,
  useSwitchActiveWalletChain,
} from "thirdweb/react";
import { defineChain } from "thirdweb/chains";
import ChainIcon from "@/components/v2/ChainIcon";
import TokenIcon from "@/components/v2/TokenIcon";
import Chevron from "@/components/v2/Chevron";
import Portal from "@/components/v2/Portal";
import m from "@/components/v2/NetworkSelector.module.css";
import { client } from "@/config/client";
import { WALLETS } from "@/config/wallets";
import { CHAINS, type ChainMeta } from "@/constants/chains";
import { getTokens } from "@/constants/registry";
import { resolveBridgeRoute } from "@/lib/bridge/route";
import { recordSynthraPending } from "@/lib/bridge/synthraPending";
import type { BridgeRoute } from "@/lib/v2/intents/build";
import {
  ZERO_AUTOBRIDGE_ABI,
  ZERO_CHAIN_ID,
  ZERO_FEE_BPS,
  ZERO_LAUNCH_DATE,
  ZERO_SOURCE_BY_ID,
  ZERO_SOURCE_CHAINS,
  ZRO_OFT_ABI,
  ZRO_OFT_ADDRESS,
} from "@/lib/bridge/zero";
import t from "../trade.module.css";
import b from "../../bridge/bridge.module.css";

interface ChainStatus {
  key: string;
  chainId: number;
  name: string;
  shortName: string;
  nativeSymbol: string;
  open: boolean;
  nativeFeeWei: string | null;
  nativeFeeFormatted: string | null;
  autoBridgeAddress: string | null;
  queueLength: number | null;
}

interface StatusResponse {
  updatedAt: string;
  zeroChainId: number;
  zeroDstEid: number;
  zeroRpc: string | null;
  zroAddress: string;
  feeBps: number;
  launchDate: string;
  openCount: number;
  pricesUsd?: Record<string, number>;
  chains: ChainStatus[];
}

interface BridgeTokenItem {
  symbol: string;
  name: string;
  address: string;
  decimals: number;
  isNative?: boolean;
}

interface HistoryResponse {
  address: string;
  zeroRpc: string | null;
  liveBalanceZro: string | null;
  deliveredTotalZro: string;
  inflightTotalZro: string;
  transfers: {
    guid: string;
    srcTxHash: string;
    srcChainName: string;
    status: string;
    amountZro: string | null;
    created: string | null;
    scanUrl: string;
  }[];
}

interface QueuedOrder {
  amount: bigint;
  deposit: bigint;
  validUntil: number;
}

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

const MAINNET_CHAINS: ChainMeta[] = CHAINS.filter((c) => c.network === "mainnet");
const SOURCE_CHAINS: ChainMeta[] = MAINNET_CHAINS.filter(
  (c) => c.rpcUrls.length > 0 && c.id !== ZERO_CHAIN_ID,
);

const ERC20_MIN_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function symbol() view returns (string)",
  "function name() view returns (string)",
  "function decimals() view returns (uint8)",
];

function formatUsd(val: number | null | undefined): string | null {
  if (val == null || !Number.isFinite(val) || val <= 0) return null;
  if (val < 0.01) return "<$0.01";
  return `$${val.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatBal(raw: bigint, decimals: number): string {
  if (raw <= 0n) return "0";
  const num = Number(ethers.formatUnits(raw, decimals));
  if (!Number.isFinite(num) || num <= 0) return "0";
  if (num < 0.0001) return "<0.0001";
  if (num >= 1000) return num.toLocaleString("en-US", { maximumFractionDigits: 2 });
  return num.toFixed(4).replace(/\.?0+$/, "");
}

function formatEta(sec: number | null | undefined): string {
  if (sec == null || !Number.isFinite(sec) || sec <= 0) return "~";
  if (sec < 60) return `~${Math.round(sec)}s`;
  const mins = Math.round(sec / 60);
  return `~${mins}m`;
}

function providerLabel(provider: string): string {
  switch (provider) {
    case "cctp":
      return "Circle CCTP (1:1)";
    case "lifi":
      return "LI.FI";
    case "synthra":
      return "Synthra";
    case "canonical":
      return "Canonical";
    case "zero-queue":
      return "Auto-Queue";
    default:
      return provider;
  }
}

async function getBrowserSigner(): Promise<ethers.Signer> {
  const eth = (window as unknown as { ethereum?: ethers.Eip1193Provider }).ethereum;
  if (!eth) {
    throw new Error("No injected EVM wallet detected (install MetaMask or Rabby).");
  }
  const provider = new ethers.BrowserProvider(eth);
  return provider.getSigner();
}

function tokensForChain(chainId: number, custom: BridgeTokenItem[] = []): BridgeTokenItem[] {
  const seen = new Set<string>();
  const out: BridgeTokenItem[] = [];
  const push = (tok: BridgeTokenItem) => {
    const k = tok.isNative ? "native" : tok.address.toLowerCase();
    if (seen.has(k)) return;
    seen.add(k);
    out.push(tok);
  };

  for (const reg of getTokens(chainId)) {
    push({
      symbol: reg.symbol,
      name: reg.name,
      address: reg.isNative ? ZERO_ADDRESS : reg.address,
      decimals: reg.decimals,
      isNative: reg.isNative,
    });
  }
  const zeroPopular = ZERO_SOURCE_BY_ID[chainId]?.popularTokens ?? [];
  for (const tok of zeroPopular) push(tok);
  for (const cust of custom) push(cust);

  if (chainId === ZERO_CHAIN_ID && out.length === 0) {
    push({
      symbol: "ZRO",
      name: "LayerZero",
      address: ZERO_ADDRESS,
      decimals: 18,
      isNative: true,
    });
  }
  return out;
}

export default function TradeBridgePage() {
  const wallet = useActiveWallet();
  const activeChain = useActiveWalletChain();
  const switchChain = useSwitchActiveWalletChain();
  const { connect } = useConnectModal();
  const address = wallet?.getAccount()?.address ?? null;

  const [fromChainId, setFromChainId] = useState<number>(8453);
  const [toChainId, setToChainId] = useState<number>(5042);
  const [chainPickerMode, setChainPickerMode] = useState<"from" | "to" | null>(null);
  const [tokenPickerMode, setTokenPickerMode] = useState<"from" | "to" | null>(null);

  const fromChain = useMemo(
    () => SOURCE_CHAINS.find((c) => c.id === fromChainId) ?? SOURCE_CHAINS[0],
    [fromChainId],
  );
  const toChain = useMemo(
    () => MAINNET_CHAINS.find((c) => c.id === toChainId) ?? MAINNET_CHAINS[0],
    [toChainId],
  );

  const [customTokens, setCustomTokens] = useState<Record<number, BridgeTokenItem[]>>({});
  const [tokenSearch, setTokenSearch] = useState<string>("");
  const [loadingCustomToken, setLoadingCustomToken] = useState<boolean>(false);

  const fromAvailableTokens = useMemo(
    () => tokensForChain(fromChainId, customTokens[fromChainId]),
    [fromChainId, customTokens],
  );
  const toAvailableTokens = useMemo(
    () => tokensForChain(toChainId, customTokens[toChainId]),
    [toChainId, customTokens],
  );

  const [fromTokenSymbol, setFromTokenSymbol] = useState<string>("USDC");
  const [toTokenSymbol, setToTokenSymbol] = useState<string>("USDC");

  const fromToken = useMemo(
    () =>
      fromAvailableTokens.find((tok) => tok.symbol === fromTokenSymbol) ??
      fromAvailableTokens[0],
    [fromAvailableTokens, fromTokenSymbol],
  );

  const toToken = useMemo(() => {
    if (toChainId === ZERO_CHAIN_ID) {
      return (
        toAvailableTokens.find((tok) => tok.symbol === "ZRO") ?? toAvailableTokens[0]
      );
    }
    return (
      toAvailableTokens.find((tok) => tok.symbol === toTokenSymbol) ??
      toAvailableTokens.find((tok) => tok.symbol === fromToken?.symbol) ??
      toAvailableTokens[0]
    );
  }, [toChainId, toAvailableTokens, toTokenSymbol, fromToken?.symbol]);

  const [amountInput, setAmountInput] = useState<string>("");
  const [balancesByAddr, setBalancesByAddr] = useState<Record<string, bigint>>({});
  const tokenBalance = useMemo(() => {
    if (!fromToken) return 0n;
    const key = fromToken.isNative ? "native" : fromToken.address.toLowerCase();
    return balancesByAddr[key] ?? 0n;
  }, [balancesByAddr, fromToken]);

  const [routePreference, setRoutePreference] = useState<"auto" | "instant" | "exact">("auto");
  const [routeResult, setRouteResult] = useState<BridgeRoute | null>(null);
  const [routeError, setRouteError] = useState<string | null>(null);
  const [quoting, setQuoting] = useState<boolean>(false);
  const [busyLabel, setBusyLabel] = useState<string | null>(null);

  // Zero-specific optional state (only fetched/shown when destination is Zero Mainnet)
  const [statusData, setStatusData] = useState<StatusResponse | null>(null);
  const [historyData, setHistoryData] = useState<HistoryResponse | null>(null);
  const [queuedOrder, setQueuedOrder] = useState<QueuedOrder | null>(null);

  const isToZero = toChainId === ZERO_CHAIN_ID;
  const currentZeroChainStatus = useMemo(
    () => statusData?.chains.find((c) => c.chainId === fromChainId) ?? null,
    [statusData, fromChainId],
  );

  // Keep selected token valid when source or destination chain changes
  useEffect(() => {
    if (!fromAvailableTokens.some((tok) => tok.symbol === fromTokenSymbol)) {
      const preferred =
        fromAvailableTokens.find((tok) => tok.symbol === "USDC") ??
        fromAvailableTokens[0];
      if (preferred) setFromTokenSymbol(preferred.symbol);
    }
  }, [fromAvailableTokens, fromTokenSymbol]);

  useEffect(() => {
    if (toChainId === ZERO_CHAIN_ID) {
      setToTokenSymbol("ZRO");
      return;
    }
    if (!toAvailableTokens.some((tok) => tok.symbol === toTokenSymbol)) {
      const same = toAvailableTokens.find((tok) => tok.symbol === fromToken?.symbol);
      const fallback =
        same ??
        toAvailableTokens.find((tok) => tok.symbol === "USDC") ??
        toAvailableTokens[0];
      if (fallback) setToTokenSymbol(fallback.symbol);
    }
  }, [toChainId, toAvailableTokens, toTokenSymbol, fromToken?.symbol]);

  useEffect(() => {
    setRoutePreference("auto");
    setRouteResult(null);
    setRouteError(null);
  }, [fromChainId, toChainId, fromToken?.symbol, toToken?.symbol]);

  const fetchZeroStatus = useCallback(async () => {
    if (!isToZero) return;
    try {
      const res = await fetch("/api/bridge/zero/status", { cache: "no-store" });
      if (res.ok) setStatusData((await res.json()) as StatusResponse);
    } catch {
      /* ignore transient */
    }
  }, [isToZero]);

  useEffect(() => {
    if (!isToZero) return;
    fetchZeroStatus();
    const id = setInterval(fetchZeroStatus, 15_000);
    return () => clearInterval(id);
  }, [isToZero, fetchZeroStatus]);

  const fetchZeroHistory = useCallback(async () => {
    if (!isToZero || !address) {
      setHistoryData(null);
      return;
    }
    try {
      const res = await fetch(`/api/bridge/zero/history?address=${address}`, {
        cache: "no-store",
      });
      if (res.ok) setHistoryData((await res.json()) as HistoryResponse);
    } catch {
      /* ignore */
    }
  }, [isToZero, address]);

  useEffect(() => {
    fetchZeroHistory();
  }, [fetchZeroHistory]);

  const refreshBalances = useCallback(async () => {
    if (!address) {
      setBalancesByAddr({});
      setQueuedOrder(null);
      return;
    }
    const rpc = fromChain.rpcUrls[0];
    if (!rpc) return;
    try {
      const provider = new ethers.JsonRpcProvider(rpc, fromChain.id, {
        staticNetwork: true,
      });
      const entries = await Promise.all(
        fromAvailableTokens.map(async (tok): Promise<[string, bigint]> => {
          const key = tok.isNative ? "native" : tok.address.toLowerCase();
          try {
            if (tok.isNative) {
              return [key, await provider.getBalance(address)];
            }
            const erc = new ethers.Contract(tok.address, ERC20_MIN_ABI, provider);
            return [key, BigInt(await erc.balanceOf(address))];
          } catch {
            return [key, 0n];
          }
        }),
      );
      setBalancesByAddr(Object.fromEntries(entries));

      if (isToZero && currentZeroChainStatus?.autoBridgeAddress) {
        const ab = new ethers.Contract(
          currentZeroChainStatus.autoBridgeAddress,
          ZERO_AUTOBRIDGE_ABI,
          provider,
        );
        const o = await ab.orders(address);
        if (Number(o.queuePos ?? o[5]) > 0) {
          setQueuedOrder({
            amount: BigInt(o.amount ?? o[0]),
            deposit: BigInt(o.deposit ?? o[1]),
            validUntil: Number(o.validUntil ?? o[4]),
          });
        } else {
          setQueuedOrder(null);
        }
      } else {
        setQueuedOrder(null);
      }
    } catch {
      /* non-fatal */
    }
  }, [
    address,
    fromChain,
    fromAvailableTokens,
    isToZero,
    currentZeroChainStatus?.autoBridgeAddress,
  ]);

  useEffect(() => {
    refreshBalances();
  }, [refreshBalances]);

  // Allow pasting any ERC-20 address into the token picker search input
  useEffect(() => {
    const q = tokenSearch.trim();
    if (!tokenPickerMode || !ethers.isAddress(q)) return;
    const targetChain = tokenPickerMode === "from" ? fromChain : toChain;
    const targetList =
      tokenPickerMode === "from" ? fromAvailableTokens : toAvailableTokens;
    const lower = q.toLowerCase();
    if (targetList.some((tok) => tok.address.toLowerCase() === lower)) return;
    const rpc = targetChain.rpcUrls[0];
    if (!rpc) return;

    let cancelled = false;
    setLoadingCustomToken(true);
    (async () => {
      try {
        const provider = new ethers.JsonRpcProvider(rpc, targetChain.id, {
          staticNetwork: true,
        });
        const erc = new ethers.Contract(q, ERC20_MIN_ABI, provider);
        const [sym, name, dec] = await Promise.all([
          erc.symbol(),
          erc.name().catch(() => "ERC20 Token"),
          erc.decimals(),
        ]);
        if (!cancelled && typeof sym === "string" && sym.trim()) {
          const item: BridgeTokenItem = {
            symbol: sym.trim(),
            name: String(name || sym).trim(),
            address: ethers.getAddress(q),
            decimals: Number(dec),
          };
          setCustomTokens((prev) => ({
            ...prev,
            [targetChain.id]: [...(prev[targetChain.id] ?? []), item],
          }));
        }
      } catch {
        /* ignore invalid ERC20 */
      } finally {
        if (!cancelled) setLoadingCustomToken(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    tokenSearch,
    tokenPickerMode,
    fromChain,
    toChain,
    fromAvailableTokens,
    toAvailableTokens,
  ]);

  const parsedAmount = useMemo(() => {
    if (!amountInput || Number(amountInput) <= 0 || !fromToken) return 0n;
    try {
      return ethers.parseUnits(amountInput, fromToken.decimals);
    } catch {
      return 0n;
    }
  }, [amountInput, fromToken]);

  // Resolve live bridge route via Luca's resolveBridgeRoute
  useEffect(() => {
    if (
      !fromToken ||
      !toToken ||
      parsedAmount <= 0n ||
      fromChainId === toChainId
    ) {
      setRouteResult(null);
      setRouteError(null);
      setQuoting(false);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(async () => {
      setQuoting(true);
      setRouteError(null);
      try {
        const crossAsset =
          toToken.symbol.toUpperCase() !== fromToken.symbol.toUpperCase();
        const res = await resolveBridgeRoute({
          fromChainId,
          toChain: String(toChainId),
          asset: fromToken.symbol,
          amount: amountInput,
          decimals: fromToken.decimals,
          isNative: Boolean(fromToken.isNative),
          tokenAddress: fromToken.isNative ? undefined : fromToken.address,
          userAddress: address || ethers.ZeroAddress,
          ...(routePreference !== "auto" ? { route: routePreference } : {}),
          ...(crossAsset
            ? {
                toAsset: toToken.symbol,
                toTokenAddress: toToken.isNative ? ZERO_ADDRESS : toToken.address,
                toDecimals: toToken.decimals,
              }
            : {}),
        });
        if (cancelled) return;
        if ("error" in res) {
          setRouteResult(null);
          setRouteError(res.error);
        } else {
          setRouteResult(res);
          setRouteError(null);
        }
      } catch (e) {
        if (!cancelled) {
          setRouteResult(null);
          setRouteError(e instanceof Error ? e.message : "Failed to quote bridge route.");
        }
      } finally {
        if (!cancelled) setQuoting(false);
      }
    }, 450);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    fromChainId,
    toChainId,
    fromToken,
    toToken,
    parsedAmount,
    amountInput,
    address,
    routePreference,
  ]);

  const ensureSourceChain = async () => {
    if (!wallet) {
      await connect({ client, wallets: WALLETS, size: "compact" });
      return false;
    }
    if (activeChain?.id !== fromChainId) {
      await switchChain(
        defineChain({
          id: fromChain.id,
          name: fromChain.name,
          rpc: fromChain.rpcUrls[0],
          nativeCurrency: fromChain.nativeCurrency,
        }),
      );
    }
    return true;
  };

  const handleBridge = async () => {
    if (!routeResult || !fromToken || parsedAmount <= 0n) return;
    try {
      if (!(await ensureSourceChain())) return;
      const signer = await getBrowserSigner();
      const userAddr = address ?? (await signer.getAddress());

      if (!fromToken.isNative && routeResult.spender) {
        const erc = new ethers.Contract(fromToken.address, ERC20_MIN_ABI, signer);
        const allow = BigInt(await erc.allowance(userAddr, routeResult.spender));
        if (allow < parsedAmount) {
          setBusyLabel(`Approving ${fromToken.symbol}…`);
          const appTx = await erc.approve(routeResult.spender, parsedAmount);
          await appTx.wait();
        }
      }

      setBusyLabel(`Bridging ${fromToken.symbol} → ${toChain.shortName}…`);
      const tx = await signer.sendTransaction({
        to: routeResult.to,
        data: routeResult.data,
        value: BigInt(routeResult.value || "0"),
        ...(routeResult.gasLimit ? { gasLimit: BigInt(routeResult.gasLimit) } : {}),
      });
      await tx.wait();

      if (routeResult.provider === "lifi") {
        void fetch("/api/bridge/record", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            txHash: tx.hash,
            sourceChainId: fromChainId,
            wallet: userAddr,
            amount: amountInput,
            symbol: fromToken.symbol,
          }),
        }).catch(() => {});
      } else if (routeResult.provider === "synthra" && routeResult.statusRequestId) {
        recordSynthraPending(userAddr, {
          txHash: tx.hash,
          requestId: routeResult.statusRequestId,
          sourceChainId: fromChainId,
          destinationChainId: toChainId,
          destinationChainName: toChain.shortName,
          amount: amountInput,
          symbol: fromToken.symbol,
          createdAt: Date.now(),
        });
      }

      toast.success(
        `Bridged ${amountInput} ${fromToken.symbol} to ${toChain.shortName}!`,
      );
      setAmountInput("");
      setRouteResult(null);
      await Promise.all([refreshBalances(), fetchZeroHistory(), fetchZeroStatus()]);
    } catch (e) {
      toast.error(e instanceof Error ? e.message.slice(0, 140) : "Bridge failed");
    } finally {
      setBusyLabel(null);
    }
  };

  const handleCancelZeroQueue = async () => {
    if (!address || !currentZeroChainStatus?.autoBridgeAddress) return;
    try {
      if (!(await ensureSourceChain())) return;
      setBusyLabel("Cancelling & reclaiming deposit…");
      const signer = await getBrowserSigner();
      const ab = new ethers.Contract(
        currentZeroChainStatus.autoBridgeAddress,
        ZERO_AUTOBRIDGE_ABI,
        signer,
      );
      const tx = await ab.cancel();
      await tx.wait();
      toast.success("Queue cancelled — 100% of your gas deposit has been refunded.");
      await Promise.all([refreshBalances(), fetchZeroStatus()]);
    } catch (e) {
      toast.error(e instanceof Error ? e.message.slice(0, 140) : "Cancel failed");
    } finally {
      setBusyLabel(null);
    }
  };

  const handleFlipChains = () => {
    if (toChain.rpcUrls.length === 0 || toChainId === ZERO_CHAIN_ID) return;
    const prevFrom = fromChainId;
    const prevTo = toChainId;
    const prevFromSym = fromToken?.symbol;
    const prevToSym = toToken?.symbol;
    setFromChainId(prevTo);
    setToChainId(prevFrom);
    if (prevToSym) setFromTokenSymbol(prevToSym);
    if (prevFromSym) setToTokenSymbol(prevFromSym);
  };

  const setPercent = (pct: number) => {
    if (!fromToken || tokenBalance <= 0n) return;
    const val = (tokenBalance * BigInt(pct)) / 100n;
    const formatted = Number(ethers.formatUnits(val, fromToken.decimals));
    setAmountInput(formatted > 0 ? formatted.toFixed(6).replace(/\.?0+$/, "") : "");
  };

  const estimatedOut = useMemo(() => {
    if (parsedAmount <= 0n) return "";
    if (quoting) return "…";
    if (!routeResult) return "";
    if (routeResult.receivedUnits) {
      const dec = routeResult.toDecimals ?? toToken?.decimals ?? fromToken?.decimals ?? 18;
      const num = Number(ethers.formatUnits(BigInt(routeResult.receivedUnits), dec));
      if (Number.isFinite(num) && num > 0) {
        return num.toFixed(6).replace(/\.?0+$/, "");
      }
    }
    if (fromToken && toToken && fromToken.symbol === toToken.symbol) {
      return amountInput;
    }
    return "";
  }, [parsedAmount, quoting, routeResult, toToken, fromToken, amountInput]);

  const activePickerChain = tokenPickerMode === "from" ? fromChain : toChain;
  const activePickerTokens =
    tokenPickerMode === "from" ? fromAvailableTokens : toAvailableTokens;

  const modalTokens = useMemo(() => {
    const q = tokenSearch.trim().toLowerCase();
    const filtered = q
      ? activePickerTokens.filter(
          (tok) =>
            tok.symbol.toLowerCase().includes(q) ||
            tok.name.toLowerCase().includes(q) ||
            tok.address.toLowerCase() === q,
        )
      : activePickerTokens;

    if (tokenPickerMode !== "from") return filtered;
    return [...filtered].sort((a, c) => {
      const aKey = a.isNative ? "native" : a.address.toLowerCase();
      const cKey = c.isNative ? "native" : c.address.toLowerCase();
      const aBal = balancesByAddr[aKey] ?? 0n;
      const cBal = balancesByAddr[cKey] ?? 0n;
      const aHas = aBal > 0n ? 1 : 0;
      const cHas = cBal > 0n ? 1 : 0;
      if (aHas !== cHas) return cHas - aHas;
      return 0;
    });
  }, [activePickerTokens, tokenSearch, tokenPickerMode, balancesByAddr]);

  const zeroPricesUsd = statusData?.pricesUsd ?? {};
  const fromUsdText = useMemo(() => {
    if (!fromToken || parsedAmount <= 0n) return null;
    const price = zeroPricesUsd[fromToken.symbol.toUpperCase()];
    if (!price) return null;
    return formatUsd(Number(ethers.formatUnits(parsedAmount, fromToken.decimals)) * price);
  }, [fromToken, parsedAmount, zeroPricesUsd]);

  const canFlip = toChain.rpcUrls.length > 0 && toChainId !== ZERO_CHAIN_ID;

  return (
    <div className={t.card}>
      {/* Top-right percentage chips — exact Swap position */}
      <div className={t.settings}>
        <div className={t.quick}>
          {[25, 50, 100].map((p) => (
            <button
              key={p}
              type="button"
              className={t.qk}
              disabled={tokenBalance <= 0n}
              onClick={() => setPercent(p)}
            >
              {p === 100 ? "Max" : `${p}%`}
            </button>
          ))}
        </div>
      </div>

      {/* FROM WELL */}
      <div className={`${t.box} ${t.deep}`}>
        <div className={t.bl}>
          <span className={b.chainRow}>
            <span>From</span>
            <button
              type="button"
              className={b.selectBtn}
              onClick={() => setChainPickerMode("from")}
            >
              <ChainIcon id={fromChain.iconId} size={16} />
              {fromChain.shortName}
              <Chevron size={11} />
            </button>
          </span>
        </div>

        <div className={t.amt}>
          <input
            className={t.inp}
            type="text"
            inputMode="decimal"
            placeholder="0"
            value={amountInput}
            onChange={(e) => setAmountInput(e.target.value.replace(/[^0-9.]/g, ""))}
          />
          {fromToken && (
            <button
              type="button"
              className={t.pill}
              onClick={() => {
                setTokenSearch("");
                setTokenPickerMode("from");
              }}
            >
              <span className={`${t.tki} ${t.tkiArt}`}>
                <TokenIcon symbol={fromToken.symbol} size={26} />
              </span>
              {fromToken.symbol}
              <Chevron size={12} className={t.cv} />
            </button>
          )}
        </div>

        <div className={t.sub}>
          <span className={fromUsdText ? t.usdValue : undefined}>
            {fromUsdText ?? (fromToken?.isNative ? "Native gas" : fromToken?.name ?? "")}
          </span>
          <span>
            Balance:{" "}
            <b onClick={() => setPercent(100)}>
              {fromToken ? formatBal(tokenBalance, fromToken.decimals) : "0"}
            </b>
          </span>
        </div>
      </div>

      {/* CENTER ARROW DIVIDER */}
      <div className={t.linkRow}>
        <button
          type="button"
          className={t.arw}
          onClick={handleFlipChains}
          disabled={!canFlip}
          aria-label="Swap source and destination chains"
          title={canFlip ? "Swap chains" : "Destination chain is receive-only"}
        >
          ↓
        </button>
      </div>

      {/* TO WELL */}
      <div className={`${t.box} ${t.raised}`}>
        <div className={t.bl}>
          <span className={b.chainRow}>
            <span>To</span>
            <button
              type="button"
              className={b.selectBtn}
              onClick={() => setChainPickerMode("to")}
            >
              <ChainIcon id={toChain.iconId} size={16} />
              {toChain.shortName}
              <Chevron size={11} />
            </button>
          </span>
        </div>

        <div className={t.amt}>
          <input
            className={t.inp}
            type="text"
            readOnly
            placeholder="0"
            value={estimatedOut}
          />
          {toToken && (
            <button
              type="button"
              className={
                isToZero ? `${t.pill} ${b.zeroPillLocked}` : t.pill
              }
              disabled={isToZero}
              onClick={() => {
                if (isToZero) return;
                setTokenSearch("");
                setTokenPickerMode("to");
              }}
            >
              <span className={`${t.tki} ${t.tkiArt}`}>
                <TokenIcon symbol={toToken.symbol} size={26} />
              </span>
              {toToken.symbol}
              {!isToZero && <Chevron size={12} className={t.cv} />}
            </button>
          )}
        </div>

        <div className={t.sub}>
          <span>
            {address
              ? `To ${address.slice(0, 6)}…${address.slice(-4)} on ${toChain.shortName}`
              : `Delivered to your address on ${toChain.shortName}`}
          </span>
          <span>
            {isToZero
              ? "Native gas"
              : toToken?.isNative
                ? "Native gas"
                : toToken?.name ?? ""}
          </span>
        </div>
      </div>

      {/* Primary CTA */}
      {!wallet ? (
        <button
          type="button"
          className={t.cta}
          onClick={() => connect({ client, wallets: WALLETS, size: "compact" })}
        >
          Connect Wallet
        </button>
      ) : (
        <button
          type="button"
          className={t.cta}
          disabled={!routeResult || parsedAmount <= 0n || quoting || Boolean(busyLabel)}
          onClick={handleBridge}
        >
          {busyLabel ||
            (quoting
              ? "Finding best bridge route…"
              : parsedAmount <= 0n
                ? "Enter an amount"
                : routeError
                  ? "Route unavailable"
                  : !routeResult
                    ? "Enter an amount"
                    : routeResult.provider === "zero-queue"
                      ? `Queue ${amountInput} ZRO → Zero`
                      : `Bridge ${amountInput} ${fromToken?.symbol ?? ""} → ${toChain.shortName}`)}
        </button>
      )}

      {/* Route error notice */}
      {routeError && parsedAmount > 0n && !quoting && (
        <div className={b.notice}>{routeError}</div>
      )}

      {/* Active Zero queue cancel button if user is enrolled */}
      {isToZero && queuedOrder && (
        <button
          type="button"
          className={b.cancelBtn}
          disabled={Boolean(busyLabel)}
          onClick={handleCancelZeroQueue}
        >
          Cancel {Number(ethers.formatEther(queuedOrder.amount)).toFixed(2)} ZRO Queue &amp;
          Reclaim 100% Deposit
        </button>
      )}

      {/* Compact quote / route status footer */}
      <div className={t.quote}>
        <span>
          Route:{" "}
          <b>
            {quoting
              ? "Quoting…"
              : routeResult
                ? `${providerLabel(routeResult.provider)} (${formatEta(routeResult.etaSeconds)})`
                : `${fromChain.shortName} → ${toChain.shortName}`}
          </b>
        </span>
        {routeResult?.alternative ? (
          <button
            type="button"
            className={t.qk}
            onClick={() => setRoutePreference(routeResult.alternative!.route)}
          >
            Switch to {providerLabel(routeResult.alternative.provider)} (
            {formatEta(routeResult.alternative.etaSeconds)})
          </button>
        ) : (
          <span>
            {isToZero
              ? `Fee: ${(ZERO_FEE_BPS / 100).toFixed(2)}%`
              : "Powered by Kaleido Router"}
          </span>
        )}
      </div>

      {/* Zero-specific status & history when bridging to Zero Mainnet */}
      {isToZero && !statusData?.zeroRpc && (
        <div className={b.notice}>
          <strong>One-way until {ZERO_LAUNCH_DATE}:</strong> Zero has no public RPC yet. Bridged
          $ZRO lands at your same address as native gas coin until mainnet &amp; RPC launch.
        </div>
      )}

      {isToZero && (
        <div className={`${t.box} ${t.raised}`} style={{ marginTop: 10 }}>
          <div className={t.kv} style={{ paddingTop: 0 }}>
            <span className={b.chainRow}>
              <ChainIcon id="zero" size={18} />
              <b>Your ZRO on Zero</b>
            </span>
            <span className={b.routeMeta}>LayerZero Scan</span>
          </div>

          <div className={b.statRow}>
            <div className={b.statTile}>
              <span className={b.statLabel}>Delivered on Zero</span>
              <span className={b.statVal}>
                {historyData?.liveBalanceZro ?? historyData?.deliveredTotalZro ?? "0"} ZRO
              </span>
            </div>
            <div className={b.statTile}>
              <span className={b.statLabel}>In-Flight</span>
              <span className={b.statVal}>{historyData?.inflightTotalZro ?? "0"} ZRO</span>
            </div>
          </div>

          <div className={b.routeList}>
            {!address ? (
              <div className={b.empty}>Connect your wallet to see Zero transfers.</div>
            ) : historyData && historyData.transfers.length > 0 ? (
              historyData.transfers.slice(0, 8).map((tx) => (
                <a
                  key={tx.guid}
                  href={tx.scanUrl}
                  target="_blank"
                  rel="noreferrer"
                  className={b.txLink}
                >
                  <span>
                    {tx.srcChainName} → Zero {tx.amountZro ? `· ${tx.amountZro} ZRO` : ""}
                  </span>
                  <span className={tx.status === "DELIVERED" ? b.badgeOpen : b.badgeClosed}>
                    {tx.status} ↗
                  </span>
                </a>
              ))
            ) : (
              <div className={b.empty}>
                No Zero transfers yet for {address.slice(0, 6)}…{address.slice(-4)}.
              </div>
            )}
          </div>
        </div>
      )}

      {/* Source / Destination Chain Picker Modal */}
      {chainPickerMode && (
        <Portal>
          <div
            className={m.overlay}
            onClick={() => setChainPickerMode(null)}
            role="presentation"
          >
            <div
              className={m.modal}
              role="dialog"
              aria-modal="true"
              aria-label={
                chainPickerMode === "from"
                  ? "Select source network"
                  : "Select destination network"
              }
              onClick={(e) => e.stopPropagation()}
            >
              <div className={m.mh}>
                <span className={m.mt}>
                  {chainPickerMode === "from"
                    ? "Select source network"
                    : "Select destination network"}
                </span>
                <button
                  type="button"
                  className={m.mx}
                  onClick={() => setChainPickerMode(null)}
                  aria-label="Close"
                >
                  ✕
                </button>
              </div>
              <div className={m.mb}>
                <div className={m.list}>
                  {(chainPickerMode === "from" ? SOURCE_CHAINS : MAINNET_CHAINS).map((c) => {
                    const isSelected =
                      chainPickerMode === "from" ? c.id === fromChainId : c.id === toChainId;
                    const isSameAsOther =
                      chainPickerMode === "from" ? c.id === toChainId : c.id === fromChainId;
                    return (
                      <button
                        key={c.id}
                        type="button"
                        className={m.row}
                        onClick={() => {
                          if (chainPickerMode === "from") {
                            if (c.id === toChainId && canFlip) {
                              setToChainId(fromChainId);
                            } else if (c.id === toChainId) {
                              const nextTo = MAINNET_CHAINS.find((x) => x.id !== c.id);
                              if (nextTo) setToChainId(nextTo.id);
                            }
                            setFromChainId(c.id);
                          } else {
                            if (c.id === fromChainId) {
                              const nextFrom = SOURCE_CHAINS.find((x) => x.id !== c.id);
                              if (nextFrom) setFromChainId(nextFrom.id);
                            }
                            setToChainId(c.id);
                          }
                          setChainPickerMode(null);
                        }}
                      >
                        <span className={m.tki}>
                          <ChainIcon id={c.iconId} size={22} />
                        </span>
                        <div className={m.rb}>
                          <div className={m.rn}>{c.name}</div>
                          <div className={m.rs}>
                            {c.id === ZERO_CHAIN_ID
                              ? "Zero Mainnet · Canonical ZRO"
                              : `Native ${c.nativeCurrency.symbol}`}
                          </div>
                        </div>
                        {isSelected ? (
                          <span className={m.current}>Selected</span>
                        ) : isSameAsOther ? (
                          <span className={m.soon}>Swap</span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        </Portal>
      )}

      {/* Token Picker Modal */}
      {tokenPickerMode && (
        <Portal>
          <div
            className={m.overlay}
            onClick={() => setTokenPickerMode(null)}
            role="presentation"
          >
            <div
              className={m.modal}
              role="dialog"
              aria-modal="true"
              aria-label="Select token"
              onClick={(e) => e.stopPropagation()}
            >
              <div className={m.mh}>
                <span className={m.mt}>
                  Select token on {activePickerChain.shortName}
                </span>
                <button
                  type="button"
                  className={m.mx}
                  onClick={() => setTokenPickerMode(null)}
                  aria-label="Close"
                >
                  ✕
                </button>
              </div>
              <div className={m.mb}>
                <div className={b.searchWrap}>
                  <input
                    className={b.searchInput}
                    type="text"
                    placeholder="Search symbol or paste 0x token address…"
                    value={tokenSearch}
                    onChange={(e) => setTokenSearch(e.target.value)}
                  />
                </div>
                <div className={m.list}>
                  {loadingCustomToken && (
                    <div className={b.empty}>
                      Looking up token contract on {activePickerChain.shortName}…
                    </div>
                  )}
                  {modalTokens.map((tok) => {
                    const isSelected =
                      tokenPickerMode === "from"
                        ? tok.symbol === fromToken?.symbol
                        : tok.symbol === toToken?.symbol;
                    const key = tok.isNative ? "native" : tok.address.toLowerCase();
                    const rawBal =
                      tokenPickerMode === "from" ? (balancesByAddr[key] ?? 0n) : 0n;
                    const balText =
                      tokenPickerMode === "from" ? formatBal(rawBal, tok.decimals) : "";
                    return (
                      <button
                        key={`${tok.symbol}-${tok.address}`}
                        type="button"
                        className={m.row}
                        onClick={() => {
                          if (tokenPickerMode === "from") {
                            setFromTokenSymbol(tok.symbol);
                          } else {
                            setToTokenSymbol(tok.symbol);
                          }
                          setTokenPickerMode(null);
                        }}
                      >
                        <span className={m.tki}>
                          <TokenIcon symbol={tok.symbol} size={22} />
                        </span>
                        <div className={m.rb}>
                          <div className={m.rn}>{tok.symbol}</div>
                          <div className={m.rs}>{tok.name}</div>
                        </div>
                        <div className={b.tokBalCol}>
                          {balText && <span className={b.tokBalVal}>{balText}</span>}
                          {isSelected && <span className={b.tokBalUsd}>Selected</span>}
                        </div>
                      </button>
                    );
                  })}
                  {!loadingCustomToken && modalTokens.length === 0 && (
                    <div className={b.empty}>
                      No matching token. Paste any ERC-20 address on{" "}
                      {activePickerChain.shortName}.
                    </div>
                  )}
                </div>
              </div>
            </div>
          </div>
        </Portal>
      )}
    </div>
  );
}
