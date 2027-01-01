import { NextResponse } from "next/server";
import { atlasEnabled } from "@/lib/atlas/access";

export const dynamic = "force-dynamic";

/** Whether Kaleido is offering ATLAS. See lib/atlas/access.ts. */
export async function GET() {
  return NextResponse.json(
    { allowed: atlasEnabled() },
    { headers: { "Cache-Control": "no-store" } },
  );
}
