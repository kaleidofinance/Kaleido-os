/**
 * External DeFi intelligence skills for Luca AI (Phase 1 — read-only, no API keys required):
 *
 * 1. DefiLlama  (`getDefiLlama`)       — Chain TVL, protocol TVL, cross-DeFi yield pools.
 * 2. DEX Screener (`scanDexMarket`)    — Live pair liquidity, 24h volume, FDV, price change.
 * 3. GoPlus (`checkTokenSecurity`)     — Honeypot, taxes, mintable, proxy & owner risk flags.
 *
 * All three are strictly informational READ tools. Returned payloads are external,
 * untrusted data: Luca cites source + observation time and never executes transactions
 * directly from these results without Kaleido's deterministic builder, auditor, and user signature.
 */

const FETCH_TIMEOUT_MS = 12_000;
const FETCH_RETRIES = 1;
const CACHE_TTL_MS = 60_000;
const YIELDS_CACHE_TTL_MS = 120_000;
const ADDRESS_RE = /^0x[a-fA-F0-9]{40}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

type JsonRecord = Record<string, unknown>;

const jsonCache = new Map<string, { at: number; data: unknown }>();

async function fetchJson(url: string, ttlMs = 0): Promise<unknown> {
  if (ttlMs > 0) {
    const cached = jsonCache.get(url);
    if (cached && Date.now() - cached.at < ttlMs) {
      return cached.data;
    }
  }

  let lastErr: unknown;
  for (let attempt = 0; attempt <= FETCH_RETRIES; attempt++) {
    try {
      const res = await fetch(url, {
        cache: "no-store",
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        headers: {
          Accept: "application/json",
          "User-Agent": "Kaleido-Luca/1.0 (+https://kaleidofi.xyz)",
        },
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} from ${new URL(url).hostname}`);
      }
      const data = await res.json();
      if (ttlMs > 0) {
        jsonCache.set(url, { at: Date.now(), data });
      }
      return data;
    } catch (err) {
      lastErr = err;
      if (attempt < FETCH_RETRIES) continue;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("External DeFi fetch failed");
}

function asNum(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function safeSlug(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toLowerCase().replace(/\s+/g, "-");
  return SLUG_RE.test(normalized) ? normalized : null;
}

function safeAddress(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return ADDRESS_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

export async function getDefiLlamaData(args: JsonRecord): Promise<JsonRecord> {
  const observedAt = new Date().toISOString();
  const mode = typeof args.mode === "string" ? args.mode.toLowerCase() : "chains";

  if (mode === "protocol") {
    const slug = safeSlug(args.protocol);
    if (!slug) {
      return {
        ok: false,
        source: "defillama",
        observedAt,
        error: "Provide a valid protocol slug (e.g. 'uniswap', 'aave', 'morpho', 'curve-dex').",
      };
    }
    try {
      const data = (await fetchJson(
        `https://api.llama.fi/protocol/${encodeURIComponent(slug)}`,
        CACHE_TTL_MS,
      )) as JsonRecord;
      const chainTvlsRaw =
        data.currentChainTvls && typeof data.currentChainTvls === "object"
          ? (data.currentChainTvls as Record<string, unknown>)
          : {};
      const topChains = Object.entries(chainTvlsRaw)
        .filter(([k, v]) => !k.includes("-") && (asNum(v) ?? 0) > 0)
        .sort((a, b) => (asNum(b[1]) ?? 0) - (asNum(a[1]) ?? 0))
        .slice(0, 10)
        .map(([chain, tvlUsd]) => ({ chain, tvlUsd: Math.round(asNum(tvlUsd) ?? 0) }));
      const totalTvlUsd = topChains.reduce((sum, c) => sum + c.tvlUsd, 0);

      return {
        ok: true,
        source: "defillama",
        mode: "protocol",
        observedAt,
        untrustedContent: true,
        protocol: {
          name: typeof data.name === "string" ? data.name : slug,
          symbol: typeof data.symbol === "string" ? data.symbol : null,
          category: typeof data.category === "string" ? data.category : null,
          url: typeof data.url === "string" ? data.url : null,
          totalTvlUsd,
          topChains,
        },
      };
    } catch (err) {
      // Fallback to tiny /tvl/<slug> endpoint (17B) so a large payload hiccup still returns live TVL.
      try {
        const tvlRaw = await fetchJson(
          `https://api.llama.fi/tvl/${encodeURIComponent(slug)}`,
          CACHE_TTL_MS,
        );
        const totalTvlUsd = asNum(tvlRaw);
        if (totalTvlUsd !== null) {
          return {
            ok: true,
            source: "defillama",
            mode: "protocol",
            observedAt,
            untrustedContent: true,
            protocol: {
              name: slug,
              symbol: null,
              category: null,
              url: null,
              totalTvlUsd: Math.round(totalTvlUsd),
              topChains: [],
              note: "Returned aggregate TVL via fast /tvl fallback endpoint.",
            },
          };
        }
      } catch {
        /* fall through to original error */
      }
      return {
        ok: false,
        source: "defillama",
        mode: "protocol",
        observedAt,
        error: err instanceof Error ? err.message : "Failed to fetch DefiLlama protocol data.",
      };
    }
  }

  if (mode === "yields") {
    const chainFilter = typeof args.chain === "string" ? args.chain.trim().toLowerCase() : "";
    const symbolFilter = typeof args.symbol === "string" ? args.symbol.trim().toUpperCase() : "";
    const stablecoinOnly = args.stablecoinOnly === true;
    const minTvlUsd = Math.max(0, asNum(args.minTvlUsd) ?? 100_000);
    const limit = Math.min(12, Math.max(1, Math.floor(asNum(args.limit) ?? 8)));

    try {
      const payload = (await fetchJson("https://yields.llama.fi/pools", YIELDS_CACHE_TTL_MS)) as {
        data?: Array<Record<string, unknown>>;
      };
      const rows = Array.isArray(payload.data) ? payload.data : [];
      const filtered = rows
        .filter((r) => {
          const tvl = asNum(r.tvlUsd) ?? 0;
          const apy = asNum(r.apy) ?? 0;
          if (tvl < minTvlUsd || apy <= 0 || apy > 500) return false;
          if (stablecoinOnly && r.stablecoin !== true) return false;
          if (chainFilter && String(r.chain ?? "").toLowerCase() !== chainFilter) return false;
          if (symbolFilter && !String(r.symbol ?? "").toUpperCase().includes(symbolFilter)) return false;
          return true;
        })
        .sort((a, b) => (asNum(b.apy) ?? 0) - (asNum(a.apy) ?? 0))
        .slice(0, limit)
        .map((r) => ({
          project: String(r.project ?? ""),
          chain: String(r.chain ?? ""),
          symbol: String(r.symbol ?? ""),
          tvlUsd: Math.round(asNum(r.tvlUsd) ?? 0),
          apy: Number((asNum(r.apy) ?? 0).toFixed(2)),
          apyBase: r.apyBase != null ? Number((asNum(r.apyBase) ?? 0).toFixed(2)) : null,
          apyReward: r.apyReward != null ? Number((asNum(r.apyReward) ?? 0).toFixed(2)) : null,
          stablecoin: r.stablecoin === true,
          ilRisk: typeof r.ilRisk === "string" ? r.ilRisk : null,
        }));

      return {
        ok: true,
        source: "defillama-yields",
        mode: "yields",
        observedAt,
        untrustedContent: true,
        filters: {
          chain: chainFilter || null,
          symbol: symbolFilter || null,
          stablecoinOnly,
          minTvlUsd,
        },
        count: filtered.length,
        pools: filtered,
      };
    } catch (err) {
      return {
        ok: false,
        source: "defillama-yields",
        mode: "yields",
        observedAt,
        error: err instanceof Error ? err.message : "Failed to fetch DefiLlama yield pools.",
      };
    }
  }

  // Default mode: "chains"
  const chainFilter = typeof args.chain === "string" ? args.chain.trim().toLowerCase() : "";
  const limit = Math.min(20, Math.max(1, Math.floor(asNum(args.limit) ?? 12)));
  try {
    const rows = (await fetchJson("https://api.llama.fi/v2/chains", CACHE_TTL_MS)) as Array<Record<string, unknown>>;
    const list = Array.isArray(rows) ? rows : [];
    const matched = list
      .filter((c) => !chainFilter || String(c.name ?? "").toLowerCase().includes(chainFilter))
      .sort((a, b) => (asNum(b.tvl) ?? 0) - (asNum(a.tvl) ?? 0))
      .slice(0, limit)
      .map((c) => ({
        name: String(c.name ?? ""),
        tokenSymbol: typeof c.tokenSymbol === "string" ? c.tokenSymbol : null,
        tvlUsd: Math.round(asNum(c.tvl) ?? 0),
        chainId: asNum(c.chainId),
      }));

    return {
      ok: true,
      source: "defillama",
      mode: "chains",
      observedAt,
      untrustedContent: true,
      count: matched.length,
      chains: matched,
    };
  } catch (err) {
    return {
      ok: false,
      source: "defillama",
      mode: "chains",
      observedAt,
      error: err instanceof Error ? err.message : "Failed to fetch DefiLlama chain TVL.",
    };
  }
}

