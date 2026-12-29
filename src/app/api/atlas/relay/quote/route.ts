import { NextRequest, NextResponse } from "next/server";
import { ethers } from "ethers";
import { atlasAllows } from "@/lib/atlas/access";
import { RELAY_API, findAsset, quoteBody } from "@/lib/atlas/funding";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * A Relay quote for moving money between a wallet and its own ATLAS account.
 *
 * Here only because Relay's key must stay on the server. It is not a general
 * proxy: listed wallets, our own list of coins, and always back to the same
 * person. The browser checks the answer before using it; see lib/atlas/funding.ts.
 *
 * Without RELAY_API_KEY it uses the older keyless quote, which Relay limits to a
 * few a minute and is retiring.
 */
export async function POST(req: NextRequest) {
  const fail = (error: string, status: number) => NextResponse.json({ error }, { status });
  const b = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  const user = typeof b?.user === "string" ? b.user : "";
  const usdt = typeof b?.usdt === "string" ? b.usdt : "";
  const asset = typeof b?.asset === "string" ? findAsset(b.asset) : undefined;
  const direction = b?.direction;
  if (!ethers.isAddress(user) || !atlasAllows(user))
    return fail("Perps isn't available for this wallet.", 403);
  if (!asset || (direction !== "in" && direction !== "out")) return fail("Unknown coin.", 400);

  let body: ReturnType<typeof quoteBody>;
  try {
    body = quoteBody({ direction, user, asset, usdt });
  } catch (e) {
    return fail((e as Error).message, 400);
  }
  const key = process.env.RELAY_API_KEY;
  try {
    const res = await fetch(`${RELAY_API}/quote/${key ? "v3" : "v2"}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(key ? { "x-api-key": key } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(12_000),
      cache: "no-store",
    });
    const quote = await res.json().catch(() => null);
    if (res.ok && quote) return NextResponse.json(quote, { headers: { "Cache-Control": "no-store" } });
    console.error("[atlas/relay]", res.status, quote?.errorCode ?? quote?.message);
    if (res.status === 429) return fail("Too many price checks. Wait a minute and try again.", 429);
    return fail("There's no route for this amount right now.", 502);
  } catch {
    return fail("Relay didn't answer. Try again.", 502);
  }
}
