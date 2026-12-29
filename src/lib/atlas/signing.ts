import { ethers } from "ethers";
import { address, text, uint, vlq } from "./bytes";
import { STATEMENT_TYPE, type EncodedCommand, type Statement, type Types } from "./commands";

/**
 * Turning a command into the signed bytes ATLAS accepts.
 *
 * Two chain IDs are involved and mixing them up is the easy mistake. The ATLAS
 * chain ID (33003) is a field inside what is signed. The domain chain ID is
 * whatever chain the wallet is on, so nobody has to switch networks to sign; it
 * travels in the envelope so the server can rebuild the domain.
 */
export type SaltKind = "transaction" | "message";
const SALT: Record<SaltKind, string> = {
  transaction: ethers.id("atlas"),
  message: ethers.id("atlas/message"),
};

export const atlasDomain = (kind: SaltKind, domainChainId: bigint | number) => ({
  name: "atlas",
  version: "1",
  chainId: BigInt(domainChainId),
  salt: SALT[kind],
});

const TYPED = 0x11;

/**
 * r, s, v the way ATLAS wants them: v as 0 or 1, s in the lower half of the
 * curve. Also checks the signature is really `signer`'s. A smart-contract wallet
 * fails here with a clear message instead of at ATLAS with "Invalid signature".
 */
export function atlasSignature(raw: string, digest: string, signer: string): string {
  const notPlain = new Error(
    "This wallet's signature isn't a plain wallet signature. ATLAS doesn't support smart-contract wallets.",
  );
  if (!ethers.isHexString(raw, 65)) throw notPlain;
  const r = ethers.dataSlice(raw, 0, 32);
  let s = BigInt(ethers.dataSlice(raw, 32, 64));
  let v = Number(ethers.dataSlice(raw, 64));
  if (v >= 27) v -= 27;
  if (v !== 0 && v !== 1) throw notPlain;
  if (s > ethers.N / BigInt(2)) {
    s = ethers.N - s;
    v = 1 - v;
  }
  const sHex = ethers.toBeHex(s, 32);
  let recovered = "";
  try {
    recovered = ethers.recoverAddress(digest, { r, s: sHex, v: v + 27 });
  } catch {
    throw notPlain;
  }
  if (recovered.toLowerCase() !== signer.toLowerCase()) throw notPlain;
  return ethers.concat([r, sHex, uintHex(v)]);
}
const uintHex = (n: number) => "0x" + uint(n, 1);

/** `value` one above the slot's last accepted nonce; `expiresAt` in Unix seconds, at most 14 days out. */
export interface GaplessNonce {
  value: bigint | number;
  expiresAt: number;
}

export interface TransactionInput {
  /** The ATLAS chain ID, from config or `atlas.getVersion`. */
  atlasChainId: number;
  /** The chain the signing wallet is on. */
  domainChainId: bigint | number;
  signer: string;
  /** Defaults to the account the command names. For an owner command on a sub-account, pass Main. */
  authority?: string;
  nonce: GaplessNonce;
  command: EncodedCommand;
}

export interface TypedPayload {
  domain: ReturnType<typeof atlasDomain>;
  types: Types;
  value: Record<string, unknown>;
}

export interface Unsigned {
  typed: TypedPayload;
  /** What gets signed. For a transaction it is also the `txId`: keep it before sending. */
  digest: string;
  /** The final bytes once the wallet's signature is in. */
  seal(signature: string): string;
}

const digestOf = (t: TypedPayload) =>
  ethers.TypedDataEncoder.hash(t.domain, t.types, t.value);

export function buildTransaction(t: TransactionInput): Unsigned {
  const { command: c } = t;
  const authority = t.authority ?? c.account;
  const suffix = c.variants.map((v) => `_${v}`).join("");
  const txType = `Transaction_Gapless${suffix}`;
  const nonce = BigInt(t.nonce.value);
  const types: Types = {
    AtlasTransaction: [
      { type: "uint8", name: "txType" },
      { type: "bytes1", name: "sigSuite" },
      { type: txType, name: "transaction" },
    ],
    [txType]: [
      { type: "uint32", name: "chainId" },
      { type: "address", name: "authority" },
      { type: "address", name: "signer" },
      { type: "Nonce_Gapless", name: "nonce" },
      { type: "bytes2", name: "selector" },
      { type: c.name + suffix, name: "command" },
    ],
    Nonce_Gapless: [
      { type: "bool", name: "Gapless" },
      { type: "uint64", name: "gapless_nonce" },
      { type: "uint64", name: "expires_at" },
    ],
    ...c.types,
  };
  const typed: TypedPayload = {
    domain: atlasDomain("transaction", t.domainChainId),
    types,
    value: {
      txType: 0,
      sigSuite: uintHex(TYPED),
      transaction: {
        chainId: t.atlasChainId,
        authority,
        signer: t.signer,
        nonce: { Gapless: true, gapless_nonce: nonce, expires_at: BigInt(t.nonce.expiresAt) },
        selector: c.selector,
        command: c.value,
      },
    },
  };
  const head =
    "00" +
    uint(TYPED, 1) +
    uint(t.atlasChainId, 4) +
    address(authority) +
    address(t.signer) +
    "00" +
    uint(nonce, 8) +
    uint(t.nonce.expiresAt, 8) +
    c.selector.slice(2) +
    c.body;
  return sealed(typed, head, t.domainChainId, t.signer);
}

