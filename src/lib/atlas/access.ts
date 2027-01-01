import { ethers } from "ethers";

/**
 * Whether Kaleido offers ATLAS: to every wallet, or to none. Server only, and read
 * at request time, so turning it off needs a restart and not a rebuild. Off unless
 * ATLAS_ENABLED is set.
 */
export const atlasEnabled = (): boolean =>
  process.env.ATLAS_ENABLED === "1" || process.env.ATLAS_ENABLED === "true";

export function atlasAllows(address: string | null | undefined): boolean {
  return atlasEnabled() && !!address && ethers.isAddress(address);
}
