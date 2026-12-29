import { NextRequest, NextResponse } from "next/server";
import { atlasAllows } from "@/lib/atlas/access";

export const dynamic = "force-dynamic";

/** Whether Kaleido should show ATLAS to this wallet. See lib/atlas/access.ts. */
export async function GET(req: NextRequest) {
  return NextResponse.json(
    { allowed: atlasAllows(req.nextUrl.searchParams.get("address")) },
    { headers: { "Cache-Control": "no-store" } },
  );
}
