import { supabaseAdmin } from "@/lib/supabase/serverClient";

/**
 * Per-task claim cap for the self-attested X tasks.
 *
 * We cannot API-verify the comment task without a paid X plan, and an audit on
 * 2026-09-22 showed ~half of the self-attested claims were false. Rather than
 * hold the points (which penalises the honest majority), we cap how many wallets
 * can EVER claim it: once `X_TASK_CAP` wallets have completed the task it
 * auto-closes, so an unverifiable task cannot be farmed without bound.
 *
 * Only `commented` is capped. `linked` (real OAuth) and `followed` (its claim
 * count matched the real follower count) are trustworthy. The two repost tasks —
 * `retweeted` ("Repost the launch post") and `launch` ("Like & repost the
 * Mainnet Launch post") — are the active mainnet-launch push and must stay open
 * to new claimants (product decision 2026-09-23), so they are NOT capped either.
 *
 * The cap is forward-only: wallets that already completed the task keep their
 * points — the lock only blocks NEW claims.
 */
export const X_TASK_CAP = 1000;

/**
 * The capped tasks, keyed by the `xTasks` key the waitlist API returns, mapped
 * to the `waitlist` timestamp column that records a completion.
 */
export const CAPPED_X_TASKS = {
  commented: "x_commented_at",
  argus: "x_argus_at",
  argus2: "x_argus2_at",
  absexit: "x_absexit_at",
  argusIntegration: "x_argus_integration_at",
  robinhoodIntegration: "x_robinhood_integration_at",
  argusIntegrationComment: "x_argus_integration_comment_at",
  robinhoodIntegrationComment: "x_robinhood_integration_comment_at",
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
} as const;

/** Per-task claim cap. `commented` keeps the original X_TASK_CAP; the $ARGUS
 *  listing task is first-100. */
export const X_TASK_CAPS: Record<keyof typeof CAPPED_X_TASKS, number> = {
  commented: X_TASK_CAP,
  argus: 100,
  argus2: 50,
  /** Like & RT the Abstract-exit (Luca bridge-out) post: first 200. */
  absexit: 200,
  argusIntegration: 200,
  robinhoodIntegration: 500,
  argusIntegrationComment: 200,
  robinhoodIntegrationComment: 500,
  lucaModelIntegration: 300,
  lucaModelIntegrationComment: 300,
  elysiumIntegration: 300,
  elysiumIntegrationComment: 300,
  elysiumLending: 300,
  elysiumLendingComment: 300,
  peachIntegration: 300,
  peachIntegrationComment: 300,
  synthraIntegration: 300,
  synthraIntegrationComment: 300,
  towerIntegration: 300,
  towerIntegrationComment: 300,
  zeroBridgeIntegration: 300,
  zeroBridgeIntegrationComment: 300,
  antseedIntegration: 300,
  antseedIntegrationComment: 300,
};

/** The cap for a capped task column (undefined if the column is uncapped). */
export const capForColumn = (col: string): number | undefined => {
  const hit = (
    Object.entries(CAPPED_X_TASKS) as [keyof typeof CAPPED_X_TASKS, string][]
  ).find(([, c]) => c === col);
  return hit ? X_TASK_CAPS[hit[0]] : undefined;
};

export type CappedTaskKey = keyof typeof CAPPED_X_TASKS;

const CAPPED_COLUMNS: ReadonlySet<string> = new Set(
  Object.values(CAPPED_X_TASKS),
);

/** Whether a `waitlist` timestamp column belongs to a capped task. */
export const isCappedColumn = (col: string): boolean => CAPPED_COLUMNS.has(col);

const ALL_OPEN: Record<CappedTaskKey, boolean> = {
  commented: false,
  argus: false,
  argus2: false,
  absexit: false,
  argusIntegration: false,
  robinhoodIntegration: false,
  argusIntegrationComment: false,
  robinhoodIntegrationComment: false,
  lucaModelIntegration: false,
  lucaModelIntegrationComment: false,
  elysiumIntegration: false,
  elysiumIntegrationComment: false,
  elysiumLending: false,
  elysiumLendingComment: false,
  peachIntegration: false,
  peachIntegrationComment: false,
  synthraIntegration: false,
  synthraIntegrationComment: false,
  towerIntegration: false,
  towerIntegrationComment: false,
  zeroBridgeIntegration: false,
  zeroBridgeIntegrationComment: false,
  antseedIntegration: false,
  antseedIntegrationComment: false,
};

// A task closes once and stays closed (new claims are rejected, so its count
// only ever grows), so the closed set is safe to cache. This keeps the read
// path (standing()) from running a count query on every page view.
const CACHE_TTL_MS = 5 * 60 * 1000;
let cache: { at: number; val: Record<CappedTaskKey, boolean> } | null = null;

/**
 * Which capped tasks are currently closed (>= X_TASK_CAP completions). Cached
 * for CACHE_TTL_MS. Best-effort: a failed count leaves the task OPEN rather than
 * falsely locking it. Used by the read path to grey out closed tasks; the write
 * path (api/waitlist/x) counts live so enforcement is never stale.
 */
export async function getClosedXTasks(): Promise<
  Record<CappedTaskKey, boolean>
> {
  const admin = supabaseAdmin;
  if (!admin) return ALL_OPEN;
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) return cache.val;

  const { data, error } = await admin
    .from("reward_read_metadata")
    .select("task_counts")
    .eq("id", 1)
    .single();
  if (error || !data) return cache?.val ?? ALL_OPEN;
  const entries = (Object.keys(CAPPED_X_TASKS) as CappedTaskKey[]).map(
    (key) =>
      [key, Number(data.task_counts[key] ?? 0) >= X_TASK_CAPS[key]] as const,
  );
  const val = { ...ALL_OPEN, ...Object.fromEntries(entries) } as Record<
    CappedTaskKey,
    boolean
  >;
  cache = { at: Date.now(), val };
  return val;
}
