import { verifyWalletSignature } from "@/lib/auth/verifyWalletSignature";
import { cookies } from "next/headers";

import { supabaseAdmin, isAdminConfigured } from "@/lib/supabase/serverClient";
import { capForColumn } from "@/lib/waitlist/xCap";

/**
 * Waitlist X (Twitter) tasks: link an X account to the wallet, then attest the
 * follow, retweet and comment tasks. Follow/retweet are +100 kPoint and comment
 * is +50 (held ~5h on the client as a nudge, then counted; converted to Season 1
 * only on Arc-mainnet activation). Point values live in api/waitlist/route.ts.
 *
 * GET  -> the current X session from the httpOnly `twitter_user` cookie set by
 *         the OAuth callback: { linked, handle, id }.
 * POST -> record a task for the wallet. Every task is signature-gated (the wallet
 *         must sign the exact task message), so a task can only be recorded by the
 *         wallet's holder. `link` also reads the X cookie to bind the account. The
 *         link action is available to all wallets; only follow/retweet/comment
 *         require a waitlist row and award waitlist points.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Task = "link" | "relink" | "follow" | "retweet" | "comment" | "launch" | "llama" | "argus" | "argus2" | "argusIntegration" | "argusIntegrationComment" | "lucaModelIntegration" | "lucaModelIntegrationComment" | "elysiumIntegration" | "elysiumIntegrationComment" | "elysiumLending" | "elysiumLendingComment" | "peachIntegration" | "peachIntegrationComment" | "synthraIntegration" | "synthraIntegrationComment" | "towerIntegration" | "towerIntegrationComment" | "zeroBridgeIntegration" | "zeroBridgeIntegrationComment" | "antseedIntegration" | "antseedIntegrationComment";
const TASKS: Task[] = ["link", "relink", "follow", "retweet", "comment", "launch", "llama", "argus", "argus2", "argusIntegration", "argusIntegrationComment", "lucaModelIntegration", "lucaModelIntegrationComment", "elysiumIntegration", "elysiumIntegrationComment", "elysiumLending", "elysiumLendingComment", "peachIntegration", "peachIntegrationComment", "synthraIntegration", "synthraIntegrationComment", "towerIntegration", "towerIntegrationComment", "zeroBridgeIntegration", "zeroBridgeIntegrationComment", "antseedIntegration", "antseedIntegrationComment"];

/** The exact strings the client signs, rebuilt here from the posted address.
 * Not exported: a route module may only export HTTP handlers + route config, and
 * a stray export fails `next build` (tsc does not catch it). The client keeps its
 * own copy of this in the waitlist page — they must stay in sync. */
const xTaskMessage = (address: string, task: Task) =>
  task === "link"
    ? `Link my X account to the Kaleido waitlist wallet ${address}.`
    : task === "relink"
      ? `Change my linked X account for Kaleido wallet ${address}.`
      : `Confirm my Kaleido waitlist X ${task} for wallet ${address}.`;
const xAppLinkMessage = (address: string) =>
  `Link my X account to the Kaleido wallet ${address}.`;

const isAddress = (a: unknown): a is string =>
  typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);

function xSession(): { linked: boolean; handle: string | null; id: string | null } {
  try {
    const raw = cookies().get("twitter_user")?.value;
    if (!raw) return { linked: false, handle: null, id: null };
    const u = JSON.parse(raw) as { id?: string; username?: string };
    return { linked: Boolean(u.username), handle: u.username ?? null, id: u.id ?? null };
  } catch {
    return { linked: false, handle: null, id: null };
  }
}

export async function GET() {
  return Response.json(xSession());
}

