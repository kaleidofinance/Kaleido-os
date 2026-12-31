import type { Statement } from "./api.generated";
import { AtlasError, type AtlasClient, type AtlasMethods, type WriteOutcome } from "./client";

/**
 * Sending a signed command and finding out what really happened to it.
 *
 * A lost answer is not a failure. Asking the user to sign again could place the
 * same order twice, so this looks the command up and resends the identical bytes,
 * which ATLAS can only ever apply once, until there is a definite answer or the
 * signature can no longer be used.
 */
type Sent = AtlasMethods["atlas.sendRawTransaction"]["result"];
export type Settled<T> = WriteOutcome<T | null>;

export interface SendOptions {
  /** When the signature stops being valid, in ms. */
  until: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  onChecking?: () => void;
}
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const PAUSE_MS = 2_000;
/** Longest anyone waits for an answer, however long the signature lasts. */
const PATIENCE_MS = 90_000;

export async function sendCommand(
  client: AtlasClient,
  account: string,
  signed: { raw: string; digest: string },
  o: SendOptions,
): Promise<Settled<Sent>> {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? wait;
  const end = Math.min(o.until, now() + PATIENCE_MS);
  let last = await client.write("atlas.sendRawTransaction", [signed.raw]);
  /* Being told to slow down is a definite no: these bytes were not submitted. */
  while (last.status === "refused" && last.error.code === -20001 && now() < end) {
    await sleep(Math.max(500, last.error.retryAfterMs ?? PAUSE_MS));
    last = await client.write("atlas.sendRawTransaction", [signed.raw]);
  }
  if (last.status !== "unknown") return last;

  o.onChecking?.();
  for (;;) {
    await sleep(PAUSE_MS);
    const found = await lookUp(client, account, signed.digest);
    if (found) return found;
    if (now() >= end) return last;
    const again = await client.write("atlas.sendRawTransaction", [signed.raw], { resend: true });
    if (again.status === "applied") return again;
    /* A refusal of the resend says nothing sure about the first send. */
    last = { status: "unknown", error: again.error };
  }
}

async function lookUp(
  client: AtlasClient,
  account: string,
  txId: string,
): Promise<Settled<Sent> | null> {
  const [receipt, history] = await Promise.all([
    client.call("atlas.getTransactionReceipt", { txId }).catch(() => null),
    client
      .call("atlas.getTransactions", { accountAddress: account, txId })
      .catch(() => null),
  ]);
  const row = history?.rows.find((r) => r.txId.toLowerCase() === txId.toLowerCase());
  if (row?.result) return { status: "applied", result: row.result as Sent };
  if (receipt?.status === "committed") return { status: "applied", result: null };
  if (row?.error)
    return { status: "refused", error: new AtlasError(row.error.message, row.error.code) };
  return null;
}

/** Enable Trading. Every step of it repeats harmlessly, so an unclear answer is simply sent again. */
export async function sendEnable(
  client: AtlasClient,
  raw: string,
  statements: Statement[],
  o: SendOptions,
): Promise<Settled<AtlasMethods["atlas.sendWalletReadyRequest"]["result"]>> {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? wait;
  const end = Math.min(o.until, now() + PATIENCE_MS);
  for (;;) {
    const r = await client.write("atlas.sendWalletReadyRequest", ["enableTrading", raw, statements]);
    const slow = r.status === "refused" && r.error.code === -20001;
    if (r.status === "applied" || (r.status === "refused" && !slow) || now() >= end) return r;
    await sleep(Math.max(PAUSE_MS, r.error.retryAfterMs ?? 0));
  }
}
