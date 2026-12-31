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
/** `oms` is ATLAS's service that holds take-profit and stop-loss orders. */
export type SaltKind = "transaction" | "message" | "oms" | "omsMessage";
const SALT: Record<SaltKind, string> = {
  transaction: ethers.id("atlas"),
  message: ethers.id("atlas/message"),
  oms: ethers.id("atlas/oms"),
  omsMessage: ethers.id("atlas/oms/message"),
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
/** A timestamp nonce: the time of signing packed into a u64. See `nextTimestampNonce`. */
export interface IncreasingNonce {
  timestamp: bigint;
}

/**
 * The next nonce for a timestamp slot, on channel 0. ATLAS drops the request once
 * its time is 60 seconds old, so take one just before asking for the signature.
 */
export function nextTimestampNonce(nowMs: number, last = BigInt(0)): bigint {
  const now = BigInt(Math.floor(nowMs)) << BigInt(18);
  const after = last + BigInt(256);
  return now > after ? now : after;
}

export interface TransactionInput {
  /** The ATLAS chain ID, from config or `atlas.getVersion`. */
  atlasChainId: number;
  /** The chain the signing wallet is on. */
  domainChainId: bigint | number;
  signer: string;
  /** Defaults to the account the command names. For an owner command on a sub-account, pass Main. */
  authority?: string;
  nonce: GaplessNonce | IncreasingNonce;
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
  const mode = "timestamp" in t.nonce ? "Increasing" : "Gapless";
  const txType = `Transaction_${mode}${suffix}`;
  const nonce =
    "timestamp" in t.nonce
      ? {
          fields: [
            { type: "bool", name: "Increasing" },
            { type: "uint64", name: "time_stamp_nonce" },
          ],
          value: { Increasing: true, time_stamp_nonce: t.nonce.timestamp } as Record<string, unknown>,
          bytes: "01" + uint(t.nonce.timestamp, 8),
        }
      : {
          fields: [
            { type: "bool", name: "Gapless" },
            { type: "uint64", name: "gapless_nonce" },
            { type: "uint64", name: "expires_at" },
          ],
          value: {
            Gapless: true,
            gapless_nonce: BigInt(t.nonce.value),
            expires_at: BigInt(t.nonce.expiresAt),
          } as Record<string, unknown>,
          bytes: "00" + uint(t.nonce.value, 8) + uint(t.nonce.expiresAt, 8),
        };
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
      { type: `Nonce_${mode}`, name: "nonce" },
      { type: "bytes2", name: "selector" },
      { type: c.name + suffix, name: "command" },
    ],
    [`Nonce_${mode}`]: nonce.fields,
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
        nonce: nonce.value,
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
    nonce.bytes +
    c.selector.slice(2) +
    c.body;
  return sealed(typed, head, t.domainChainId, t.signer);
}

/** A take-profit or stop-loss command: the same envelope, signed as a plainer struct under its own domain. */
export function buildAdvanced(t: Omit<TransactionInput, "nonce" | "authority"> & { nonce: GaplessNonce }): Unsigned {
  const { command: c } = t;
  const typed: TypedPayload = {
    domain: atlasDomain("oms", t.domainChainId),
    types: {
      Transaction: [
        { type: "uint32", name: "chainId" },
        { type: "address", name: "authority" },
        { type: "address", name: "signer" },
        { type: "Nonce_Gapless", name: "nonce" },
        { type: c.name, name: "action" },
      ],
      Nonce_Gapless: [
        { type: "bool", name: "Gapless" },
        { type: "uint64", name: "gapless_nonce" },
        { type: "uint64", name: "expires_at" },
      ],
      ...c.types,
    },
    value: {
      chainId: t.atlasChainId,
      authority: c.account,
      signer: t.signer,
      nonce: { Gapless: true, gapless_nonce: BigInt(t.nonce.value), expires_at: BigInt(t.nonce.expiresAt) },
      action: c.value,
    },
  };
  const head =
    "00" +
    uint(TYPED, 1) +
    uint(t.atlasChainId, 4) +
    address(c.account) +
    address(t.signer) +
    "00" +
    uint(t.nonce.value, 8) +
    uint(t.nonce.expiresAt, 8) +
    c.selector.slice(2) +
    c.body;
  return sealed(typed, head, t.domainChainId, t.signer);
}

/** Lets us read the account's own take-profit and stop-loss orders for up to five minutes. */
export function buildReadPermit(t: { account: string; domainChainId: bigint | number; expiresAtMs: number }) {
  const typed: TypedPayload = {
    domain: atlasDomain("omsMessage", t.domainChainId),
    types: {
      ReadAuthorization: [
        { type: "address", name: "accountAddress" },
        { type: "uint64", name: "expiresAtMs" },
      ],
    },
    value: { accountAddress: t.account, expiresAtMs: BigInt(t.expiresAtMs) },
  };
  const digest = digestOf(typed);
  return {
    typed,
    digest,
    /** The whole Authorization header. */
    seal: (signature: string) =>
      `OMS-Read ${t.expiresAtMs}:${t.domainChainId}:${atlasSignature(signature, digest, t.account)}`,
  };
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
  /* The salt goes as bytes. thirdweb's signer runs it through toHex, which would
     turn a hex string into the hex of its own characters and sign the wrong thing. */
  const salted = { ...domain, salt: ethers.getBytes(domain.salt) };
  return {
    raw: unsigned.seal(await signer.signTypedData(salted, types, value)),
    digest: unsigned.digest,
  };
}
