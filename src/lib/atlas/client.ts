import { ATLAS_METHOD_PATHS, type AtlasMethods as Published } from "./api.generated";
import { ATLAS_MAINNET, type AtlasNetwork } from "./config";

/**
 * Calls to ATLAS's HTTP API. No key, no cookies: reads are public and writes carry
 * their own signature. ATLAS allows calls from any site, so this runs in the
 * browser, where each user has their own request limit instead of sharing the
 * server's.
 */
export class AtlasError extends Error {
  constructor(
    message: string,
    /** The JSON-RPC code, or null when no answer came back. Branch on this, never on the message. */
    readonly code: number | null,
    readonly httpStatus: number | null = null,
    readonly retryAfterMs: number | null = null,
  ) {
    super(message);
    this.name = "AtlasError";
  }
}

type Fetch = typeof fetch;
export interface AtlasClientOptions {
  network?: AtlasNetwork;
  timeoutMs?: number;
  fetch?: Fetch;
}

/** `getOmsNonce` is in ATLAS's docs but missing from the spec our types come from. */
export type AtlasMethods = Published & {
  "atlas.getOmsNonce": {
    params: { signerAddress: string };
    result: { projectedVersion: string; signerAddress: string; gaplessNonce: string };
  };
};
export type AtlasMethod = keyof AtlasMethods;
/** The spec also gives these the wrong address. The docs and the live API agree on this one. */
const OMS = "/oms/v1/queries";
const PATHS: Record<AtlasMethod, string> = {
  ...ATLAS_METHOD_PATHS,
  "atlas.getOmsNonce": OMS,
  "atlas.getOmsDelegateKey": OMS,
  "atlas.getAdvancedOrders": OMS,
  "atlas.getAdvancedOrder": OMS,
};

export type WriteOutcome<T> =
  | { status: "applied"; result: T }
  /** Nothing changed and the nonce is still free. Sign a correction with the SAME nonce. */
  | { status: "refused"; error: AtlasError }
  /** It may still apply. Look up the txId, or resend the identical bytes. Never sign a second one. */
  | { status: "unknown"; error: AtlasError };

export type WriteMethod =
  | "atlas.sendRawTransaction"
  | "atlas.sendWalletReadyRequest"
  | "atlas.sendRawMessage";

/**
 * Codes that mean a signed write definitely did not happen, from
 * docs.atlas.layerzero.network/api/errors. Anything missing here counts as
 * unknown, which is what ATLAS asks for with codes a client does not recognise.
 */
const REFUSED = new Set([
  -32700, -32602, -32601, -32600, -20015, -20014, -20013, -20012, -20011, -20010,
  -20009, -20008, -20007, -20006, -20005, -20004, -20002, -20001, -14003, -14002,
  -14001, -12025, -12024, -12023, -12022, -12021, -12020, -12019, -12018, -12017,
  -12016, -12015, -12014, -12013, -12012, -12010, -12009, -11195, -11114, -11111,
  -11095, -11049, -11031, -11030, -11018, -10022, -10019, -10018, -10017, -10015,
  -10013, -10009, -10008, -10007, -10006, -10003, 1, 3, 9, 12, 16, 17, 18, 20, 21, 22,
  23, 24, 27, 28, 30, 32, 33, 34, 38, 40, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 53,
  54, 55, 59, 60, 61, 62, 65, 69, 91, 93, 98, 99, 100, 101, 102, 103, 115, 132, 135,
  137, 141, 157, 158, 160, 176, 180, 202, 203, 205, 206, 218, 219, 227, 246, 256, 262,
  264, 288, 290, 302, 303, 305, 318, 326, 328, 329, 330, 331, 332, 333, 334, 342,
]);

/** "Nonce not next" and "Nonce stale": on a resend these can mean the first send applied. */
const NONCE_USED = new Set([290, 21]);

export function atlasClient(options: AtlasClientOptions = {}) {
  const { network = ATLAS_MAINNET, timeoutMs = 15_000 } = options;
  const send: Fetch = options.fetch ?? ((...a) => fetch(...a));

  async function call<M extends AtlasMethod>(
    method: M,
    params: AtlasMethods[M]["params"],
    /** Only for the few reads that need a signature. */
    authorization?: string,
  ): Promise<AtlasMethods[M]["result"]> {
    let res: Response;
    let body: unknown;
    try {
      res = await send(network.api + PATHS[method], {
        method: "POST",
        headers: { "content-type": "application/json", ...(authorization ? { authorization } : {}) },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      body = await res.json().catch(() => null);
    } catch (e) {
      throw new AtlasError(`ATLAS did not answer: ${(e as Error).message}`, null);
    }
    const reply = body as {
      result?: unknown;
      error?: { code?: unknown; message?: unknown; data?: { retryAfterMs?: unknown } };
    } | null;
    if (reply?.error) {
      const { code, message, data } = reply.error;
      throw new AtlasError(
        typeof message === "string" ? message : "ATLAS refused the request.",
        typeof code === "number" ? code : null,
        res.status,
        typeof data?.retryAfterMs === "number" ? data.retryAfterMs : null,
      );
    }
    /* `result: null` is a real answer (no such receipt), so test for the key. */
    if (!res.ok || !reply || typeof reply !== "object" || !("result" in reply))
      throw new AtlasError(`ATLAS answered HTTP ${res.status} without a result.`, null, res.status);
    return reply.result as AtlasMethods[M]["result"];
  }

  /**
   * Sends signed bytes once and says which of the three things happened. A timeout
   * is "unknown", not a failure. Pass `resend` when these exact bytes went out before.
   */
  async function write<M extends WriteMethod>(
    method: M,
    params: AtlasMethods[M]["params"],
    { resend = false } = {},
  ): Promise<WriteOutcome<AtlasMethods[M]["result"]>> {
    try {
      return { status: "applied", result: await call(method, params) };
    } catch (e) {
      const error = e instanceof AtlasError ? e : new AtlasError((e as Error).message, null);
      const definite =
        error.code !== null && REFUSED.has(error.code) && !(resend && NONCE_USED.has(error.code));
      return { status: definite ? "refused" : "unknown", error };
    }
  }

  return { network, call, write };
}
export type AtlasClient = ReturnType<typeof atlasClient>;
