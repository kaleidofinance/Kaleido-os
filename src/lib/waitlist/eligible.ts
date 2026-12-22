import {
  transactionTaskPointsFor,
  type TransactionTaskTimestamps,
} from "./transactionTasks";
import { swapVolumePoints } from "./swapVolume";

/**
 * A wallet's task points — the ONE calculation behind every place that states
 * them: the /rewards card (api/waitlist GET), the activation credit
 * (api/waitlist/activate) and the background sync that keeps the Season 1
 * ledger level with the card (sync.ts).
 *
 * Why it lives here: each of those used to carry its own copy of the per-task
 * table and its own sum, and they drifted — the card showed one number while the
 * leaderboard showed another, because the ledger was only topped up when that
 * wallet happened to open the Rewards page. One pure function means the card
 * and the ledger can only differ by the sync interval, never by definition.
 */

/** Points per referred friend who joined and linked X. */
export const PER_REFERRAL = 50;

/** Per-task kPoint: comment is 50, the rest 100. `bitget` is retired but kept
 *  so wallets that completed it keep what they earned. */
export const X_TASK_POINTS = {
  linked: 100,
  followed: 100,
  retweeted: 100,
  commented: 50,
  launch: 100,
  llama: 100,
  argus: 600,
  /** $ARGUS listing, batch 2: 50 more spots at half the reward. */
  argus2: 300,
  /** Like & RT the Abstract-exit (Luca bridge-out) post — first 200. */
  absexit: 700,
  lendborrow: 500,
  lendborrowComment: 500,
  limitorder: 500,
  limitorderComment: 500,
  argusIntegration: 500,
  robinhoodIntegration: 500,
  argusIntegrationComment: 500,
  robinhoodIntegrationComment: 500,
  /** Like & RT the Luca local-browser-model post; first 300 wallets. */
  lucaModelIntegration: 300,
  /** Comment on the Luca local-browser-model post; first 300 wallets. */
  lucaModelIntegrationComment: 300,
  /** Like & RT the Elysium Mainnet post; first 300 wallets. */
  elysiumIntegration: 300,
  /** Comment on the Elysium Mainnet post; first 300 wallets. */
  elysiumIntegrationComment: 300,
  /** Like & RT the Elysium Lending Live post; first 300 wallets. */
  elysiumLending: 300,
  /** Comment on the Elysium Lending Live post; first 300 wallets. */
  elysiumLendingComment: 300,
  /** Like & RT the Peach Launchpad integration post; first 300 wallets. */
  peachIntegration: 300,
  /** Comment on the Peach Launchpad integration post; first 300 wallets. */
  peachIntegrationComment: 300,
  /** Like & RT the Synthra SynRoute + LaunchPad integration post; first 300 wallets. */
  synthraIntegration: 300,
  /** Comment on the Synthra SynRoute + LaunchPad integration post; first 300 wallets. */
  synthraIntegrationComment: 300,
  /** Like & RT the Tower Exchange integration post; first 300 wallets. */
  towerIntegration: 300,
  /** Comment on the Tower Exchange integration post; first 300 wallets. */
  towerIntegrationComment: 300,
  /** Like & RT The Zero Bridge Integration post; first 300 wallets. */
  zeroBridgeIntegration: 300,
  /** Comment on The Zero Bridge Integration post; first 300 wallets. */
  zeroBridgeIntegrationComment: 300,
  /** Like & RT the Antseed Integration post; first 300 wallets. */
  antseedIntegration: 300,
  /** Comment on the Antseed Integration post; first 300 wallets. */
  antseedIntegrationComment: 300,
  bitget: 100,
} as const;

export type XTaskPointKey = keyof typeof X_TASK_POINTS;

/** The waitlist column recording when each X task was done. */
export const X_TASK_COLUMNS: Record<XTaskPointKey, string> = {
  linked: "x_linked_at",
  followed: "x_followed_at",
  retweeted: "x_retweeted_at",
  commented: "x_commented_at",
  launch: "x_launch_at",
  llama: "x_llama_at",
  argus: "x_argus_at",
  argus2: "x_argus2_at",
  absexit: "x_absexit_at",
  lendborrow: "x_lendborrow_at",
  lendborrowComment: "x_lendborrow_comment_at",
  limitorder: "x_limitorder_at",
  limitorderComment: "x_limitorder_comment_at",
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
  bitget: "x_bitget_at",
};

/** X-task kPoint is held this long before it counts — the tasks are attested,
 *  not API-verified, so the hold is a nudge to actually do them. */
export const X_HOLD_MS = 5 * 60 * 60 * 1000;

/** The waitlist row fields the task total reads. Extra keys are ignored. */
export type TaskRow = TransactionTaskTimestamps & {
  welcome_points?: number | string | null;
} & Partial<Record<string, unknown>>;

/** X-task points that have cleared their hold at `now`. */
export function countedXPoints(row: TaskRow, now: number): number {
  let sum = 0;
  for (const [key, col] of Object.entries(X_TASK_COLUMNS) as [
    XTaskPointKey,
    string,
  ][]) {
    const at = row[col];
    if (typeof at !== "string" || !at) continue;
    if (now >= new Date(at).getTime() + X_HOLD_MS) sum += X_TASK_POINTS[key];
  }
  return sum;
}

/**
 * The task total a wallet has earned: welcome + active referrals + X tasks past their
 * hold + transaction tasks + the highest swap-volume tier reached. Pure.
 */
export function eligibleTaskPoints(args: {
  row: TaskRow;
  referrals: number;
  swapVolumeUsd: number;
  now: number;
}): number {
  const { row, referrals, swapVolumeUsd, now } = args;
  return (
    Number(row.welcome_points ?? 0) +
    PER_REFERRAL * Math.max(0, referrals) +
    countedXPoints(row, now) +
    transactionTaskPointsFor(row) +
    swapVolumePoints(swapVolumeUsd)
  );
}

/**
 * The Season 1 top-up a wallet is owed, or 0. Pure.
 *
 * Forward-only: the ledger is append-only and a credit already made is never
 * clawed back, so a total that shrank (a retired or capped task) owes nothing.
 * A wallet that never activated and was never credited owes nothing either —
 * its points stay pending until activation writes the first credit.
 */
export function topUpOwed(args: {
  eligible: number;
  credited: number;
  activated: boolean;
}): number {
  const { eligible, credited, activated } = args;
  if (!activated && credited <= 0) return 0;
  const delta = eligible - credited;
  return delta > 0 ? delta : 0;
}

/** The ledger row for a top-up. The tx_hash is stable per (wallet, eligible
 *  total), so the `unique (chain_id, tx_hash)` constraint makes two runs that
 *  race on the same top-up write it once. */
export function topUpRow(
  wallet: string,
  eligible: number,
  delta: number,
  at: string,
) {
  return {
    wallet,
    source_slug: "waitlist",
    season: 1,
    tx_hash: `waitlist:reconcile:${wallet}:${eligible}`,
    chain_id: 5042,
    usd_value: 0,
    multiplier_applied: 1.0,
    points: delta,
    is_agent_initiated: false,
    occurred_at: at,
  };
}
