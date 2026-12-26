import {
  X_TASK_CAP,
  CAPPED_X_TASKS,
  isCappedColumn,
  X_TASK_CAPS,
  capForColumn,
} from "./xCap";

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean) {
  if (cond) {
    passed++;
    console.log(`  ok   ${name}`);
  } else {
    failed++;
    console.log(`  FAIL ${name}`);
  }
}

check("the cap is 1,000 claims", X_TASK_CAP === 1000);

// Only `commented` and the first-100 `argus` task are capped. linked (real OAuth), followed (its claim count
// matched the real follower count), and the two repost tasks (the active
// mainnet-launch push, kept open by product decision 2026-09-23) must NOT be
// capped.
const capped = Object.keys(CAPPED_X_TASKS).sort();
check(
  "the capped tasks include historical ARGUS, Luca, Elysium, Peach, Synthra, Tower, Zero Bridge, and Antseed tasks",
  JSON.stringify(capped) ===
    JSON.stringify(["absexit", "antseedIntegration", "antseedIntegrationComment", "argus", "argus2", "argusIntegration", "argusIntegrationComment", "commented", "elysiumIntegration", "elysiumIntegrationComment", "elysiumLending", "elysiumLendingComment", "lucaModelIntegration", "lucaModelIntegrationComment", "peachIntegration", "peachIntegrationComment", "robinhoodIntegration", "robinhoodIntegrationComment", "synthraIntegration", "synthraIntegrationComment", "towerIntegration", "towerIntegrationComment", "zeroBridgeIntegration", "zeroBridgeIntegrationComment"]),
);
check("argus is first-100", X_TASK_CAPS.argus === 100 && capForColumn("x_argus_at") === 100);
check("argus batch 2 is 50", capForColumn("x_argus2_at") === 50);
check("Abstract-exit Like & RT is first-200", capForColumn("x_absexit_at") === 200 && isCappedColumn("x_absexit_at"));
check("ARGUS Integration Like & RT is first-200", capForColumn("x_argus_integration_at") === 200);
check("ARGUS Integration comment is first-200", capForColumn("x_argus_integration_comment_at") === 200);
check("Robinhood Like & RT is first-500", capForColumn("x_robinhood_integration_at") === 500);
check("Robinhood comment is first-500", capForColumn("x_robinhood_integration_comment_at") === 500);
check("Luca Model Like & RT is first-300", capForColumn("x_luca_model_integration_at") === 300);
check("Luca Model comment is first-300", capForColumn("x_luca_model_integration_comment_at") === 300);
check("Elysium Integration Like & RT is first-300", capForColumn("x_elysium_integration_at") === 300);
check("Elysium Integration comment is first-300", capForColumn("x_elysium_integration_comment_at") === 300);
check("Elysium Lending Like & RT is first-300", capForColumn("x_elysium_lending_at") === 300);
check("Elysium Lending comment is first-300", capForColumn("x_elysium_lending_comment_at") === 300);
check("Peach Launchpad Like & RT is first-300", capForColumn("x_peach_integration_at") === 300);
check("Peach Launchpad comment is first-300", capForColumn("x_peach_integration_comment_at") === 300);
check("Synthra Like & RT is first-300", capForColumn("x_synthra_integration_at") === 300);
check("Synthra comment is first-300", capForColumn("x_synthra_integration_comment_at") === 300);
check("Tower Like & RT is first-300", capForColumn("x_tower_integration_at") === 300);
check("Tower comment is first-300", capForColumn("x_tower_integration_comment_at") === 300);
check("comment keeps the 1,000 cap", capForColumn("x_commented_at") === 1000);
check("an uncapped column has no cap", capForColumn("x_llama_at") === undefined);
check("linked is not capped", !("linked" in CAPPED_X_TASKS));
check("followed is not capped", !("followed" in CAPPED_X_TASKS));
check("retweeted is not capped", !("retweeted" in CAPPED_X_TASKS));
check("launch is not capped", !("launch" in CAPPED_X_TASKS));

// The columns the write path checks membership against.
check("comment column is capped", isCappedColumn("x_commented_at"));
check("retweet column is NOT capped", !isCappedColumn("x_retweeted_at"));
check("launch column is NOT capped", !isCappedColumn("x_launch_at"));
check("llama column is NOT capped", !isCappedColumn("x_llama_at"));
check("follow column is NOT capped", !isCappedColumn("x_followed_at"));
check("link column is NOT capped", !isCappedColumn("x_linked_at"));
check("an unknown column is not capped", !isCappedColumn("x_bitget_at"));

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
