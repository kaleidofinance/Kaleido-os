/**
 * Where ATLAS lives and who Kaleido is on it.
 *
 * Deliberately not in the chain registry. ATLAS takes no contract calls and no
 * transactions from a wallet: every action is a signed message posted to its API,
 * so anything that iterates EVM chains would get it wrong.
 */
export interface AtlasNetwork {
  name: "mainnet" | "testnet";
  api: string;
  ws: string;
  /** The Atlas chain ID every write signs. NOT the wallet's chain; see typed.ts. */
  chainId: number;
}

export const ATLAS_MAINNET: AtlasNetwork = {
  name: "mainnet",
  api: "https://api.atlas.layerzero.network",
  ws: "wss://ws.atlas.layerzero.network",
  chainId: 33003,
};

/** For checking signing code only. The app itself always uses mainnet. */
export const ATLAS_TESTNET: AtlasNetwork = {
  name: "testnet",
  api: "https://testnet.atlas.layerzero.network",
  ws: "wss://testnet.atlas.layerzero.network",
  chainId: 43003,
};

/**
 * Kaleido's two public identifiers. They look alike and are not interchangeable:
 * the Builder ID goes on orders and on Enable Trading, the Account ID receives
 * payouts and is what `atlas.getBuilder` is asked about. A fee sent under the
 * wrong one cannot be paid. `npm run atlas:check` asks mainnet whether they match.
 */
export const KALEIDO_BUILDER_ID = "0xb90cf397d3dec519557b20f2a5d303c619d55592";
export const KALEIDO_BUILDER_ACCOUNT_ID = "0x0ce7f8aeaad60b9e19acbe9803518182adc351bc";

/**
 * What Kaleido charges on a perp trade, in bps of the position, to open and to
 * close. It can go up to the cap below without anyone signing again.
 */
export const KALEIDO_PERP_FEE_BPS = "0";
/**
 * The most a user agrees to when they enable trading: 2 bps is 0.02%. Raising this
 * one makes every user sign Enable Trading again.
 */
export const KALEIDO_PERP_FEE_CAP_BPS = "2";

/** ATLAS's ceilings on a Builder Fee, in bps. */
export const MAX_BUILDER_FEE_BPS = { perp: "10", spot: "100" } as const;
