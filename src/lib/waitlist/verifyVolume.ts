/** The parts of the volume tasks' Verify button the browser and server share.
 *  The on-chain rules live in verifySwap.ts, which is server-side only. */

export const MAX_VERIFY_TXS = 20;

/** The page signs this and the API rebuilds it, so it lives in one place. */
export const verifyVolumeMessage = (address: string) =>
  `Verify my Kaleido swap volume for wallet ${address}.`;

/** Every transaction hash in pasted text: bare hashes or explorer links. */
export function parseTxHashes(text: string): string[] {
  const found = text.match(/0x[0-9a-fA-F]{64}(?![0-9a-fA-F])/g) ?? [];
  return [...new Set(found.map((h) => h.toLowerCase()))];
}

export interface VerifyResult {
  hash: string;
  status: "counted" | "already" | "rejected" | "retry";
  usd?: number;
  reason?: string;
}

const usd = (n: number) =>
  `$${n.toLocaleString(undefined, { maximumFractionDigits: 2 })}`;

/** One line telling the user what their Verify press did. */
export function describeVerify(results: readonly VerifyResult[]): string {
  const counted = results.filter((r) => r.status === "counted");
  const already = results.filter((r) => r.status === "already");
  const refused = results.filter((r) => r.status === "rejected" || r.status === "retry");
  const why = [...new Set(refused.map((r) => r.reason).filter(Boolean))].join(", ");
  const missed = refused.length
    ? ` ${refused.length} not counted: ${why}.${
        refused.some((r) => r.status === "retry") ? " Try those again shortly." : ""
      }`
    : "";
  if (counted.length > 0) {
    const total = counted.reduce((s, r) => s + (r.usd ?? 0), 0);
    return `Added ${usd(total)} from ${counted.length} swap${counted.length === 1 ? "" : "s"}. Your tasks update in about a minute.${missed}`;
  }
  if (already.length > 0)
    return `${already.length === 1 ? "That swap is" : "Those swaps are"} already in your volume.${missed}`;
  return missed.trim() || "No swaps found.";
}