export async function POST(req: Request) {
  if (!isAdminConfigured || !supabaseAdmin)
    return Response.json({ error: "unconfigured" }, { status: 503 });
  const admin = supabaseAdmin;

  let body: { address?: string; signature?: string; task?: string };
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: "bad body" }, { status: 400 });
  }
  const { address, signature, task } = body;
  if (!isAddress(address) || typeof signature !== "string" || !TASKS.includes(task as Task))
    return Response.json({ error: "bad input" }, { status: 400 });
  const t = task as Task;
  if (t === "argusIntegration" || t === "argusIntegrationComment" || t === "lucaModelIntegration" || t === "lucaModelIntegrationComment")
    return Response.json({ error: "task closed", closed: true }, { status: 409 });

  // The wallet must sign the exact task message. Keep accepting the original
  // waitlist wording so existing waitlist users do not need to reconnect.
  /* Both link wordings are checked by RESULT, not by exception: ecrecover over
     the wrong message returns a stranger's address instead of throwing, so the
     old try/catch fallback never ran and every Rewards-page link (which signs
     the waitlist wording) was rejected as a mismatch. */
  const accepted =
    t === "link"
      ? [xAppLinkMessage(address), xTaskMessage(address, t)]
      : [xTaskMessage(address, t)];
  if (!(await verifyWalletSignature(address, accepted, signature)))
    return Response.json({ error: "signature mismatch" }, { status: 401 });

  const wallet = address.toLowerCase();

  const { data: row } = await admin
    .from("waitlist")
    .select(
      "wallet, x_user_id, x_linked_at, x_followed_at, x_retweeted_at, x_commented_at, x_launch_at, x_llama_at, x_argus_at, x_argus2_at, x_absexit_at, x_lendborrow_at, x_lendborrow_comment_at, x_limitorder_at, x_limitorder_comment_at, x_argus_integration_at, x_argus_integration_comment_at, x_luca_model_integration_at, x_luca_model_integration_comment_at, x_elysium_integration_at, x_elysium_integration_comment_at, x_elysium_lending_at, x_elysium_lending_comment_at, x_peach_integration_at, x_peach_integration_comment_at, x_synthra_integration_at, x_synthra_integration_comment_at",
    )
    .eq("wallet", wallet)
    .single();
  const now = new Date().toISOString();

  if (t === "link") {
    // Bind the X account established by the OAuth callback's cookie.
    const sess = xSession();
    if (!sess.linked || !sess.id)
      return Response.json({ error: "link X first" }, { status: 409 });

    // Idempotent: already bound to this wallet → fine.
    const { data: existing } = await admin
      .from("wallet_x_links")
      .select("wallet, x_user_id")
      .or(`wallet.eq.${wallet},x_user_id.eq.${sess.id}`)
      .maybeSingle();
    if (existing?.wallet === wallet && existing.x_user_id === sess.id) {
      /* A wallet can link X before it joins the waitlist. If it later joins,
         wallet_x_links already contains the binding, so the old early return
         left waitlist.x_linked_at null forever. The Rewards page then showed X
         as linked in one request and rejected the next task as unlinked. Repair
         the waitlist projection whenever the binding is already known. */
      if (row && !row.x_linked_at) {
        const { error: repairError } = await admin
          .from("waitlist")
          .update({ x_user_id: sess.id, x_handle: sess.handle, x_linked_at: now })
          .eq("wallet", wallet)
          .is("x_linked_at", null);
        if (repairError) return Response.json({ error: "link failed" }, { status: 500 });
      }
      return Response.json({ ok: true, already: true });
    }
    if (existing?.wallet === wallet || existing?.x_user_id === sess.id)
      return Response.json({ error: existing.wallet === wallet ? "wallet already linked to a different X" : "this X is already linked to another wallet" }, { status: 409 });
    if (row?.x_user_id && row.x_user_id === sess.id)
      return Response.json({ ok: true, already: true });
    if (row?.x_user_id && row.x_user_id !== sess.id)
      return Response.json({ error: "wallet already linked to a different X" }, { status: 409 });

    // One X account → one wallet.
    const { data: taken } = await admin
      .from("waitlist")
      .select("wallet")
      .eq("x_user_id", sess.id)
      .maybeSingle();
    if (taken && taken.wallet !== wallet)
      return Response.json({ error: "this X is already linked to another wallet" }, { status: 409 });

    const { error: linkError } = await admin.from("wallet_x_links").insert({
      wallet,
      x_user_id: sess.id,
      x_handle: sess.handle ?? sess.id,
      linked_at: now,
    });
    if (linkError && !String(linkError.message).toLowerCase().includes("duplicate"))
      return Response.json({ error: "link failed" }, { status: 500 });

    if (!row) return Response.json({ ok: true });

    const { error } = await admin
      .from("waitlist")
      .update({ x_user_id: sess.id, x_handle: sess.handle, x_linked_at: now })
      .eq("wallet", wallet)
      .is("x_linked_at", null);
    if (error) return Response.json({ error: "link failed" }, { status: 500 });
    return Response.json({ ok: true });
  }

  if (t === "relink") {
    // Allow a wallet holder whose old X account was suspended (or who wants to
    // switch) to replace their bound X account WITHOUT losing any earned points
    // or resetting completed tasks. Enforces 1 X -> 1 wallet strictly.
    const sess = xSession();
    if (!sess.linked || !sess.id)
      return Response.json({ error: "Sign in with your new X account first" }, { status: 409 });

    // Refuse if the new X account is already linked to a DIFFERENT wallet.
    const { data: xTakenInLinks } = await admin
      .from("wallet_x_links")
      .select("wallet")
      .eq("x_user_id", sess.id)
      .maybeSingle();
    if (xTakenInLinks && xTakenInLinks.wallet !== wallet)
      return Response.json({ error: "this X is already linked to another wallet" }, { status: 409 });

    const { data: xTakenInWaitlist } = await admin
      .from("waitlist")
      .select("wallet")
      .eq("x_user_id", sess.id)
      .maybeSingle();
    if (xTakenInWaitlist && xTakenInWaitlist.wallet !== wallet)
      return Response.json({ error: "this X is already linked to another wallet" }, { status: 409 });

    // Update (or insert) the wallet_x_links row without duplicating the wallet.
    const { data: currentLink } = await admin
      .from("wallet_x_links")
      .select("wallet")
      .eq("wallet", wallet)
      .maybeSingle();

    if (currentLink) {
      const { error: updErr } = await admin
        .from("wallet_x_links")
        .update({
          x_user_id: sess.id,
          x_handle: sess.handle ?? sess.id,
          linked_at: now,
        })
        .eq("wallet", wallet);
      if (updErr) return Response.json({ error: "relink failed" }, { status: 500 });
    } else {
      const { error: insErr } = await admin.from("wallet_x_links").insert({
        wallet,
        x_user_id: sess.id,
        x_handle: sess.handle ?? sess.id,
        linked_at: now,
      });
      if (insErr && !String(insErr.message).toLowerCase().includes("duplicate"))
        return Response.json({ error: "relink failed" }, { status: 500 });
    }

    // Preserve existing x_linked_at (no double +100 link bonus, no task resets).
    if (row) {
      const updatePayload: Record<string, string | null> = {
        x_user_id: sess.id,
        x_handle: sess.handle,
      };
      if (!row.x_linked_at) updatePayload.x_linked_at = now;
      const { error: wlErr } = await admin
        .from("waitlist")
        .update(updatePayload)
        .eq("wallet", wallet);
      if (wlErr) return Response.json({ error: "relink failed" }, { status: 500 });
    }

    return Response.json({ ok: true, handle: sess.handle, relinked: true });
  }

  // follow / retweet / comment: X must be linked first and the wallet must be
  // a waitlist member because these are waitlist point tasks.
  if (!row) return Response.json({ error: "not registered" }, { status: 404 });
  if (!row.x_linked_at) {
    /* Repair the same pre-registration-link case even when the user goes
       straight from OAuth to Claim without pressing Link X again. */
    const sess = xSession();
    if (sess.id) {
      const { data: bound } = await admin
        .from("wallet_x_links")
        .select("x_user_id")
        .eq("wallet", wallet)
        .eq("x_user_id", sess.id)
        .maybeSingle();
      if (bound) {
        const { error: repairError } = await admin
          .from("waitlist")
          .update({ x_user_id: sess.id, x_handle: sess.handle, x_linked_at: now })
          .eq("wallet", wallet)
          .is("x_linked_at", null);
        if (!repairError) row.x_linked_at = now;
      }
    }
  }
  if (!row.x_linked_at)
    return Response.json({ error: "link X first" }, { status: 409 });

  const COL: Record<Exclude<Task, "link" | "relink">, string> = {
    follow: "x_followed_at",
    retweet: "x_retweeted_at",
    comment: "x_commented_at",
    launch: "x_launch_at",
    llama: "x_llama_at",
    argus: "x_argus_at",
    argus2: "x_argus2_at",
    argusIntegration: "x_argus_integration_at",
    argusIntegrationComment: "x_argus_integration_comment_at",
    lucaModelIntegration: "x_luca_model_integration_at",
    lucaModelIntegrationComment: "x_luca_model_integration_comment_at",
    elysiumIntegration: "x_elysium_integration_at",
    elysiumIntegrationComment: "x_elysium_integration_comment_at",
    elysiumLending: "x_elysium_lending_at",
    elysiumLendingComment: "x_elysium_lending_comment_at",
    peachIntegration: "x_peach_integration_at",
    peachIntegrationComment: "x_peach_integration_comment_at",
    synthraIntegration: "x_synthra_integration_at",
    synthraIntegrationComment: "x_synthra_integration_comment_at",
    towerIntegration: "x_tower_integration_at",
    towerIntegrationComment: "x_tower_integration_comment_at",
    zeroBridgeIntegration: "x_zero_bridge_integration_at",
    zeroBridgeIntegrationComment: "x_zero_bridge_integration_comment_at",
    antseedIntegration: "x_antseed_integration_at",
    antseedIntegrationComment: "x_antseed_integration_comment_at",
  };
  const col = COL[t as Exclude<Task, "link" | "relink">];
  const existing = row[col as keyof typeof row];
  if (existing) return Response.json({ ok: true, already: true });
  // Batch 2 of the $ARGUS task is for wallets that missed batch 1 — the same
  // post can't pay twice.
  if (t === "argus2" && row.x_argus_at)
    return Response.json({ ok: true, already: true });

  // Cap the self-attested tasks: once X_TASK_CAP wallets have completed one it
  // auto-closes, so an unverifiable task can't be farmed without bound. This
  // runs AFTER the already-done short-circuit above, so the lock only blocks a
  // NEW claim — it never revokes a wallet that already earned the task. Counted
  // live (not cached) so enforcement can't lag. Fail-open: a count error lets
  // the claim through rather than falsely locking a legitimate task.
  /* Capped tasks claim atomically in the database (count + update under one
     advisory lock), so the cap is exact under a burst of claims — which
     matters for the first-100 $ARGUS task at 600 kPoint each. */
  const cap = capForColumn(col);
  if (cap !== undefined) {
    const { data: res, error: capErr } = await admin.rpc("claim_capped_x_task", {
      p_wallet: wallet,
      p_column: col,
      p_cap: cap,
    });
    if (capErr) return Response.json({ error: "update failed" }, { status: 500 });
    if (res === "closed")
      return Response.json({ error: "task closed", closed: true }, { status: 409 });
    if (res === "already") return Response.json({ ok: true, already: true });
    if (res !== "claimed")
      return Response.json({ error: "not registered" }, { status: 404 });
    return Response.json({ ok: true });
  }

  const { error } = await admin
    .from("waitlist")
    .update({ [col]: now })
    .eq("wallet", wallet)
    .is(col, null);
  if (error) return Response.json({ error: "update failed" }, { status: 500 });
  return Response.json({ ok: true });
}
