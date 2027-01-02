import { chainTokenByAddress } from "@/constants/tokens";
import { kyberSwapChainSlug } from "./kyberswap";
import { ARGUS_CHAIN_ID } from "@/lib/argus/addresses";
import { readArgusLaunch, readArgusPoolState } from "@/lib/argus/launch";
import { ELYSIUM_CHAIN_ID, ELYSIUM_KNTQ } from "@/lib/elysium/addresses";
import { readElysiumQuoteUsdPrices } from "@/lib/elysium/launch";

/** Argus quote assets that are a US dollar (native USDC, its 0x3600 mirror and the
 *  wrapped-native 0x8c6c that wraps it 1:1). A launch quoted in anything else is
 *  left unpriced rather than guessed. */
const ARGUS_DOLLAR_QUOTES = new Set([
  "0x0000000000000000000000000000000000000000",
  "0x3600000000000000000000000000000000000000",
  "0x8c6c0a4c5500c2bc196383b4d85feb7f08a5c75b",
]);

/**
 * An Argus launch token's USD price from its own Uniswap v4 pool, for a meme the
 * aggregator does not route yet ("sell $100 worth of <launch>"). Null when it is
 * not a launch, the pool cannot be read, or the quote asset is not a dollar.
 */
async function argusPrice(address: string): Promise<number | null> {
  const launch = await readArgusLaunch(address).catch(() => null);
  if (!launch) return null;
  const state = await readArgusPoolState(launch).catch(() => null);
  const p = state?.pricePerTokenInQuote;
  if (typeof p !== "number" || !Number.isFinite(p) || p <= 0) return null;
  if (ARGUS_DOLLAR_QUOTES.has(launch.quoteAsset.toLowerCase())) return p;
  const qUsd = state?.quotePriceUsd;
  return typeof qUsd === "number" && Number.isFinite(qUsd) && qUsd > 0 ? p * qUsd : null;
}

/**
 * USD prices for arbitrary tokens on a KyberSwap chain, from the aggregator.
 *
 * Pyth and CoinGecko price a handful of majors; Arc's ecosystem — EURC, cirBTC,
 * and every meme that trades there — is on neither. But it all trades on the
 * DEX, so a token's price simply IS what the aggregator quotes one of it for in
 * USDC. This asks exactly that: 1 token → USDC, and the output in dollars is the
 * price. Server-side because it is the same KyberSwap the swap proxy uses (one
 * cached call serves every browser, and no key or fee logic reaches the bundle).
 */

const KYBER_API = "https://aggregator-api.kyberswap.com";

/* The USDC leg we quote against, per chain — the token whose one unit is a
   dollar. On Arc that is the 0x3600 6-decimal ERC20 face of native USDC, the
   form the aggregator itself trades (see kyberswap.ts). */
const QUOTE_USDC: Record<number, { address: string; decimals: number }> = {
  56: { address: "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d", decimals: 18 },
  5042: { address: "0x3600000000000000000000000000000000000000", decimals: 6 },
  4663: { address: "0x80e0e24718dbFcad49ECAA6F1e6C89A190586cA8", decimals: 6 },
  /* Elysium's canonical USDC (the quote asset used by KyberSwap's Elysium
     routes). Keeping this chain-specific prevents KNTQ and other Elysium
     assets from being silently returned as unpriced. */
  99901: { address: "0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65", decimals: 6 },
  57073: { address: "0x2D270e6886d130D724215A266106e6832161EAEd", decimals: 6 },
};

export interface DexPriceToken {
  address: string;
  decimals: number;
}

/* Per-token cache, so a token priced for one wallet is not re-quoted for the
   next. Keyed by chain slug + lowercased address; a null result is cached too,
   briefly, so an unroutable token does not re-hit the API on every request. */
const cache = new Map<string, { at: number; price: number | null }>();
const TTL_MS = 60_000;

/**
 * LI.FI's listed price, for when the aggregator gives none: KyberSwap allows this
 * server only a few requests a minute, and one missing price stops a whole
 * lending-points run. Registry tokens only, since a listed price for an unknown
 * token proves nothing.
 */
async function listedPrice(chainId: number, address: string): Promise<number | null> {
  if (!chainTokenByAddress(chainId, address)) return null;
  try {
    const res = await fetch(
      `https://li.quest/v1/token?chain=${chainId}&token=${address}`,
      { cache: "no-store", signal: AbortSignal.timeout(8_000) },
    );
    if (!res.ok) return null;
    const p = Number(((await res.json()) as { priceUSD?: string }).priceUSD);
    return Number.isFinite(p) && p > 0 ? p : null;
  } catch {
    return null;
  }
}

async function priceOne(
  chainId: number,
  slug: string,
  usdc: { address: string; decimals: number },
  token: DexPriceToken,
): Promise<number | null> {
  const addr = token.address.toLowerCase();
  if (addr === usdc.address.toLowerCase()) return 1;

  const key = `${slug}:${addr}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.price;

  let price: number | null = null;
  try {
    const amountIn = (10n ** BigInt(token.decimals)).toString();
    const qs = new URLSearchParams({
      tokenIn: token.address,
      tokenOut: usdc.address,
      amountIn,
    });
    const res = await fetch(`${KYBER_API}/${slug}/api/v1/routes?${qs}`, {
      headers: { "x-client-id": "kaleido-prices" },
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
    if (res.ok) {
      const json = (await res.json()) as {
        data?: { routeSummary?: { amountOut?: string } };
      };
      const out = json.data?.routeSummary?.amountOut;
      if (out) {
        const usd = Number(out) / 10 ** usdc.decimals;
        if (Number.isFinite(usd) && usd > 0) price = usd;
      }
    }
  } catch {
    price = null;
  }

  price ??= await listedPrice(chainId, token.address);
  cache.set(key, { at: Date.now(), price });
  return price;
}

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, () =>
    (async () => {
      while (i < items.length) {
        const idx = i;
        i += 1;
        out[idx] = await fn(items[idx]);
      }
    })(),
  );
  await Promise.all(workers);
  return out;
}

/** USD price per token (lowercased address → dollars), from the DEX. */
export async function dexTokenPrices(
  chainId: number,
  tokens: DexPriceToken[],
): Promise<Record<string, number>> {
  const slug = kyberSwapChainSlug(chainId);
  const usdc = QUOTE_USDC[chainId];
  if (!slug || !usdc || tokens.length === 0) return {};

  const prices = await mapLimit(tokens, 5, async (t) => {
    const p = await priceOne(chainId, slug, usdc, t);
    if (p !== null) return p;
    if (chainId === ARGUS_CHAIN_ID) return argusPrice(t.address);
    if (chainId === ELYSIUM_CHAIN_ID && t.address.toLowerCase() === ELYSIUM_KNTQ.toLowerCase()) {
      const quote = await readElysiumQuoteUsdPrices().catch(() => null);
      return quote?.kntqUsd ?? null;
    }
    return null;
  });
  const out: Record<string, number> = {};
  tokens.forEach((t, i) => {
    const p = prices[i];
    if (p !== null) out[t.address.toLowerCase()] = p;
  });
  return out;
}
