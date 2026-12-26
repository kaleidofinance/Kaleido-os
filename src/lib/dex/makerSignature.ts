import { ethers } from "ethers";

/** ERC-1271's "yes": the selector of isValidSignature(bytes32,bytes). */
const MAGIC = "0x1626ba7e";
const IFACE = new ethers.Interface([
  "function isValidSignature(bytes32,bytes) view returns (bytes4)",
]);

/**
 * Whether a contract wallet accepts a signature over an order's digest.
 *
 * `recoverMaker` cannot judge a smart account's signature, so those orders used to
 * be stored unchecked and anyone could post one in another wallet's name. "unknown"
 * means the chain could not be read; the caller keeps the order rather than refuse
 * a real one over an outage.
 */
export async function walletAcceptsSignature(
  provider: Pick<ethers.Provider, "getCode" | "call">,
  maker: string,
  digest: string,
  signature: string,
): Promise<"yes" | "no" | "unknown"> {
  let code: string;
  try {
    code = await provider.getCode(maker);
  } catch {
    return "unknown";
  }
  if (code === "0x") return "no";
  try {
    const out = await provider.call({
      to: maker,
      data: IFACE.encodeFunctionData("isValidSignature", [digest, signature]),
    });
    return out.slice(0, 10).toLowerCase() === MAGIC ? "yes" : "no";
  } catch (e) {
    return ethers.isError(e, "CALL_EXCEPTION") ? "no" : "unknown";
  }
}
