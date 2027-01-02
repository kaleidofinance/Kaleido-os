/**
 * Canonical cross-chain registry. Single source of truth for chain IDs, RPCs,
 * explorers and icon lookups — verified against viem/chains (already a repo
 * dependency) and each chain's own docs, not invented.
 *
 * NOTHING IS DEPLOYED ANYWHERE TODAY. The contracts were rewritten and are
 * being redeployed from scratch, testnet first. `TESTNET_WAVE` in registry.ts is
 * the order and the single source for it — do not restate it here, because a
 * second copy is what went stale: this header used to name a five-chain order
 * (Arc first, Ethereum last) that is now close to the reverse of the real one,
 * which is ordered by how much has to be built before a chain is exercisable.
 * Abstract is no longer the home chain — it stays registered for balance reading
 * only.
 *
 * So every chain here is currently wired for wallet network-switching and the
 * omni-chain balance indexer (portfolio viewing), and none is tradable. Do not
 * read `tradable` alone as "you can trade here": it means "the Diamond is
 * *intended* to be here", and must be paired with `isDeployed()` from
 * registry.ts, which checks whether an address actually exists. `tradableChains()`
 * does exactly that and is the function UI should gate on.
 */

export interface ChainMeta {
  id: number;
  name: string;
  shortName: string;
  network: "mainnet" | "testnet";
  /** Chain id of the counterpart network (mainnet<->testnet), if it exists. */
  pairChainId?: number;
  nativeCurrency: { name: string; symbol: string; decimals: number };
  rpcUrls: string[];
  blockExplorer: { name: string; url: string };
  /** Icon id/chainId to pass to @web3icons/react's <NetworkIcon />. */
  iconId: string;
  /** Fallback dot color when the icon library has no asset yet. */
  color: string;
  /**
   * True where the Kaleido Diamond is *intended* to live. NOT a deployment
   * check on its own — nothing is deployed anywhere yet. Pair it with
   * `isDeployed()` from registry.ts, or just use `tradableChains()`, which
   * ands the two together.
   */
  tradable?: boolean;
  /**
   * True for a mainnet chain we have announced but not launched on yet. It is
   * the "Coming soon" gate: such a chain shows in the switcher for the roadmap
   * but cannot be switched to, and testnet-only surfaces stay hidden until it
   * ships. Arc is the exception — the launch chain — so it carries no flag even
   * though its Diamond is not deployed yet. Read it through `isComingSoon()` in
   * registry.ts, which also clears the flag the moment `isDeployed()` turns true,
   * so a chain going live needs no edit here.
   */
  comingSoon?: boolean;
}

/*
 * Order is the display order. NetworkSelector and TokenSelector both partition
 * this array by `network` and otherwise preserve it, so the sequence here is
 * what a user reads top to bottom — which makes it a product decision, not a
 * filing convention.
 *
 * Launch order first — Arc, Robinhood, Base, BNB, Ethereum, the five where the
 * Diamond is going — then the read-only chains, then Abstract last. Arc leads
 * because it is the mainnet we are launching on; the other four carry
 * `comingSoon` until their Diamond ships (see the field's note), so they read as
 * the roadmap below Arc rather than as places to switch to. Abstract used to
 * lead this list from when it was the home chain; leaving it there pointed every
 * user at the one mainnet entry that says "Balances only" before they reached a
 * single tradable chain.
 */
