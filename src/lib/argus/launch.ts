import { Contract, ZeroAddress, getAddress } from "ethers";
import { providerForChain } from "@/config/provider";
import {
  ARGUS_CHAIN_ID,
  ARGUS_V4,
  ARGUS_V6,
  ARGUS_PORTAL_8,
  ARGUS_PORTAL_9,
  ARGUS_V4_11WORD_PORTALS,
  ARGUS_POOL_FEE,
  ARGUS_DYNAMIC_POOL_FEE,
  argusEnabled,
} from "./addresses";
import {
  computePoolId,
  priceFromSqrtX96,
  effectiveCostBps,
  POOL_FEE_BPS,
} from "./poolMath";

/**
 * On-demand reader for a single Argus launch: given a token address, find which
 * Portal launched it (#9 V6, #8 V5, #7/#6 V4 11-word), return its normalized
 * launch record, and read live pool state (price, liquidity, current tax) from
 * Uniswap v4 StateView + the launch's hook (+ QuoteRegistry on #9).
 *
 * Gated: returns null when ARGUS_ENABLED is off, so nothing touches Argus until
 * the integration is armed.
 */

const PORTAL_9_ABI = [
  "function launches(address) view returns (address hook, address escrow, address locker, address quote, bytes32 poolId, uint256 positionId, int24 tickStart, int24 tickBond, bool tokenIsToken0)",
];
const PORTAL_8_ABI = [
  "function launches(address) view returns (address hook, address escrow, address locker, uint256 positionId, int24 tickStart, int24 tickBond, bool tokenIsToken0)",
];
const PORTAL_V4_ABI = [
  "function launches(address) view returns (address creator, int24 tickStart, bool tokenIsToken0, address locker, address hook, address splitter, uint16 buyTaxBps, uint16 sellTaxBps, uint256 positionId, int24 tickBond, address quoteAsset)",
  "function POOL_FEE() view returns (uint24)",
];

const HOOK_V4_ABI = [
  "function currentSnipeTaxBps() view returns (uint256)",
  "function bonded() view returns (bool)",
];
const HOOK_V5_ABI = [
  "function quoteAsset() view returns (address)",
  "function poolId() view returns (bytes32)",
  "function buyTaxBps() view returns (uint16)",
  "function sellTaxBps() view returns (uint16)",
  "function launchedAt() view returns (uint256)",
  "function bonded() view returns (bool)",
];
const HOOK_V6_ABI = [
  "function buyTaxBps() view returns (uint16)",
  "function sellTaxBps() view returns (uint16)",
  "function currentSurchargeBps(address origin, bool isBuy) view returns (uint256)",
  "function bonded() view returns (bool)",
];
const QUOTE_REGISTRY_V6_ABI = [
  "function kind(address quote) view returns (uint8)",
  "function isUsd(address quote) view returns (bool)",
  "function priceUsd(address quote) view returns (uint256 price, uint256 blockNumber, bool ok)",
];

const STATE_VIEW_ABI = [
  "function getSlot0(bytes32) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)",
  "function getLiquidity(bytes32) view returns (uint128)",
];
const ERC20_ABI = ["function decimals() view returns (uint8)"];

export interface ArgusLaunch {
  token: string;
  portal: string;
  /** Portal version (9 = V6, 8 = V5, 6/7 = V4 11-word). Optional for test fixtures. */
  portalVersion?: number;
  hook: string;
  splitter: string;
  /** On #8/#9 this is the per-launch Escrow (same address as `splitter` for compat). */
  escrow?: string;
  locker: string;
  quoteAsset: string;
  /** True on #9 when `QuoteRegistry.kind(quoteAsset) === 1` (basket quote). */
  isBasketQuote?: boolean;
  buyTaxBps: number;
  sellTaxBps: number;
  tickStart: number;
  tickBond: number;
  tokenIsToken0: boolean;
  positionId: bigint;
  currency0: string;
  currency1: string;
  poolId: string;
  /** The pool's actual PoolKey fee (v4 units): 10000 (#6/#7) or 0x800000 (#8/#9). */
  poolFee?: number;
  /** Fee in bps charged by the pool/hook base layer (100 for #6-#8, 0 for #9). */
  baseFeeBps?: number;
}

export interface ArgusPoolState {
  sqrtPriceX96: bigint;
  tick: number;
  liquidity: bigint;
  /** Live opening surcharge (bps); >0 means we're inside the ~3s snipe window. */
  snipeBps: number;
  bonded: boolean;
  /** Human price of one launch token in the quote asset. */
  pricePerTokenInQuote: number;
  /** USD price per 1 whole quote unit (1 for USD quotes, QuoteRegistry on #9, null if unavailable). */
  quotePriceUsd?: number | null;
  /** Total quote-leg cost in bps for a buy / sell right now (pool/base fee + tax). */
  buyCostBps: number;
  sellCostBps: number;
}