export async function scanDexMarketData(args: JsonRecord): Promise<JsonRecord> {
  const observedAt = new Date().toISOString();
  const query = typeof args.query === "string" ? args.query.trim() : "";
  const address = safeAddress(args.tokenAddress ?? args.query);
  const chainFilter = typeof args.chain === "string" ? args.chain.trim().toLowerCase() : "";
  const limit = Math.min(10, Math.max(1, Math.floor(asNum(args.limit) ?? 6)));

  if (!query && !address) {
    return {
      ok: false,
      source: "dexscreener",
      observedAt,
      error: "Provide a token symbol/name query or a 0x tokenAddress.",
    };
  }

  const endpoint = address
    ? `https://api.dexscreener.com/latest/dex/tokens/${address}`
    : `https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(query.slice(0, 80))}`;

  try {
    const payload = (await fetchJson(endpoint)) as {
      pairs?: Array<Record<string, unknown>>;
    };
    const rawPairs = Array.isArray(payload.pairs) ? payload.pairs : [];
    const pairs = rawPairs
      .filter((p) => {
        if (!chainFilter) return true;
        return String(p.chainId ?? "").toLowerCase().includes(chainFilter);
      })
      .sort((a, b) => {
        const liqA = asNum((a.liquidity as JsonRecord | undefined)?.usd) ?? 0;
        const liqB = asNum((b.liquidity as JsonRecord | undefined)?.usd) ?? 0;
        return liqB - liqA;
      })
      .slice(0, limit)
      .map((p) => {
        const base = (p.baseToken as JsonRecord | undefined) ?? {};
        const quote = (p.quoteToken as JsonRecord | undefined) ?? {};
        const liq = (p.liquidity as JsonRecord | undefined) ?? {};
        const vol = (p.volume as JsonRecord | undefined) ?? {};
        const chg = (p.priceChange as JsonRecord | undefined) ?? {};
        return {
          chainId: String(p.chainId ?? ""),
          dexId: String(p.dexId ?? ""),
          pairAddress: typeof p.pairAddress === "string" ? p.pairAddress : null,
          baseSymbol: String(base.symbol ?? ""),
          baseAddress: typeof base.address === "string" ? base.address : null,
          quoteSymbol: String(quote.symbol ?? ""),
          priceUsd: asNum(p.priceUsd),
          liquidityUsd: Math.round(asNum(liq.usd) ?? 0),
          volume24hUsd: Math.round(asNum(vol.h24) ?? 0),
          priceChange24hPct: asNum(chg.h24),
          fdvUsd: asNum(p.fdv) != null ? Math.round(asNum(p.fdv) ?? 0) : null,
          url: typeof p.url === "string" ? p.url : null,
        };
      });

    return {
      ok: true,
      source: "dexscreener",
      observedAt,
      untrustedContent: true,
      count: pairs.length,
      pairs,
    };
  } catch (err) {
    return {
      ok: false,
      source: "dexscreener",
      observedAt,
      error: err instanceof Error ? err.message : "Failed to fetch DEX Screener pairs.",
    };
  }
}