export const CHAINS: ChainMeta[] = [
  // ---- Arc (Circle's stablecoin L1) — mainnet live 2026-09-16, paired testnet ----
  {
    id: 5042,
    name: "Arc",
    shortName: "Arc",
    network: "mainnet",
    pairChainId: 5042002,
    /* USDC is Arc's native gas token, 18-dec at the native slot; the 0x3600…
       predeploy is its 6-dec ERC20 face. See the arc-usdc-is-the-gas-token note.
       chainId 5042 confirmed on both endpoints (0x13b2). rpc.mainnet.arc.io is
       [0] because it answers eth_blockNumber and getLogs; rpc.arc-scan.org (the
       explorer's node) returns the right chainId but was measured "unreachable"
       on a block read 2026-09-16, so it is the fallback, not the primary. */
    nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 },
    /* Several endpoints so FailoverJsonRpcProvider has a healthy node to rotate
       to when one throttles — Arc's public RPCs rate-limit under the pool
       sweep's fan-out, and one dead endpoint stalled the whole table. All five
       below were verified live (chainId 0x13b2). rpc.mainnet.arc.io leads (the
       official node); the third-party gateways (dRPC, publicnode, Tenderly,
       thirdweb) follow; the flaky explorer node is demoted to last. */
    rpcUrls: [
      "https://rpc.mainnet.arc.io",
      "https://arc.drpc.org",
      "https://arc-rpc.publicnode.com",
      "https://arc.gateway.tenderly.co",
      "https://5042.rpc.thirdweb.com",
      "https://rpc.arc-scan.org",
    ],
    blockExplorer: { name: "ArcScan", url: "https://arc-scan.org" },
    iconId: "arc",
    color: "#5546ff",
    tradable: true,
  },
  {
    id: 5042002,
    name: "Arc Testnet",
    shortName: "Arc Testnet",
    network: "testnet",
    pairChainId: 5042,
    nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 },
    rpcUrls: [
      "https://arc-testnet.drpc.org",
      "https://arc-testnet-rpc.publicnode.com",
      "https://5042002.rpc.thirdweb.com",
      "https://rpc.testnet.arc.network",
    ],
    blockExplorer: { name: "ArcScan", url: "https://testnet.arcscan.app" },
    iconId: "arc",
    color: "#5546ff",
    tradable: true,
  },

  // ---- Kinetiq Elysium (Arbitrum Orbit L2 settling to HyperEVM) ---------
  // Elysium mainnet (99901) and testnet (99801) are paired; keep both explicit
  // so neither can be confused with the unrelated legacy Elysium network (1339).
  {
    id: 99901,
    name: "Elysium",
    shortName: "Elysium",
    network: "mainnet",
    pairChainId: 99801,
    nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
    rpcUrls: ["https://rpc.elysium.kinetiq.xyz"],
    blockExplorer: {
      name: "Elysium Explorer",
      url: "https://elysium.kinetiq.xyz/explorer",
    },
    iconId: "elysium",
    color: "#6ee7b7",
    tradable: true,
  },
  {
    id: 99801,
    name: "Elysium Testnet",
    shortName: "Elysium",
    network: "testnet",
    pairChainId: 99901,
    nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
    rpcUrls: ["https://testnet-rpc.elysium.kinetiq.xyz"],
    blockExplorer: {
      name: "Elysium Explorer",
      url: "https://elysium.kinetiq.xyz/testnet-explorer",
    },
    iconId: "elysium",
    color: "#6ee7b7",
    tradable: true,
  },

  // ---- Robinhood Chain (Arbitrum Orbit L2, launched 2025) ----
  {
    id: 4663,
    name: "Robinhood Chain",
    shortName: "Robinhood",
    network: "mainnet",
    pairChainId: 46630,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: ["https://rpc.mainnet.chain.robinhood.com"],
    blockExplorer: {
      name: "Blockscout",
      url: "https://robinhoodchain.blockscout.com",
    },
    iconId: "robinhood",
    color: "#00c805",
    tradable: true,
  },
  {
    id: 46630,
    name: "Robinhood Chain Testnet",
    shortName: "Robinhood",
    network: "testnet",
    pairChainId: 4663,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: ["https://rpc.testnet.chain.robinhood.com"],
    blockExplorer: {
      name: "Blockscout",
      url: "https://explorer.testnet.chain.robinhood.com",
    },
    iconId: "robinhood",
    color: "#00c805",
    tradable: true,
  },

  // ---- Base ----
  {
    id: 8453,
    name: "Base",
    shortName: "Base",
    network: "mainnet",
    pairChainId: 84532,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: ["https://mainnet.base.org"],
    blockExplorer: { name: "Basescan", url: "https://basescan.org" },
    iconId: "base",
    color: "#0052ff",
    tradable: true,
    comingSoon: true,
  },
  {
    id: 84532,
    name: "Base Sepolia",
    shortName: "Base Sepolia",
    network: "testnet",
    pairChainId: 8453,
    nativeCurrency: { name: "Sepolia Ether", symbol: "ETH", decimals: 18 },
    /* sepolia.base.org answers getLogs for 200 blocks at most, so it is second.
       Not tenderly's gateway: it refuses eth_sendRawTransaction. */
    rpcUrls: [
      "https://base-sepolia-rpc.publicnode.com",
      "https://sepolia.base.org",
    ],
    blockExplorer: { name: "Basescan", url: "https://sepolia.basescan.org" },
    iconId: "base-sepolia",
    color: "#0052ff",
    tradable: true,
  },

  // ---- BNB Smart Chain ----
  {
    id: 56,
    name: "BNB Smart Chain",
    shortName: "BSC",
    network: "mainnet",
    pairChainId: 97,
    nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 },
    /* publicnode leads. thirdweb and rpc.ankr.com are unkeyed and rate-limit
       by IP, so from Vercel's shared egress they answer 429 rather than data —
       the same failure that took out server reads on chains 11155111 and 97,
       and what reached a BSC user as an approve dead-ending on ethers'
       "missing response for request". publicnode is keyless but not throttled
       that way; the two BNB-run nodes stay as failover. If a keyed BSC RPC is
       ever provisioned, put it at [0]. */
    rpcUrls: [
      "https://bsc-rpc.publicnode.com",
      "https://bsc-dataseed.bnbchain.org",
      "https://bsc-dataseed1.defibit.io",
      "https://1rpc.io/bnb",
    ],
    blockExplorer: { name: "BscScan", url: "https://bscscan.com" },
    iconId: "binance-smart-chain",
    color: "#f0b90b",
    tradable: true,
  },
  {
    id: 97,
    name: "BNB Smart Chain Testnet",
    shortName: "BSC Testnet",
    network: "testnet",
    pairChainId: 56,
    nativeCurrency: { name: "BNB", symbol: "tBNB", decimals: 18 },
    rpcUrls: [
      /* Only [0] is ever used. `providerForChain` (config/provider.ts:170) and
         push-watcher.mjs:184 both read `rpcUrls[0]` and nothing rotates, so the
         two below are measured-good alternates for a human to promote — not a
         fallback that covers a failing primary. Ordering is the whole mechanism.

         The bnbchain data-seed node was [0] and refuses eth_getLogs outright —
         measured 2026-08-27, both -1-s1 and -2-s1, returning `-32005 limit
         exceeded` for a span of ONE block as readily as for 5,000. A blanket
         refusal of the method, not a range cap, so no amount of chunking reaches
         it; the push-watcher failed every scheduled run on this.

         It is demoted rather than dropped because it is not broken for the app:
         measured 2026-08-28, all three serve eth_chainId, eth_blockNumber,
         eth_getBalance and eth_call, and the seed node was the fastest of the
         three on the last two. That is what makes this reorder safe beyond the
         watcher — [0] is also every app read on chain 97 via
         `providerForChain(97)`, and thirdweb answers all four. publicnode threw
         `fetch failed` twice on first measurement and 8/8 clean on re-measure,
         so it is transient, which was the second reason it sat at [1] and not
         [0].

         PROMOTED TO [0] on 2026-09-09, reversing that, on information the
         measurement above could not have had: thirdweb's public RPC is UNKEYED
         and rate-limits by IP, and from Vercel — one shared IP for every request
         — it answers 429 rather than data. That is what it did on chain 11155111
         the same day, taking out every server-side read there at once (see the
         Sepolia entry). Chain 97 dials the same unkeyed host and carries the
         same exposure, so this is a latent outage being closed, not one being
         reacted to.

         Re-measured 2026-09-09, publicnode is clean and beats thirdweb on all
         four methods: same chainId, same height, same eth_call and balance,
         faster on each — and it serves a 10,000-block eth_getLogs span where
         thirdweb refuses anything over 1,000 (-32005), which matters to the
         push-watcher this ordering was originally chosen for. The transient
         `fetch failed` has not reappeared across two re-measurements. */
      "https://bsc-testnet-rpc.publicnode.com",
      "https://97.rpc.thirdweb.com",
      "https://data-seed-prebsc-1-s1.bnbchain.org:8545",
    ],
    blockExplorer: { name: "BscScan", url: "https://testnet.bscscan.com" },
    iconId: "binance-smart-chain-testnet",
    color: "#f0b90b",
    tradable: true,
  },

  // ---- Ink (Kraken's OP Stack L2) ----
  {
    id: 57073,
    name: "Ink",
    shortName: "Ink",
    network: "mainnet",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    /* All four answered chainId 0xdef1 on 2027-01-02. publicnode leads because it
       serves a 50,000-block eth_getLogs; Ink's own node refuses 9,999. */
    rpcUrls: [
      "https://ink-rpc.publicnode.com",
      "https://ink.gateway.tenderly.co",
      "https://rpc-gel.inkonchain.com",
      "https://57073.rpc.thirdweb.com",
    ],
    blockExplorer: {
      name: "Ink Explorer",
      url: "https://explorer.inkonchain.com",
    },
    iconId: "ink",
    color: "#7132f5",
    tradable: true,
  },

  // ---- Ethereum ----
  {
    id: 1,
    name: "Ethereum",
    shortName: "Ethereum",
    network: "mainnet",
    pairChainId: 11155111,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: ["https://eth.merkle.io", "https://cloudflare-eth.com"],
    blockExplorer: { name: "Etherscan", url: "https://etherscan.io" },
    iconId: "ethereum",
    color: "#627eea",
    tradable: true,
    comingSoon: true,
  },
  {
    id: 11155111,
    name: "Sepolia",
    shortName: "Sepolia",
    network: "testnet",
    pairChainId: 1,
    nativeCurrency: { name: "Sepolia Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: [
      /* publicnode is [0] since 2026-09-09, and that ordering came out of a
         production outage rather than a preference.

         The thirdweb endpoint below is UNKEYED, and thirdweb rate-limits its
         public RPC by IP. From a browser that is one visitor's IP and invisible;
         from Vercel it is ONE shared IP serving every request, and it answers
         429 — "You are using a public RPC with rate limits, to lift those limits
         you can obtain an api key". That took out every server-side read on this
         chain at once: /api/market/overview's kfUSD-supply and pooled-KLD legs
         and the whole lending book behind /borrow. It surfaced the day the book
         started reading the chain (PR #56) because nothing server-side had asked
         this endpoint for much before — the limit was always there.

         Measured side by side that day, publicnode wins on every axis the app
         uses: same chainId, same block height, same eth_call result, same
         balance; faster on all four; and eth_getLogs serves a 10,000-block span
         where thirdweb refuses anything over 1,000 with -32005, which is the
         range ceiling this repo has had to chunk around elsewhere.

         Was https://rpc.sepolia.org, which serves an Apache 404 to a JSON-RPC
         POST rather than failing as a node — measured 2026-08-25. A fallback
         that answers HTML is worse than no fallback: ethers reports a parse
         error, not an unreachable endpoint. */
      "https://ethereum-sepolia-rpc.publicnode.com",
      /* Correct, just limited without a key — kept as the measured-good
         alternate. Promoting it back means keying it first. */
      "https://11155111.rpc.thirdweb.com",
    ],
    blockExplorer: { name: "Etherscan", url: "https://sepolia.etherscan.io" },
    iconId: "sepolia",
    color: "#627eea",
    tradable: true,
  },

  // ---- Already indexed by the omni-chain balance reader; kept for parity ----
  {
    id: 137,
    name: "Polygon",
    shortName: "Polygon",
    network: "mainnet",
    nativeCurrency: { name: "POL", symbol: "POL", decimals: 18 },
    rpcUrls: ["https://polygon-rpc.com"],
    blockExplorer: { name: "PolygonScan", url: "https://polygonscan.com" },
    iconId: "polygon",
    color: "#8247e5",
  },
  {
    id: 42161,
    name: "Arbitrum One",
    shortName: "Arbitrum",
    network: "mainnet",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: ["https://arb1.arbitrum.io/rpc"],
    blockExplorer: { name: "Arbiscan", url: "https://arbiscan.io" },
    iconId: "arbitrum-one",
    color: "#12aaff",
  },
  {
    id: 999,
    name: "Hyperliquid",
    shortName: "Hyperliquid",
    network: "mainnet",
    nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
    rpcUrls: ["https://rpc.hyperliquid.xyz/evm"],
    blockExplorer: {
      name: "Hyperliquid Explorer",
      url: "https://hyperliquid.cloud.blockscout.com",
    },
    iconId: "hyperliquid",
    color: "#97fce4",
  },

  // ---- Zero (LayerZero L1) — mainnet Nov 30, 2026 (Day-1 trading announced) --
  {
    id: 33002,
    name: "Zero",
    shortName: "Zero",
    network: "mainnet",
    nativeCurrency: { name: "LayerZero", symbol: "ZRO", decimals: 18 },
    rpcUrls: process.env.NEXT_PUBLIC_ZERO_RPC_URL
      ? [process.env.NEXT_PUBLIC_ZERO_RPC_URL]
      : ["https://public.evm.zero.layerzero.network"],
    blockExplorer: { name: "LayerZero Scan", url: "https://layerzeroscan.com" },
    iconId: "zero",
    color: "#6ee7a8",
    tradable: true,
    comingSoon: true,
  },

  // ---- Abstract, last (deprioritised: balance reading only, never tradable) --
  {
    id: 2741,
    name: "Abstract",
    shortName: "Abstract",
    network: "mainnet",
    pairChainId: 11124,
    nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
    rpcUrls: ["https://api.mainnet.abs.xyz"],
    blockExplorer: { name: "Abscan", url: "https://abscan.org" },
    iconId: "abstract",
    color: "#00b383",
  },
  {
    id: 11124,
    name: "Abstract Testnet",
    shortName: "Abstract",
    network: "testnet",
    pairChainId: 2741,
    nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
    rpcUrls: ["https://api.testnet.abs.xyz"],
    blockExplorer: { name: "Abscan", url: "https://explorer.testnet.abs.xyz" },
    iconId: "abstract-sepolia",
    color: "#00b383",
  },
];