/** Find + normalize a token's Argus launch (#9 -> #8 -> #7 -> #6), or null if
 *  it isn't a supported Argus launch or the integration is disabled. */
export async function readArgusLaunch(token: string): Promise<ArgusLaunch | null> {
  if (!argusEnabled()) return null;
  let addr: string;
  try {
    addr = getAddress(token);
  } catch {
    return null;
  }
  const provider = providerForChain(ARGUS_CHAIN_ID);
  if (!provider) return null;

  // 1. Portal #9 (V6, 9-word record, dynamic fee 0x800000, no base/LP fee)
  try {
    const portal9 = new Contract(ARGUS_PORTAL_9, PORTAL_9_ABI, provider);
    const r = await portal9.launches(addr);
    const hookAddr = String(r.hook);
    if (hookAddr !== ZeroAddress) {
      const hook = getAddress(hookAddr);
      const quoteAsset = getAddress(String(r.quote));
      const escrow = getAddress(String(r.escrow));
      const tokenIsToken0 = Boolean(r.tokenIsToken0);
      const currency0 = tokenIsToken0 ? addr : quoteAsset;
      const currency1 = tokenIsToken0 ? quoteAsset : addr;
      const hookContract = new Contract(hook, HOOK_V6_ABI, provider);
      const regContract = new Contract(ARGUS_V6.quoteRegistry, QUOTE_REGISTRY_V6_ABI, provider);
      const [buyTax, sellTax, quoteKind] = await Promise.all([
        hookContract.buyTaxBps(),
        hookContract.sellTaxBps(),
        regContract.kind(quoteAsset).catch(() => 0),
      ]);
      return {
        token: addr,
        portal: getAddress(ARGUS_PORTAL_9),
        portalVersion: 9,
        hook,
        splitter: escrow,
        escrow,
        locker: getAddress(String(r.locker)),
        quoteAsset,
        isBasketQuote: Number(quoteKind) === 1,
        buyTaxBps: Number(buyTax),
        sellTaxBps: Number(sellTax),
        tickStart: Number(r.tickStart),
        tickBond: Number(r.tickBond),
        tokenIsToken0,
        positionId: BigInt(r.positionId),
        currency0,
        currency1,
        poolId: String(r.poolId),
        poolFee: ARGUS_DYNAMIC_POOL_FEE,
        baseFeeBps: 0,
      };
    }
  } catch {
    /* try earlier Portals */
  }

  // 2. Portal #8 (V5, 7-word record, dynamic fee 0x800000, 100 bps hook base fee)
  try {
    const portal8 = new Contract(ARGUS_PORTAL_8, PORTAL_8_ABI, provider);
    const r = await portal8.launches(addr);
    const hookAddr = String(r.hook);
    if (hookAddr !== ZeroAddress) {
      const hook = getAddress(hookAddr);
      const escrow = getAddress(String(r.escrow));
      const tokenIsToken0 = Boolean(r.tokenIsToken0);
      const hookContract = new Contract(hook, HOOK_V5_ABI, provider);
      const [rawQuote, poolId, buyTax, sellTax] = await Promise.all([
        hookContract.quoteAsset(),
        hookContract.poolId(),
        hookContract.buyTaxBps(),
        hookContract.sellTaxBps(),
      ]);
      const quoteAsset = getAddress(String(rawQuote));
      const currency0 = tokenIsToken0 ? addr : quoteAsset;
      const currency1 = tokenIsToken0 ? quoteAsset : addr;
      return {
        token: addr,
        portal: getAddress(ARGUS_PORTAL_8),
        portalVersion: 8,
        hook,
        splitter: escrow,
        escrow,
        locker: getAddress(String(r.locker)),
        quoteAsset,
        isBasketQuote: false,
        buyTaxBps: Number(buyTax),
        sellTaxBps: Number(sellTax),
        tickStart: Number(r.tickStart),
        tickBond: Number(r.tickBond),
        tokenIsToken0,
        positionId: BigInt(r.positionId),
        currency0,
        currency1,
        poolId: String(poolId),
        poolFee: ARGUS_DYNAMIC_POOL_FEE,
        baseFeeBps: POOL_FEE_BPS,
      };
    }
  } catch {
    /* try V4 Portals */
  }

  // 3. Portals #7 and #6 (V4 11-word record)
  for (const portalAddr of ARGUS_V4_11WORD_PORTALS) {
    try {
      const portal = new Contract(portalAddr, PORTAL_V4_ABI, provider);
      const r = await portal.launches(addr);
      const hook = String(r.hook);
      if (hook === ZeroAddress) continue; // not launched by this Portal
      const quoteAsset = getAddress(String(r.quoteAsset));
      const tokenIsToken0 = Boolean(r.tokenIsToken0);
      let poolFee = ARGUS_POOL_FEE;
      try {
        poolFee = Number(await portal.POOL_FEE());
      } catch {
        /* keep the family default */
      }
      const currency0 = tokenIsToken0 ? addr : quoteAsset;
      const currency1 = tokenIsToken0 ? quoteAsset : addr;
      const poolId = computePoolId(currency0, currency1, hook, poolFee);
      return {
        token: addr,
        portal: getAddress(portalAddr),
        portalVersion: portalAddr.toLowerCase() === ARGUS_V4_11WORD_PORTALS[0].toLowerCase() ? 7 : 6,
        hook: getAddress(hook),
        splitter: getAddress(String(r.splitter)),
        locker: getAddress(String(r.locker)),
        quoteAsset,
        isBasketQuote: false,
        buyTaxBps: Number(r.buyTaxBps),
        sellTaxBps: Number(r.sellTaxBps),
        tickStart: Number(r.tickStart),
        tickBond: Number(r.tickBond),
        tokenIsToken0,
        positionId: BigInt(r.positionId),
        currency0,
        currency1,
        poolId,
        poolFee,
        baseFeeBps: POOL_FEE_BPS,
      };
    } catch {
      continue;
    }
  }
  return null;
}

