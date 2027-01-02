import { ethers } from "ethers";

/**
 * Which service moves money to and from ATLAS for a wallet, or none. Server only,
 * read at request time, so switching needs a restart and not a rebuild.
 *
 * - LAYERZERO_API_KEY with ATLAS_LAYERZERO set to "all", or to a comma-separated
 *   list of wallets while it is being tried out.
 * - ATLAS_RELAY=1 for Relay. Off since Relay was exploited on 2027-01-01.
 */
export type FundingRoute = "layerzero" | "relay";

export const FUNDING_PAUSED =
  "Top-ups and withdrawals are paused because of a security problem at Relay, the service that moves the money. Your ATLAS balance isn't held by Relay, and you can still trade with it.";

export function fundingRoute(user: string): FundingRoute | null {
  const on = (process.env.ATLAS_LAYERZERO ?? "").toLowerCase().split(",").map((x) => x.trim());
  if (process.env.LAYERZERO_API_KEY && (on.includes("all") || (ethers.isAddress(user) && on.includes(user.toLowerCase()))))
    return "layerzero";
  return process.env.ATLAS_RELAY === "1" ? "relay" : null;
}
