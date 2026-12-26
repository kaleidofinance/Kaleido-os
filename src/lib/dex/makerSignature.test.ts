/** Run: npx tsx src/lib/dex/makerSignature.test.ts */
import { ethers } from "ethers";
import { walletAcceptsSignature } from "./makerSignature";

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, detail: unknown = "") => {
  if (cond) pass++;
  else fail++;
  console.log(`  ${cond ? "ok  " : "FAIL"} ${name}${cond ? "" : ` ${detail}`}`);
};

const MAKER = "0x1111111111111111111111111111111111111111";
const DIGEST = "0x" + "ab".repeat(32);
const ask = (getCode: () => Promise<string>, call: () => Promise<string>) =>
  walletAcceptsSignature({ getCode, call }, MAKER, DIGEST, "0x1234");
const word = (sel: string) => sel + "0".repeat(56);

async function main() {
  const contract = async () => "0x6001";
  let r = await ask(async () => "0x", async () => word("0x1626ba7e"));
  check("an ordinary wallet cannot have an unrecoverable signature", r === "no", r);
  r = await ask(contract, async () => word("0x1626ba7e"));
  check("a smart wallet that says yes is accepted", r === "yes", r);
  r = await ask(contract, async () => word("0xffffffff"));
  check("a smart wallet that says no is refused", r === "no", r);
  r = await ask(contract, async () => "0x");
  check("a contract with no answer is refused", r === "no", r);
  r = await ask(contract, async () => {
    throw ethers.makeError("reverted", "CALL_EXCEPTION");
  });
  check("a revert is refused", r === "no", r);
  r = await ask(contract, async () => {
    throw new Error("timeout");
  });
  check("an outage during the check is not a refusal", r === "unknown", r);
  r = await ask(async () => {
    throw new Error("timeout");
  }, async () => "0x");
  check("an outage reading the wallet is not a refusal", r === "unknown", r);
  console.log(`\n${pass} passed, ${fail} failed\n`);
  if (fail > 0) process.exit(1);
}
main();
