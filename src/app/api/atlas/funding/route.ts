import { NextRequest, NextResponse } from "next/server";
import { ethers } from "ethers";
import { checkIpRate, clientIp } from "@/lib/ai/ipRate";
import { atlasAllows } from "@/lib/atlas/access";
import { RELAY_API, USDT, findAsset, quoteBody, type FundingRequest } from "@/lib/atlas/funding";
import { FUNDING_PAUSED, fundingRoute } from "@/lib/atlas/fundingRoute";
import { LZ_API, lzQuoteBody, lzQuotes, payFor } from "@/lib/atlas/layerzero";

export const dynamic = "force-dynamic";

/**
 * Moving money between a wallet and its own ATLAS account.
 *
 * Here only because the services' keys must stay on the server. It is not a general
 * proxy: it builds the quotes itself, for one wallet moving its own money, and
 * nothing it returns is trusted. The browser checks every answer again before the
 * user signs (lib/atlas/funding, lib/atlas/layerzero).
 */
const NO_STORE = { headers: { "Cache-Control": "no-store" } };
const fail = (error: string, status: number) => NextResponse.json({ error }, { status, ...NO_STORE });
const BUSY = "Too many price checks. Wait a minute and try again.";
const NO_ROUTE = "There's no route for this amount right now.";

class Refused extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** One call to LayerZero, with its refusals turned into something a person can use. */
async function layerzero(path: string, body?: unknown): Promise<unknown> {
  const res = await fetch(`${LZ_API}${path}`, {
    method: body ? "POST" : "GET",
    headers: { "content-type": "application/json", "x-api-key": process.env.LAYERZERO_API_KEY ?? "" },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(20_000),
    cache: "no-store",
  }).catch(() => null);
  if (!res) throw new Refused("LayerZero didn't answer. Try again.", 502);
  const answer = await res.json().catch(() => null);
  if (res.ok && answer) return answer;
  const code = answer?.data?.errorCode;
  console.error("[atlas/funding]", path.split("?")[0].slice(0, 20), res.status, code ?? answer?.message ?? answer?.error?.message);
  if (res.status === 429) throw new Refused(BUSY, 429);
  if (code === "ATLAS_ENABLE_TRADING_SIGNATURE_REQUIRED")
    throw new Refused("ATLAS hasn't opened this account yet. Wait a moment and try again.", 409);
  if (code === "QUOTE_EXPIRED" || code === "QUOTE_NO_LONGER_ADMITTED")
    throw new Refused("The price expired. Try again.", 409);
  throw new Refused(NO_ROUTE, 502);
}

async function layerzeroQuotes(ask: FundingRequest, signingChainId?: number) {
  const price = async (amount: bigint) => lzQuotes(await layerzero("/quotes", lzQuoteBody(ask, amount, signingChainId)));
  const wanted = ethers.parseUnits(ask.usdt, USDT.decimals);
  if (ask.direction === "out") return price(wanted);
  /* LayerZero prices what is paid, and we know what must arrive. So: try, then correct. */
  const tried = ethers.parseUnits(ask.usdt, ask.asset.decimals);
  const first = await price(tried);
  if (!first.length) throw new Refused(NO_ROUTE, 502);
  return price(payFor(wanted, tried, BigInt(first[0].least), ask.asset.decimals));
}

async function relayQuote(ask: FundingRequest) {
  const key = process.env.RELAY_API_KEY;
  const res = await fetch(`${RELAY_API}/quote/${key ? "v3" : "v2"}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(key ? { "x-api-key": key } : {}) },
    body: JSON.stringify(quoteBody(ask)),
    signal: AbortSignal.timeout(12_000),
    cache: "no-store",
  }).catch(() => null);
  if (!res) throw new Refused("Relay didn't answer. Try again.", 502);
  const quote = await res.json().catch(() => null);
  if (res.ok && quote) return quote;
  console.error("[atlas/funding] relay", res.status, quote?.errorCode ?? quote?.message);
  throw res.status === 429 ? new Refused(BUSY, 429) : new Refused(NO_ROUTE, 502);
}

/** Whether this wallet can move money now, so the form can say so before anyone types. */
export function GET(req: NextRequest) {
  const user = req.nextUrl.searchParams.get("user") ?? "";
  const open = atlasAllows(user) && !!fundingRoute(user);
  return NextResponse.json(open ? { open } : { open, notice: FUNDING_PAUSED }, NO_STORE);
}

export async function POST(req: NextRequest) {
  const b = ((await req.json().catch(() => null)) ?? {}) as Record<string, unknown>;
  const user = typeof b.user === "string" ? b.user : "";
  if (!ethers.isAddress(user) || !atlasAllows(user)) return fail("Perps isn't available right now.", 403);
  const id = ethers.isHexString(b.id, 32) ? b.id : null;

  try {
    /* Following money that already left needs no open route, only the key that sent it. */
    if (b.action === "status") {
      if (!id || !process.env.LAYERZERO_API_KEY) return fail("Unknown transfer.", 400);
      const tx = ethers.isHexString(b.tx, 32) ? `?txHash=${b.tx}` : "";
      const s = (await layerzero(`/status/${id}${tx}`)) as Record<string, unknown>;
      return NextResponse.json({ status: s.status, executionHistory: s.executionHistory }, NO_STORE);
    }
    /* A signature the user already gave has to get through even if the route closed since. */
    if (b.action === "submit") {
      if (!id || !ethers.isHexString(b.signature, 65) || !process.env.LAYERZERO_API_KEY)
        return fail("Unknown transfer.", 400);
      await layerzero("/submit-signature", { quoteId: id, signatures: [b.signature] });
      return NextResponse.json({ ok: true }, NO_STORE);
    }

    const via = fundingRoute(user);
    if (!via) return fail(FUNDING_PAUSED, 503);
    /* One visitor can't use up the allowance that our key gives everyone. */
    const ip = clientIp(req.headers);
    if (ip && !(await checkIpRate(`funding:${ip}`)).allowed) return fail(BUSY, 429);

    if (b.action === "steps") {
      if (!id || via !== "layerzero") return fail("The price expired. Try again.", 409);
      return NextResponse.json(await layerzero("/build-user-steps", { quoteId: id }), NO_STORE);
    }
    const asset = typeof b.asset === "string" ? findAsset(b.asset) : undefined;
    const direction = b.direction;
    const usdt = typeof b.usdt === "string" && /^\d{1,9}(\.\d{1,8})?$/.test(b.usdt) ? b.usdt : "";
    if (!asset || !usdt || (direction !== "in" && direction !== "out")) return fail("Unknown coin or amount.", 400);
    const ask: FundingRequest = { direction, user, asset, usdt };
    quoteBody(ask); // refuses amounts under the minimum
    const chain = Number(b.signingChainId);
    return NextResponse.json(
      via === "layerzero"
        ? { via, quotes: await layerzeroQuotes(ask, Number.isSafeInteger(chain) && chain > 0 ? chain : undefined) }
        : { via, quote: await relayQuote(ask) },
      NO_STORE,
    );
  } catch (e) {
    return e instanceof Refused ? fail(e.message, e.status) : fail((e as Error).message, 400);
  }
}