function sealed(
  typed: TypedPayload,
  head: string,
  domainChainId: bigint | number,
  signer: string,
): Unsigned {
  const digest = digestOf(typed);
  return {
    typed,
    digest,
    seal: (signature) =>
      "0x" +
      head +
      uint(domainChainId, 8) +
      vlq(65) +
      atlasSignature(signature, digest, signer).slice(2),
  };
}

const TERMS_SELECTOR = "0xad67";

/** Accepting a new version of ATLAS's terms, for a wallet that is already open. */
export function buildTermsAcceptance(t: {
  atlasChainId: number;
  domainChainId: bigint | number;
  signer: string;
  wallet: string;
  statements: Statement[];
  /** Unix seconds, at most one day ahead. */
  expiresAt: number;
}): Unsigned {
  const typed: TypedPayload = {
    domain: atlasDomain("message", t.domainChainId),
    types: {
      TermsAcceptance: [
        { type: "bytes1", name: "sigSuite" },
        { type: "bytes2", name: "selector" },
        { type: "uint32", name: "chainId" },
        { type: "address", name: "wallet" },
        { type: "Statement[]", name: "statements" },
        { type: "uint64", name: "expiresAt" },
      ],
      Statement: STATEMENT_TYPE,
    },
    value: {
      sigSuite: uintHex(TYPED),
      selector: TERMS_SELECTOR,
      chainId: t.atlasChainId,
      wallet: t.wallet,
      statements: t.statements,
      expiresAt: t.expiresAt,
    },
  };
  const head =
    "00" +
    uint(TYPED, 1) +
    uint(t.atlasChainId, 4) +
    address(t.signer) +
    TERMS_SELECTOR.slice(2) +
    address(t.wallet) +
    vlq(t.statements.length) +
    t.statements.map((s) => text(s.label) + text(s.value)).join("") +
    uint(t.expiresAt, 8);
  return sealed(typed, head, t.domainChainId, t.signer);
}

/**
 * Signing in for private data: `SignIn` on the account WebSocket, `Login` over
 * HTTP. The scope differs, so one can never be replayed as the other. Here the
 * sealed result is just the 65-byte signature; the rest is sent as JSON.
 */
export function buildSignIn(t: {
  kind: "SignIn" | "Login";
  atlasChainId: number;
  domainChainId: bigint | number;
  account: string;
  challenge: string;
  /** Defaults to the account. A login may also be signed by a bound key. */
  signer?: string;
}): Unsigned {
  const typed: TypedPayload = {
    domain: atlasDomain("message", t.domainChainId),
    types: {
      [t.kind]: [
        { type: "uint32", name: "chainId" },
        { type: "address", name: "sender" },
        { type: "bytes32", name: "challenge" },
        { type: "bytes32", name: "scopeHash" },
      ],
    },
    value: {
      chainId: t.atlasChainId,
      sender: t.account,
      challenge: t.challenge,
      scopeHash: ethers.id(t.kind === "SignIn" ? "indexer.read" : "atlas.session"),
    },
  };
  const digest = digestOf(typed);
  return {
    typed,
    digest,
    seal: (signature) => atlasSignature(signature, digest, t.signer ?? t.account),
  };
}

/** Asks the wallet to sign, and returns the bytes to send with their `txId`. */
export async function signAtlas(
  signer: Pick<ethers.Signer, "signTypedData">,
  unsigned: Unsigned,
): Promise<{ raw: string; digest: string }> {
  const { domain, types, value } = unsigned.typed;
  return {
    raw: unsigned.seal(await signer.signTypedData(domain, types, value)),
    digest: unsigned.digest,
  };
}