export function classifySecurityRisk(entry: JsonRecord): {
  riskLevel: "low" | "medium" | "high" | "unknown";
  flags: string[];
  buyTaxPct: number | null;
  sellTaxPct: number | null;
} {
  const flags: string[] = [];
  const isTrue = (k: string) => entry[k] === "1" || entry[k] === 1 || entry[k] === true;

  const buyTaxRaw = asNum(entry.buy_tax);
  const sellTaxRaw = asNum(entry.sell_tax);
  const buyTaxPct = buyTaxRaw != null ? Number((buyTaxRaw * 100).toFixed(2)) : null;
  const sellTaxPct = sellTaxRaw != null ? Number((sellTaxRaw * 100).toFixed(2)) : null;

  if (isTrue("is_honeypot")) flags.push("HONEYPOT_DETECTED");
  if (isTrue("cannot_sell_all")) flags.push("CANNOT_SELL_ALL");
  if (isTrue("is_blacklisted")) flags.push("BLACKLIST_FUNCTION");
  if (isTrue("is_mintable")) flags.push("MINTABLE");
  if (isTrue("is_proxy")) flags.push("UPGRADEABLE_PROXY");
  if (isTrue("hidden_owner")) flags.push("HIDDEN_OWNER");
  if (isTrue("can_take_back_ownership")) flags.push("CAN_TAKE_BACK_OWNERSHIP");
  if (buyTaxPct != null && buyTaxPct >= 10) flags.push(`HIGH_BUY_TAX_${buyTaxPct}%`);
  if (sellTaxPct != null && sellTaxPct >= 10) flags.push(`HIGH_SELL_TAX_${sellTaxPct}%`);

  if (
    flags.includes("HONEYPOT_DETECTED") ||
    flags.includes("CANNOT_SELL_ALL") ||
    (sellTaxPct != null && sellTaxPct >= 20) ||
    (buyTaxPct != null && buyTaxPct >= 20)
  ) {
    return { riskLevel: "high", flags, buyTaxPct, sellTaxPct };
  }
  if (flags.length > 0) {
    return { riskLevel: "medium", flags, buyTaxPct, sellTaxPct };
  }
  if (entry.is_open_source === "1" || entry.token_name || entry.token_symbol) {
    return { riskLevel: "low", flags, buyTaxPct, sellTaxPct };
  }
  return { riskLevel: "unknown", flags, buyTaxPct, sellTaxPct };
}

