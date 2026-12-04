/**
 * Multi-wallet burst stress-testing bot for Kaleido's native V3 pools (Testnet-first).
 *
 * Features:
 * - Multiple concurrent wallets (`STRESS_TEST_PRIVATE_KEYS` or `STRESS_TEST_MNEMONIC` + `--wallets N`)
 *   firing parallel bursts (`Promise.allSettled`) with per-wallet `NonceManager` sequencing.
 * - Balance-aware & price-aware trade sizing:
 *   - Supports % of wallet balance (`--min-pct` / `--max-pct`) or explicit amount range (`--min-amount` / `--max-amount`).
 *   - Automatically picks the funded side if one token balance is depleted.
 *   - Optional tick-band guard (`--max-tick-delta`) using live `slot0()` so bursts don't push the pool out of range.
 * - Optional per-pool JSON config (`--config <file.json>`).
 * - Defaults to DRY-RUN (quotes + latency checks, no transactions sent). Pass `--execute` to broadcast.
 *
 * Usage examples:
 *   # Dry-run across all seeded pools on BSC Testnet (97):
 *   npx tsx scripts/stress-test-pools.mts --chain 97 --bursts 3 --wallets 5
 *
 *   # Live parallel burst test on a specific pool using mnemonic-derived wallets:
 *   npx tsx scripts/stress-test-pools.mts --chain 97 --pool 0x75159b4Da8C5FF7C1Bc2B53106300a50171c2169 --wallets 5 --bursts 10 --min-pct 1 --max-pct 5 --execute
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import {
  Contract,
  HDNodeWallet,
  JsonRpcProvider,
  MaxUint256,
  Mnemonic,
  NonceManager,
  Wallet,
  formatUnits,
  getAddress,
  parseUnits,
} from "ethers";
import { CHAINS_BY_ID } from "../src/constants/chains";
import { getContracts, SEEDED_POOLS } from "../src/constants/registry";

function loadDotEnv(): void {
  if (!existsSync(".env")) return;
  for (const rawLine of readFileSync(".env", "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (!process.env[key]) process.env[key] = val;
  }
}
loadDotEnv();

const POOL_ABI = [
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function fee() view returns (uint24)",
  "function liquidity() view returns (uint128)",
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function feeGrowthGlobal0X128() view returns (uint256)",
  "function feeGrowthGlobal1X128() view returns (uint256)",
];

const ERC20_ABI = [
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address owner) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
];

const QUOTER_ABI = [
  "function quoteExactInputSingle(address tokenIn, address tokenOut, uint24 fee, uint256 amountIn, uint160 sqrtPriceLimitX96) external returns (uint256 amountOut)",
];

const V3_ROUTER_ABI = [
  "function exactInputSingle((address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96)) external payable returns (uint256 amountOut)",
];

interface CliOptions {
  chainId: number;
  pool?: string;
  wallets: number;
  walletOffset: number;
  bursts: number;
  untilDepleted: boolean;
  minCapital: number;
  burstDelayMs: number;
  minPct?: number;
  maxPct?: number;
  minAmount?: string;
  maxAmount?: string;
  maxTickDelta?: number;
  slippageBps: number;
  rpcUrl?: string;
  outPath?: string;
  execute: boolean;
  allowMainnet: boolean;
}

interface PoolConfigFile {
  chainId?: number;
  pool?: string;
  wallets?: number;
  bursts?: number;
  burstDelayMs?: number;
  minPct?: number;
  maxPct?: number;
  minAmount?: string;
  maxAmount?: string;
  maxTickDelta?: number;
  slippageBps?: number;
  rpcUrl?: string;
}

function printHelp(): void {
  console.log(`
Kaleido Native Pool Multi-Wallet Stress-Test Bot

Options:
  --chain <id>           Target testnet chainId (e.g. 97, 5042002, 46630, 84532, 11155111) [required]
  --pool <address>       Specific pool address (defaults to all SEEDED_POOLS on chain)
  --config <path.json>   Optional JSON config file for pool-specific parameters
  --wallets <n>          Number of concurrent wallets per burst (default: 3)
  --bursts <n>           Number of parallel burst waves per pool (default: 5)
  --burst-delay-ms <ms>  Delay between burst waves in ms (default: 1500)
  --min-pct <pct>        Min % of wallet balance per swap (e.g. 1)
  --max-pct <pct>        Max % of wallet balance per swap (e.g. 5)
  --min-amount <num>     Min fixed human token amount (used if --min-pct not set, default: 0.001)
  --max-amount <num>     Max fixed human token amount (used if --max-pct not set, default: 0.005)
  --max-tick-delta <n>   Rebalance swap direction if tick drifts beyond startTick +/- n
  --slippage-bps <bps>   Slippage tolerance in bps (default: 150 = 1.5%)
  --rpc <url>            Override RPC URL
  --out <path.json>      Write structured JSON summary report to file
  --execute              Broadcast live transactions (requires STRESS_TEST_PRIVATE_KEYS or STRESS_TEST_MNEMONIC)
  --allow-mainnet        Explicit guard required to --execute on non-testnet chains
  --help                 Show this help
`);
}

function parseArgs(argv: string[]): CliOptions {
  const args = argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    printHelp();
    process.exit(0);
  }

  const getVal = (flag: string): string | undefined => {
    const idx = args.indexOf(flag);
    return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
  };

  let fileCfg: PoolConfigFile = {};
  const configPath = getVal("--config");
  if (configPath) {
    fileCfg = JSON.parse(readFileSync(configPath, "utf8")) as PoolConfigFile;
  }

  const chainRaw = getVal("--chain") ?? (fileCfg.chainId ? String(fileCfg.chainId) : undefined);
  if (!chainRaw || !/^\d+$/.test(chainRaw)) {
    console.error("Error: --chain <chainId> is required.");
    printHelp();
    process.exit(1);
  }

  const poolRaw = getVal("--pool") ?? fileCfg.pool;
  const minPctRaw = getVal("--min-pct");
  const maxPctRaw = getVal("--max-pct");
  const maxTickRaw = getVal("--max-tick-delta");

  return {
    chainId: Number(chainRaw),
    pool: poolRaw ? getAddress(poolRaw) : undefined,
    wallets: Number(getVal("--wallets") ?? fileCfg.wallets ?? 3),
    walletOffset: Number(getVal("--wallet-offset") ?? "0"),
    bursts: Number(getVal("--bursts") ?? fileCfg.bursts ?? 5),
    untilDepleted: args.includes("--until-depleted"),
    minCapital: Number(getVal("--min-capital") ?? "2"),
    burstDelayMs: Number(getVal("--burst-delay-ms") ?? fileCfg.burstDelayMs ?? 1500),
    minPct: minPctRaw !== undefined ? Number(minPctRaw) : fileCfg.minPct,
    maxPct: maxPctRaw !== undefined ? Number(maxPctRaw) : fileCfg.maxPct,
    minAmount: getVal("--min-amount") ?? fileCfg.minAmount ?? "0.001",
    maxAmount: getVal("--max-amount") ?? fileCfg.maxAmount ?? "0.005",
    maxTickDelta: maxTickRaw !== undefined ? Number(maxTickRaw) : fileCfg.maxTickDelta,
    slippageBps: Number(getVal("--slippage-bps") ?? fileCfg.slippageBps ?? 150),
    rpcUrl: getVal("--rpc") ?? fileCfg.rpcUrl,
    outPath: getVal("--out"),
    execute: args.includes("--execute"),
    allowMainnet: args.includes("--allow-mainnet"),
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms),
    ),
  ]);
}

function randBetween(min: number, max: number): number {
  if (max <= min) return min;
  return min + Math.random() * (max - min);
}

function stats(values: number[]): { min: number; avg: number; max: number } {
  if (values.length === 0) return { min: 0, avg: 0, max: 0 };
  const min = Math.min(...values);
  const max = Math.max(...values);
  const avg = Math.round(values.reduce((a, b) => a + b, 0) / values.length);
  return { min, avg, max };
}

function loadWallets(
  count: number,
  offset: number,
  provider: JsonRpcProvider,
  execute: boolean,
): NonceManager[] {
  const keysRaw = process.env.STRESS_TEST_PRIVATE_KEYS;
  if (keysRaw) {
    const keys = keysRaw
      .split(",")
      .map((k) => k.trim())
      .filter(Boolean);
    if (keys.length === 0) throw new Error("STRESS_TEST_PRIVATE_KEYS is empty.");
    return keys.slice(offset, offset + count).map((k) => new NonceManager(new Wallet(k, provider)));
  }

  const mnemonicPhrase = process.env.STRESS_TEST_MNEMONIC;
  if (mnemonicPhrase) {
    const mnemonic = Mnemonic.fromPhrase(mnemonicPhrase.trim());
    const out: NonceManager[] = [];
    for (let i = offset; i < offset + count; i++) {
      const hd = HDNodeWallet.fromMnemonic(mnemonic, `m/44'/60'/0'/0/${i}`).connect(provider);
      out.push(new NonceManager(hd));
    }
    return out;
  }

  const singlePk = process.env.STRESS_TEST_PRIVATE_KEY ?? process.env.PRIVATE_KEY;
  if (singlePk) {
    return [new NonceManager(new Wallet(singlePk.trim(), provider))];
  }

  if (execute) {
    throw new Error(
      "No wallets configured for --execute. Set STRESS_TEST_PRIVATE_KEYS, STRESS_TEST_MNEMONIC, or STRESS_TEST_PRIVATE_KEY.",
    );
  }

  // Dry-run fallback: generate ephemeral read-only signers for simulation logging
  return Array.from({ length: count }, () => new NonceManager(Wallet.createRandom().connect(provider)));
}

async function ensureAllowance(
  tokenAddress: string,
  signer: NonceManager,
  owner: string,
  spender: string,
  needed: bigint,
): Promise<void> {
  const token = new Contract(tokenAddress, ERC20_ABI, signer);
  const current = (await token.allowance(owner, spender)) as bigint;
  if (current >= needed) return;
  const tx = await token.approve(spender, MaxUint256);
  await tx.wait();
}

interface PoolReport {
  pool: string;
  pair: string;
  feeBps: number;
  startTick: number;
  endTick: number;
  tickDelta: number;
  totalSwapsAttempted: number;
  succeeded: number;
  failed: number;
  totalVolumeToken0: number;
  quoteLatencyMs: { min: number; avg: number; max: number };
  txLatencyMs?: { min: number; avg: number; max: number };
  gasUsed?: { min: number; avg: number; max: number };
  feeGrowth0Delta: string;
  feeGrowth1Delta: string;
}

async function stressTestPool(
  poolAddress: string,
  opts: CliOptions,
  provider: JsonRpcProvider,
  quoterAddress: string,
  routerAddress: string,
  wallets: NonceManager[],
): Promise<PoolReport | null> {
  const pool = new Contract(poolAddress, POOL_ABI, provider);
  const quoter = new Contract(quoterAddress, QUOTER_ABI, provider);

  const [token0Addr, token1Addr, feeRaw, startLiq, startSlot0, startFg0, startFg1] =
    await Promise.all([
      pool.token0() as Promise<string>,
      pool.token1() as Promise<string>,
      pool.fee() as Promise<bigint>,
      pool.liquidity() as Promise<bigint>,
      pool.slot0(),
      pool.feeGrowthGlobal0X128() as Promise<bigint>,
      pool.feeGrowthGlobal1X128() as Promise<bigint>,
    ]);

  const fee = Number(feeRaw);
  const startTick = Number(startSlot0.tick);

  const t0Read = new Contract(token0Addr, ERC20_ABI, provider);
  const t1Read = new Contract(token1Addr, ERC20_ABI, provider);
  const [sym0, dec0Raw, sym1, dec1Raw] = await Promise.all([
    t0Read.symbol().catch(() => token0Addr.slice(0, 8)),
    t0Read.decimals().catch(() => 18),
    t1Read.symbol().catch(() => token1Addr.slice(0, 8)),
    t1Read.decimals().catch(() => 18),
  ]);
  const dec0 = Number(dec0Raw);
  const dec1 = Number(dec1Raw);

  // Price of token0 in terms of token1 from sqrtPriceX96: (sqrtPriceX96 / 2^96)^2 * 10^(dec0 - dec1)
  const sqrtP = Number(startSlot0.sqrtPriceX96) / 2 ** 96;
  let price0In1 = sqrtP * sqrtP * 10 ** (dec0 - dec1);

  console.log(`\n============================================================`);
  console.log(`Pool: ${poolAddress} (${sym0}/${sym1}, fee=${fee / 10000}%)`);
  console.log(
    `Start tick: ${startTick} | Spot price: 1 ${sym0} ≈ ${price0In1.toPrecision(6)} ${sym1} | Active liq: ${startLiq.toString()}`,
  );

  if (startLiq === 0n) {
    console.log(`  [SKIP] Pool has 0 active liquidity.`);
    return null;
  }

  const walletInfos = await Promise.all(
    wallets.map(async (w, idx) => {
      const address = await w.getAddress();
      const [bal0, bal1, nativeBal] = await Promise.all([
        t0Read.balanceOf(address) as Promise<bigint>,
        t1Read.balanceOf(address) as Promise<bigint>,
        provider.getBalance(address),
      ]);
      return { idx, signer: w, address, bal0, bal1, nativeBal };
    }),
  );

  if (opts.execute) {
    console.log(`Pre-flight wallet balances & approvals (${walletInfos.length} wallets):`);
    for (const wi of walletInfos) {
      console.log(
        `  [W${wi.idx}] ${wi.address.slice(0, 10)}...: ${formatUnits(wi.bal0, dec0)} ${sym0} | ${formatUnits(wi.bal1, dec1)} ${sym1} | gas=${formatUnits(wi.nativeBal, 18)}`,
      );
    }
    await Promise.all(
      walletInfos.flatMap((wi) => [
        ensureAllowance(token0Addr, wi.signer, wi.address, routerAddress, 1n),
        ensureAllowance(token1Addr, wi.signer, wi.address, routerAddress, 1n),
      ]),
    );
  }

  const quoteLatencies: number[] = [];
  const txLatencies: number[] = [];
  const gasUsedList: number[] = [];
  let succeeded = 0;
  let failed = 0;
  let totalVolumeToken0 = 0;

  const maxBursts = opts.untilDepleted ? Math.max(opts.bursts, 3000) : opts.bursts;
  let actualBursts = 0;

  for (let burst = 1; burst <= maxBursts; burst++) {
    actualBursts = burst;
    let slot0Now: { tick: bigint; sqrtPriceX96: bigint };
    try {
      slot0Now = await withTimeout(pool.slot0(), 15_000, "slot0");
    } catch (rpcErr) {
      console.warn(`[Burst ${burst}] RPC slot0() blip, retrying after 5s:`, rpcErr instanceof Error ? rpcErr.message : rpcErr);
      await sleep(5000);
      burst--;
      continue;
    }
    const currentTick = Number(slot0Now.tick);
    const burstSqrtP = Number(slot0Now.sqrtPriceX96) / 2 ** 96;
    price0In1 = burstSqrtP * burstSqrtP * 10 ** (dec0 - dec1);

    if (opts.untilDepleted) {
      let liveBals: number[];
      try {
        liveBals = await withTimeout(
          Promise.all(
            walletInfos.map(async (wi) => {
              const [b0, b1] = await Promise.all([
                t0Read.balanceOf(wi.address) as Promise<bigint>,
                t1Read.balanceOf(wi.address) as Promise<bigint>,
              ]);
              return Number(formatUnits(b0, dec0)) + (price0In1 > 0 ? Number(formatUnits(b1, dec1)) / price0In1 : 0);
            }),
          ),
          15_000,
          "balanceOf",
        );
      } catch (balErr) {
        console.warn(`[Burst ${burst}] RPC balanceOf blip, retrying after 5s:`, balErr instanceof Error ? balErr.message : balErr);
        await sleep(5000);
        burst--;
        continue;
      }
      const totalRemaining0 = liveBals.reduce((a, b) => a + b, 0);
      console.log(
        `\n--- Burst ${burst} (tick=${currentTick}, remCapital≈${totalRemaining0.toFixed(2)} ${sym0}, cumVol≈${totalVolumeToken0.toFixed(2)} ${sym0}) ---`,
      );
      if (totalRemaining0 < opts.minCapital) {
        console.log(`\n[DEPLETED] Remaining capital (${totalRemaining0.toFixed(2)} ${sym0}) < minCapital (${opts.minCapital} ${sym0}). Stopping.`);
        actualBursts = burst - 1;
        break;
      }
    } else {
      console.log(`\n--- Burst ${burst}/${opts.bursts} (tick=${currentTick}, parallel=${walletInfos.length}) ---`);
    }

    const results = await Promise.allSettled(
      walletInfos.map(async (wi) => {
        // Refresh balances for accurate percentage-based sizing in execute mode
        const [bal0, bal1] = opts.execute
          ? await Promise.all([
              t0Read.balanceOf(wi.address) as Promise<bigint>,
              t1Read.balanceOf(wi.address) as Promise<bigint>,
            ])
          : [wi.bal0, wi.bal1];

        // Choose swap direction:
        // 1. Respect maxTickDelta if pool drifted out of band
        // 2. Respect available balance if in execute mode
        // 3. Otherwise alternate by (burst + walletIdx)
        let zeroForOne = (burst + wi.idx) % 2 === 1;
        if (opts.untilDepleted) {
          // In depletion mode, always swap the larger-value side so capital keeps recycling
          const val0 = Number(formatUnits(bal0, dec0));
          const val1In0 = price0In1 > 0 ? Number(formatUnits(bal1, dec1)) / price0In1 : 0;
          zeroForOne = val0 >= val1In0;
        } else if (opts.maxTickDelta !== undefined) {
          // Bias 70% of wallets back toward startTick rather than 100%,
          // so concurrent bursts don't stack 10x one-sided slippage into one block.
          const rebalanceWallet = wi.idx % 3 !== 0;
          if (currentTick > startTick + opts.maxTickDelta && rebalanceWallet) {
            zeroForOne = true; // sell token0 to push tick down
          } else if (currentTick < startTick - opts.maxTickDelta && rebalanceWallet) {
            zeroForOne = false; // sell token1 to push tick up
          }
        }
        if (opts.execute) {
          if (zeroForOne && bal0 === 0n && bal1 > 0n) zeroForOne = false;
          if (!zeroForOne && bal1 === 0n && bal0 > 0n) zeroForOne = true;
        }

        const tokenIn = zeroForOne ? token0Addr : token1Addr;
        const tokenOut = zeroForOne ? token1Addr : token0Addr;
        const symIn = zeroForOne ? sym0 : sym1;
        const symOut = zeroForOne ? sym1 : sym0;
        const decIn = zeroForOne ? dec0 : dec1;
        const decOut = zeroForOne ? dec1 : dec0;
        const balIn = zeroForOne ? bal0 : bal1;

        let amountIn: bigint;
        let notionalIn0: number;
        if (opts.untilDepleted) {
          // Swap 85% (or --max-pct) of the active side's balance
          const activePct = opts.maxPct ?? 85;
          const balHuman = Number(formatUnits(balIn, decIn));
          const swapHuman = balHuman * (activePct / 100);
          notionalIn0 = zeroForOne ? swapHuman : (price0In1 > 0 ? swapHuman / price0In1 : 0);
          amountIn = parseUnits(swapHuman.toFixed(Math.min(decIn, 6)), decIn);
        } else if (opts.minPct !== undefined || opts.maxPct !== undefined) {
          const minP = opts.minPct ?? 1;
          const maxP = opts.maxPct ?? Math.max(minP, 5);
          const pct = randBetween(minP, maxP);

          // Price-aware symmetric notional sizing:
          // Convert both balances to token0-equivalent using live spot price0In1,
          // then size against the smaller side so KLD->USDC and USDC->KLD stay balanced.
          const bal0Human = Number(formatUnits(bal0, dec0));
          const bal1Human = Number(formatUnits(bal1, dec1));
          const bal1In0 = price0In1 > 0 ? bal1Human / price0In1 : 0;
          const effectiveBase0 =
            bal0Human > 0 && bal1In0 > 0
              ? Math.min(bal0Human, bal1In0)
              : Math.max(bal0Human, bal1In0);
          notionalIn0 = effectiveBase0 * (pct / 100);
          const targetHuman = zeroForOne ? notionalIn0 : notionalIn0 * price0In1;
          amountIn = parseUnits(targetHuman.toFixed(Math.min(decIn, 6)), decIn);
        } else {
          const minA = Number(opts.minAmount ?? "0.001");
          const maxA = Number(opts.maxAmount ?? opts.minAmount ?? "0.005");
          notionalIn0 = randBetween(minA, maxA);
          const targetHuman = zeroForOne ? notionalIn0 : notionalIn0 * price0In1;
          amountIn = parseUnits(targetHuman.toFixed(Math.min(decIn, 6)), decIn);
        }

        if (amountIn <= 0n) {
          throw new Error(`Zero amountIn for ${symIn} (balance=${formatUnits(balIn, decIn)})`);
        }

        const qStart = Date.now();
        const amountOut = (await withTimeout(
          quoter.quoteExactInputSingle.staticCall(
            tokenIn,
            tokenOut,
            fee,
            amountIn,
            0,
          ),
          15_000,
          "quote",
        )) as bigint;
        const qMs = Date.now() - qStart;
        quoteLatencies.push(qMs);

        const minOut = (amountOut * BigInt(10_000 - opts.slippageBps)) / 10_000n;

        if (!opts.execute) {
          totalVolumeToken0 += notionalIn0;
          console.log(
            `  [W${wi.idx}] DRY-RUN ${formatUnits(amountIn, decIn)} ${symIn} -> ${formatUnits(amountOut, decOut)} ${symOut} (quote=${qMs}ms)`,
          );
          return;
        }

        const router = new Contract(routerAddress, V3_ROUTER_ABI, wi.signer);
        const deadline = BigInt(Math.floor(Date.now() / 1000) + 300);
        const txStart = Date.now();
        const tx = await withTimeout(
          router.exactInputSingle({
            tokenIn,
            tokenOut,
            fee,
            recipient: wi.address,
            deadline,
            amountIn,
            amountOutMinimum: minOut,
            sqrtPriceLimitX96: 0,
          }),
          20_000,
          "sendTx",
        );
        const receipt = await withTimeout(tx.wait(), 60_000, "tx.wait");
        const txMs = Date.now() - txStart;
        const gasUsed = Number(receipt.gasUsed);
        txLatencies.push(txMs);
        gasUsedList.push(gasUsed);
        totalVolumeToken0 += notionalIn0;

        console.log(
          `  [W${wi.idx}] EXEC ${formatUnits(amountIn, decIn)} ${symIn} -> ~${formatUnits(amountOut, decOut)} ${symOut} | tx=${tx.hash.slice(0, 12)}... | gas=${gasUsed} | q=${qMs}ms | tx=${txMs}ms`,
        );
      }),
    );

    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      if (r.status === "fulfilled") {
        succeeded++;
      } else {
        failed++;
        // Reset NonceManager on failure/timeout so a dropped tx never wedges future bursts
        walletInfos[i]?.signer.reset();
        const msg = r.reason instanceof Error ? r.reason.message.split("\n")[0] : String(r.reason);
        console.error(`  [ERROR] ${msg}`);
      }
    }

    if (opts.outPath && burst % 25 === 0) {
      writeFileSync(
        opts.outPath,
        JSON.stringify(
          {
            checkpointAt: new Date().toISOString(),
            burst,
            pool: poolAddress,
            pair: `${sym0}/${sym1}`,
            succeeded,
            failed,
            totalVolumeToken0: Math.round(totalVolumeToken0 * 100) / 100,
          },
          null,
          2,
        ) + "\n",
      );
    }

    if (burst < maxBursts && opts.burstDelayMs > 0) {
      await sleep(opts.burstDelayMs);
    }
  }

  const [endSlot0, endFg0, endFg1] = await Promise.all([
    pool.slot0(),
    pool.feeGrowthGlobal0X128() as Promise<bigint>,
    pool.feeGrowthGlobal1X128() as Promise<bigint>,
  ]);
  const endTick = Number(endSlot0.tick);

  const report: PoolReport = {
    pool: poolAddress,
    pair: `${sym0}/${sym1}`,
    feeBps: fee,
    startTick,
    endTick,
    tickDelta: endTick - startTick,
    totalSwapsAttempted: actualBursts * walletInfos.length,
    succeeded,
    failed,
    totalVolumeToken0: Math.round(totalVolumeToken0 * 100) / 100,
    quoteLatencyMs: stats(quoteLatencies),
    ...(txLatencies.length > 0 ? { txLatencyMs: stats(txLatencies) } : {}),
    ...(gasUsedList.length > 0 ? { gasUsed: stats(gasUsedList) } : {}),
    feeGrowth0Delta: (endFg0 - startFg0).toString(),
    feeGrowth1Delta: (endFg1 - startFg1).toString(),
  };

  console.log(`\n--- Summary for ${report.pair} (${poolAddress}) ---`);
  console.log(`Swaps:              ${succeeded} succeeded, ${failed} failed (total ${report.totalSwapsAttempted})`);
  console.log(`Total volume:       ~${report.totalVolumeToken0.toLocaleString()} ${sym0}-equiv`);
  console.log(`Quote latency (ms): min=${report.quoteLatencyMs.min}, avg=${report.quoteLatencyMs.avg}, max=${report.quoteLatencyMs.max}`);
  if (report.txLatencyMs && report.gasUsed) {
    console.log(`Tx latency (ms):    min=${report.txLatencyMs.min}, avg=${report.txLatencyMs.avg}, max=${report.txLatencyMs.max}`);
    console.log(`Gas used:           min=${report.gasUsed.min}, avg=${report.gasUsed.avg}, max=${report.gasUsed.max}`);
  }
  console.log(`Tick movement:      ${startTick} -> ${endTick} (delta=${report.tickDelta})`);
  console.log(`FeeGrowth0 delta:   ${report.feeGrowth0Delta}`);
  console.log(`FeeGrowth1 delta:   ${report.feeGrowth1Delta}`);

  return report;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv);
  const chain = CHAINS_BY_ID[opts.chainId];
  if (!chain) {
    throw new Error(`Unknown chainId ${opts.chainId}`);
  }

  const contracts = getContracts(opts.chainId);
  if (!contracts.v3Quoter || !contracts.v3Router) {
    throw new Error(`Chain ${opts.chainId} (${chain.name}) does not have v3Quoter/v3Router configured.`);
  }

  if (opts.execute && chain.network !== "testnet" && !opts.allowMainnet) {
    throw new Error(
      `Refusing to --execute on non-testnet chain (${chain.name}, ${opts.chainId}) without --allow-mainnet.`,
    );
  }

  const rpcUrl = opts.rpcUrl ?? chain.rpcUrls[0];
  if (!rpcUrl) {
    throw new Error(`No RPC URL available for chain ${opts.chainId}`);
  }

  const provider = new JsonRpcProvider(rpcUrl, opts.chainId, { staticNetwork: true });
  const wallets = loadWallets(opts.wallets, opts.walletOffset, provider, opts.execute);

  const pools = opts.pool ? [opts.pool] : (SEEDED_POOLS[opts.chainId] ?? []);
  if (pools.length === 0) {
    throw new Error(`No native seeded pools found for chain ${opts.chainId}. Pass --pool <address>.`);
  }

  console.log(`Mode: ${opts.execute ? "EXECUTE (live transactions)" : "DRY-RUN (quote/latency simulation only)"}`);
  console.log(`Chain: ${chain.name} (${opts.chainId}, ${chain.network}) | RPC: ${rpcUrl}`);
  console.log(`Router: ${contracts.v3Router} | Quoter: ${contracts.v3Quoter}`);
  console.log(`Wallets: ${wallets.length} | Bursts per pool: ${opts.bursts} | Target pools: ${pools.length}`);

  const reports: PoolReport[] = [];
  for (const poolAddr of pools) {
    const r = await stressTestPool(
      poolAddr,
      opts,
      provider,
      contracts.v3Quoter,
      contracts.v3Router,
      wallets,
    );
    if (r) reports.push(r);
  }

  if (opts.outPath) {
    writeFileSync(
      opts.outPath,
      JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          chainId: opts.chainId,
          chainName: chain.name,
          mode: opts.execute ? "execute" : "dry-run",
          wallets: wallets.length,
          bursts: opts.bursts,
          reports,
        },
        null,
        2,
      ) + "\n",
    );
    console.log(`\nSaved JSON report to ${opts.outPath}`);
  }
}

main().catch((err) => {
  console.error("Fatal:", err instanceof Error ? err.message : err);
  process.exit(1);
});

process.on("uncaughtException", (err) => {
  const msg = err instanceof Error ? err.message : String(err);
  if (
    msg.includes("ECONNRESET") ||
    msg.includes("ETIMEDOUT") ||
    msg.includes("EPIPE") ||
    msg.includes("ENOTFOUND") ||
    msg.includes("EAI_AGAIN")
  ) {
    console.warn(`[WARN] Transient network/DNS error ignored: ${msg}`);
    return;
  }
  console.error("Uncaught exception:", err);
  process.exit(1);
});
