import { ethers } from "ethers";

/**
 * Who may see ATLAS in Kaleido. Server only: both settings are read at request
 * time and neither is NEXT_PUBLIC, so a change needs a restart and not a rebuild.
 *
 * Fails closed: off unless ATLAS_ENABLED is set, and with the switch on an empty
 * ATLAS_ALLOWLIST still lets nobody in.
 *
 * This decides what Kaleido shows. It does not prove who owns the address, and
 * ATLAS's own API is public, so it is not a security boundary.
 */
export const atlasEnabled = (): boolean =>
  process.env.ATLAS_ENABLED === "1" || process.env.ATLAS_ENABLED === "true";

export function atlasAllows(address: string | null | undefined): boolean {
  if (!atlasEnabled() || !address || !ethers.isAddress(address)) return false;
  const wanted = address.toLowerCase();
  return (process.env.ATLAS_ALLOWLIST ?? "")
    .split(",")
    .some((entry) => entry.trim().toLowerCase() === wanted);
}