/** Live pool state + current cost schedule for a known launch. Null on read
 *  failure so a hiccup never fabricates a price. */
export async function readArgusPoolState(
  launch: ArgusLaunch,
): Promise<ArgusPoolState | null> {
  if (!argusEnabled()) return null;
  const provider = providerForChain(ARGUS_CHAIN_ID);
  if (!provider) return null;
  try {
    const state = new Contract(ARGUS_V4.stateView, STATE_VIEW_ABI, provider);
    const tokenErc = new Contract(launch.token, ERC20_ABI, provider);
    const quoteErc = new Contract(launch.quoteAsset, ERC20_ABI, provider);
    const version = launch.portalVersion ?? 7;

    const snipePromise =
      version === 9
        ? new Contract(launch.hook, HOOK_V6_ABI, provider)
            .currentSurchargeBps(ZeroAddress, true)
            .catch(() => 0n)
        : version === 8
          ? new Contract(launch.hook, HOOK_V5_ABI, provider)
              .launchedAt()
              .then((ts: bigint) => {
                const elapsed = Math.max(0, Math.floor(Date.now() / 1000) - Number(ts));
                return elapsed < 3 ? BigInt(9900 >> Math.floor((elapsed * 14) / 3)) : 0n;
              })
              .catch(() => 0n)
          : new Contract(launch.hook, HOOK_V4_ABI, provider)
              .currentSnipeTaxBps()
              .catch(() => 0n);

    const hookBonded = new Contract(launch.hook, HOOK_V4_ABI, provider)
      .bonded()
      .catch(() => false);

    const quoteUsdPromise: Promise<number | null> =
      version === 9
        ? (async () => {
            try {
              const reg = new Contract(ARGUS_V6.quoteRegistry, QUOTE_REGISTRY_V6_ABI, provider);
              const isUsd = await reg.isUsd(launch.quoteAsset);
              if (isUsd) return 1;
              const [price, , ok] = await reg.priceUsd(launch.quoteAsset);
              if (!ok) return null;
              return Number(price) / 1e18;
            } catch {
              return null;
            }
          })()
        : Promise.resolve(null);

    const [slot0, liquidity, snipe, bonded, tokenDec, quoteDec, quotePriceUsd] =
      await Promise.all([
        state.getSlot0(launch.poolId),
        state.getLiquidity(launch.poolId),
        snipePromise,
        hookBonded,
        tokenErc.decimals(),
        quoteErc.decimals(),
        quoteUsdPromise,
      ]);

    const sqrtPriceX96 = BigInt(slot0.sqrtPriceX96 ?? slot0[0]);
    const snipeBps = Number(snipe);
    const baseFeeBps = launch.baseFeeBps ?? (version === 9 ? 0 : POOL_FEE_BPS);
    return {
      sqrtPriceX96,
      tick: Number(slot0.tick ?? slot0[1]),
      liquidity: BigInt(liquidity),
      snipeBps,
      bonded: Boolean(bonded),
      pricePerTokenInQuote: priceFromSqrtX96(
        sqrtPriceX96,
        launch.tokenIsToken0,
        Number(tokenDec),
        Number(quoteDec),
      ),
      quotePriceUsd,
      buyCostBps: effectiveCostBps(launch.buyTaxBps, snipeBps, baseFeeBps),
      sellCostBps: effectiveCostBps(launch.sellTaxBps, snipeBps, baseFeeBps),
    };
  } catch {
    return null;
  }
}
