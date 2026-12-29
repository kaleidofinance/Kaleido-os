// Asks ATLAS mainnet whether Kaleido's Builder ID and Account ID belong together.
// Read-only. Run: npm run atlas:check
import { atlasClient } from "../src/lib/atlas/client";
import {
  ATLAS_MAINNET,
  KALEIDO_BUILDER_ACCOUNT_ID,
  KALEIDO_BUILDER_ID,
} from "../src/lib/atlas/config";

const atlas = atlasClient();
const version = await atlas.call("atlas.getVersion", {});
const builder = await atlas.call("atlas.getBuilder", {
  accountAddress: KALEIDO_BUILDER_ACCOUNT_ID,
});
const chainOk = version.signing.chainId === ATLAS_MAINNET.chainId;
const pairOk = builder.builderId === KALEIDO_BUILDER_ID;
console.log(`${chainOk ? "ok  " : "FAIL"} signing chain ID ${version.signing.chainId}`);
console.log(`${pairOk ? "ok  " : "FAIL"} the Account ID's Builder ID is ${builder.builderId}`);
process.exitCode = chainOk && pairOk ? 0 : 1;
