/**
 * Generates (if missing) `STRESS_TEST_MNEMONIC` in `.env`, derives N stress-test
 * wallets, and funds them with testnet gas + pool tokens from `DEPLOYER_PRIVATE_KEY`.
 *
 * Usage:
 *   npx tsx scripts/fund-stress-wallets.mts --chain 11155111 --wallets 5 --gas 0.1 --execute
 *   npx tsx scripts/fund-stress-wallets.mts --chain 11155111 --pool 0x04EfB41F6aCeCB6B1eB46be75A929cD5b42dC1e4 --wallets 5 --execute
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import {
  Contract,
  HDNodeWallet,
  JsonRpcProvider,
  Mnemonic,
  NonceManager,
  Wallet,
  formatUnits,
  getAddress,
  parseEther,
  parseUnits,
} from "ethers";
import { CHAINS_BY_ID } from "../src/constants/chains";
import { SEEDED_POOLS } from "../src/constants/registry";

function loadDotEnv(): void {
  if (!existsSync(".env")) return;
  for (const rawLine of readFileSync(".env", "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (!process.env[k]) process.env[k] = v;
  }
}
loadDotEnv();

const POOL_ABI = [
  "function token0() view returns (address)",
  "function token1() view returns (address)",
];

const ERC20_ABI = [
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address owner) view returns (uint256)",
  "function transfer(address to, uint256 amount) returns (bool)",
];

function ensureMnemonicInEnv(): string {
  const existing = process.env.STRESS_TEST_MNEMONIC?.trim();
  if (existing) return existing;

  const phrase = Wallet.createRandom().mnemonic?.phrase;
  if (!phrase) throw new Error("Failed to generate mnemonic");
  const entry = `\n# Auto-generated mnemonic for testnet pool stress-test wallets\nSTRESS_TEST_MNEMONIC="${phrase}"\n`;
  appendFileSync(".env", entry, "utf8");
  process.env.STRESS_TEST_MNEMONIC = phrase;
  console.log("Generated new STRESS_TEST_MNEMONIC and saved it to .env.");
  return phrase;
}

function parseArgs(argv: string[]) {
  const args = argv.slice(2);
  const getVal = (flag: string): string | undefined => {
    const idx = args.indexOf(flag);
    return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
  };
  const chainRaw = getVal("--chain");
  if (!chainRaw || !/^\d+$/.test(chainRaw)) {
    throw new Error("--chain <chainId> is required");
  }
  return {
    chainId: Number(chainRaw),
    pool: getVal("--pool") ? getAddress(getVal("--pool")!) : undefined,
    wallets: Number(getVal("--wallets") ?? "5"),
    gasPerWallet: getVal("--gas") ?? "0.1",
    pctOfDeployer: Number(getVal("--pct") ?? "2"), // total % of deployer token balance split across wallets
    execute: args.includes("--execute"),
    allowMainnet: args.includes("--allow-mainnet"),
  };
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv);
  const chain = CHAINS_BY_ID[opts.chainId];
  if (!chain) throw new Error(`Unknown chainId ${opts.chainId}`);
  if (opts.execute && chain.network !== "testnet" && !opts.allowMainnet) {
    throw new Error(`Refusing to --execute on non-testnet (${chain.name}) without --allow-mainnet`);
  }

  const pk = process.env.DEPLOYER_PRIVATE_KEY;
  if (!pk) throw new Error("DEPLOYER_PRIVATE_KEY not set in .env");

  const rpcUrl = chain.rpcUrls[0];
  if (!rpcUrl) throw new Error(`No RPC URL for chain ${opts.chainId}`);

  const provider = new JsonRpcProvider(rpcUrl, opts.chainId, { staticNetwork: true });
  const deployer = new NonceManager(new Wallet(pk, provider));
  const deployerAddr = await deployer.getAddress();

  const phrase = ensureMnemonicInEnv();
  const mnemonic = Mnemonic.fromPhrase(phrase);
  const targets: string[] = [];
  for (let i = 0; i < opts.wallets; i++) {
    targets.push(HDNodeWallet.fromMnemonic(mnemonic, `m/44'/60'/0'/0/${i}`).address);
  }

  console.log(`Chain: ${chain.name} (${opts.chainId}) | Mode: ${opts.execute ? "EXECUTE" : "DRY-RUN"}`);
  console.log(`Funder (DEPLOYER): ${deployerAddr}`);
  console.log(`Target stress-test wallets (${targets.length}):`);
  targets.forEach((a, i) => console.log(`  [W${i}] ${a}`));

  // 1. Fund native gas
  const targetGasWei = parseEther(opts.gasPerWallet);
  for (let i = 0; i < targets.length; i++) {
    const addr = targets[i];
    const bal = await provider.getBalance(addr);
    if (bal >= targetGasWei) {
      console.log(`  [Gas W${i}] Already has ${formatUnits(bal, 18)} ${chain.nativeCurrency.symbol} (>= ${opts.gasPerWallet}), skipping.`);
      continue;
    }
    const topUp = targetGasWei - bal;
    if (!opts.execute) {
      console.log(`  [Gas W${i}] DRY-RUN would send ${formatUnits(topUp, 18)} ${chain.nativeCurrency.symbol}`);
    } else {
      const tx = await deployer.sendTransaction({ to: addr, value: topUp });
      await tx.wait();
      console.log(`  [Gas W${i}] Sent ${formatUnits(topUp, 18)} ${chain.nativeCurrency.symbol} | tx=${tx.hash}`);
    }
  }

  // 2. Collect unique tokens from target pool(s)
  const pools = opts.pool ? [opts.pool] : (SEEDED_POOLS[opts.chainId] ?? []);
  const tokenSet = new Set<string>();
  for (const pAddr of pools) {
    const p = new Contract(pAddr, POOL_ABI, provider);
    const [t0, t1] = await Promise.all([p.token0() as Promise<string>, p.token1() as Promise<string>]);
    tokenSet.add(getAddress(t0));
    tokenSet.add(getAddress(t1));
  }

  console.log(`\nFunding ${tokenSet.size} pool tokens (${opts.pctOfDeployer}% of DEPLOYER balance split across ${targets.length} wallets):`);
  const totalBps = BigInt(Math.max(1, Math.round(opts.pctOfDeployer * 100)));

  for (const tokenAddr of tokenSet) {
    const token = new Contract(tokenAddr, ERC20_ABI, deployer);
    const [sym, decRaw, deployerBal] = await Promise.all([
      token.symbol().catch(() => tokenAddr.slice(0, 8)),
      token.decimals().catch(() => 18),
      token.balanceOf(deployerAddr) as Promise<bigint>,
    ]);
    const dec = Number(decRaw);
    const totalToDistribute = (deployerBal * totalBps) / 10_000n;
    const perWallet = totalToDistribute / BigInt(targets.length);

    if (perWallet <= 0n) {
      console.log(`  [${sym}] DEPLOYER balance too low (${formatUnits(deployerBal, dec)}), skipping.`);
      continue;
    }

    console.log(`  [${sym}] Sending ${formatUnits(perWallet, dec)} ${sym} per wallet...`);
    for (let i = 0; i < targets.length; i++) {
      const addr = targets[i];
      const existing = (await token.balanceOf(addr)) as bigint;
      if (existing >= perWallet) {
        console.log(`    [W${i}] Already has ${formatUnits(existing, dec)} ${sym}, skipping.`);
        continue;
      }
      const sendAmt = perWallet - existing;
      if (!opts.execute) {
        console.log(`    [W${i}] DRY-RUN would send ${formatUnits(sendAmt, dec)} ${sym}`);
      } else {
        const tx = await token.transfer(addr, sendAmt);
        await tx.wait();
        console.log(`    [W${i}] Sent ${formatUnits(sendAmt, dec)} ${sym} | tx=${tx.hash}`);
      }
    }
  }
}

main().catch((err) => {
  console.error("Fatal:", err instanceof Error ? err.message : err);
  process.exit(1);
});