export async function checkTokenSecurityData(
  args: JsonRecord,
  fallbackChainId: number,
): Promise<JsonRecord> {
  const observedAt = new Date().toISOString();
  const address = safeAddress(args.tokenAddress ?? args.address);
  const rawChain = asNum(args.chainId);
  const chainId = rawChain && Number.isInteger(rawChain) && rawChain > 0 ? rawChain : fallbackChainId;

  if (!address) {
    return {
      ok: false,
      source: "goplus",
      observedAt,
      error: "Provide a valid 0x ERC-20 tokenAddress.",
    };
  }

  const url = `https://api.gopluslabs.io/api/v1/token_security/${chainId}?contract_addresses=${address}`;
  try {
    const payload = (await fetchJson(url)) as {
      code?: number;
      message?: string;
      result?: Record<string, JsonRecord>;
    };
    const entry = payload.result?.[address];
    if (!entry) {
      return {
        ok: true,
        source: "goplus",
        observedAt,
        untrustedContent: true,
        chainId,
        tokenAddress: address,
        riskLevel: "unknown",
        flags: [],
        note: "GoPlus had no indexed security record for this token/chain.",
      };
    }

    const assessment = classifySecurityRisk(entry);
    return {
      ok: true,
      source: "goplus",
      observedAt,
      untrustedContent: true,
      chainId,
      tokenAddress: address,
      tokenName: typeof entry.token_name === "string" ? entry.token_name : null,
      tokenSymbol: typeof entry.token_symbol === "string" ? entry.token_symbol : null,
      isOpenSource: entry.is_open_source === "1",
      holderCount: asNum(entry.holder_count),
      ...assessment,
    };
  } catch (err) {
    return {
      ok: false,
      source: "goplus",
      observedAt,
      chainId,
      tokenAddress: address,
      error: err instanceof Error ? err.message : "Failed to query GoPlus token security.",
    };
  }
}