export const CHAINS_BY_ID: Record<number, ChainMeta> = Object.fromEntries(
  CHAINS.map((c) => [c.id, c]),
);

/**
 * There is deliberately no DEFAULT_CHAIN_ID.
 *
 * It used to be 11124 (Abstract Testnet), which is now neither the home chain
 * nor deployed. Any constant of this shape is a guess that outlives the reason
 * for it: the previous one silently sent reads, `chainId ?? DEFAULT` fallbacks
 * and the agent's token resolution to a chain the app had moved off, and none
 * of those call sites failed — they just produced answers about the wrong
 * chain.
 *
 * Callers should use the wallet's connected chain and handle "not connected"
 * or "not deployed here" explicitly. `isDeployed()` in registry.ts is the check
 * for the latter.
 *
 * The one exception is `READ_ONLY_CHAIN_ID` in config/provider.ts, and it is an
 * exception because it is not a fallback: the read-only provider has no wallet
 * to ask, so configuration is the only thing that can name its chain. It is
 * configured via `NEXT_PUBLIC_READ_CHAIN_ID`, and its own default is private to
 * that module precisely so it cannot be borrowed as the constant this comment
 * refuses.
 */

/** Chains where the Diamond is *intended* to live. Not a deployment check —
 * every entry is still undeployed today. Use `tradableChains()` from
 * registry.ts to get the ones a user can actually trade on. */
export const INTENDED_TRADABLE_CHAIN_IDS = CHAINS.filter((c) => c.tradable).map(
  (c) => c.id,
);

export const getChainMeta = (
  chainId: number | undefined,
): ChainMeta | undefined =>
  chainId === undefined ? undefined : CHAINS_BY_ID[chainId];

/** Builds a thirdweb Chain object from the registry, for wallet network switching. */
export function toThirdwebChainOptions(meta: ChainMeta) {
  return {
    id: meta.id,
    name: meta.name,
    rpc: meta.rpcUrls[0],
    nativeCurrency: meta.nativeCurrency,
    blockExplorers: [
      { name: meta.blockExplorer.name, url: meta.blockExplorer.url },
    ],
    testnet: meta.network === "testnet" ? (true as const) : undefined,
  };
}
