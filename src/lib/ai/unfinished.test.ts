/* Replies that stop before the answer. Run with `npm run test:unfinished`. */
import { runAgent } from "./agent";
import type { ChatInput, ChatProvider, ChatResult } from "./types";
import { GAVE_UP, liftCalls, onlyAnnounces } from "./unfinished";

let pass = 0;
let fail = 0;
const check = (name: string, ok: boolean, got: unknown = "") => {
  ok ? pass++ : fail++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` ${JSON.stringify(got)}`}`);
};

const names = ["getPerpAccount", "getChains", "swap"];
const seen = liftCalls("checking your ATLAS perp positionsgetPerpAccount{}", names);
check("the reply from the live site", seen.text === "checking your ATLAS perp positions" && seen.calls[0]?.name === "getPerpAccount", seen);
const nested = liftCalls('x getChains({"a":{"b":"}"}}) y', names);
check("nested arguments", JSON.stringify(nested.calls[0]?.args) === '{"a":{"b":"}"}}' && nested.text === "x  y", nested);
check("two calls", liftCalls('getChains{}getPerpAccount{"q":1}', names).calls.length === 2);
check("prose naming a tool is left alone", liftCalls("swap {your} tokens, or swap", names).calls.length === 0);
check("broken arguments are left alone", liftCalls('getChains{"a":', names).calls.length === 0);

for (const t of [
  "checking your ATLAS account balances and positions",
  "Checking your balances.",
  "Let me check your lending positions",
  "I'll look up the pools on Arc…",
  "Sure, let me pull your open orders.",
]) check(`unfinished: ${t}`, onlyAnnounces(t));
for (const t of [
  "You have no open loans or collateral deposited on this chain.",
  "Checking your balance requires a connected wallet.",
  "Your balance is $14.39.",
  "Look at the Perps tab to see your open orders.",
  "Check your wallet to confirm the signature.",
  "Let me know which token you want to use.",
  "I'll need an amount. How much do you want to put in?",
  "Getting started is easy: connect a wallet.",
  "Checking your balances\n\n```cards\n[]\n```",
  "",
]) check(`finished: ${t.slice(0, 50)}`, !onlyAnnounces(t));

const say = (text: string, reads: ChatResult["reads"] = []): ChatResult => ({ text, reads, executes: [], provider: "fake", model: "m" });
const fake = (...replies: ChatResult[]) => {
  const inputs: ChatInput[] = [];
  const next = async (i: ChatInput) => {
    inputs.push({ ...i, messages: [...i.messages] });
    return replies[Math.min(inputs.length, replies.length) - 1];
  };
  return {
    inputs,
    provider: { id: "fake", model: "m", chat: next, chatStream: async (i, on) => { const r = await next(i); on(r.text); return r; } } as ChatProvider,
  };
};
const ask = { message: "which chains?", chainId: 5042 };

async function main() {
  const leaked = fake(say("checking the chainsgetChains{}"), say("Kaleido runs on Arc."));
  let r = await runAgent(leaked.provider, ask);
  check("a written-out read is run, then answered", r.text === "Kaleido runs on Arc." && r.trace[0]?.name === "getChains", r);

  const spend = fake(say('swap{"amount":"5"}'), say("How much do you want to swap?"));
  r = await runAgent(spend.provider, ask);
  check("a written-out trade is never run", r.executes.length === 0 && r.trace.length === 0 && r.text === "How much do you want to swap?", r);

  const stops = fake(say("checking your balances"), say("You hold 5 USDC."));
  const rounds: number[] = [];
  r = await runAgent(stops.provider, ask, { onText: () => {}, onReads: (x) => rounds.push(x.length) });
  check("asked again once, and the first line is marked as a step", r.text === "You hold 5 USDC." && stops.inputs.length === 2 && rounds.join() === "0", { r, rounds });

  const never = fake(say("checking your balances"));
  r = await runAgent(never.provider, ask);
  check("gives up plainly", r.text === GAVE_UP && never.inputs.length === 3, { r, n: never.inputs.length });

  const greedy = fake(say("checking", [{ name: "getChains", args: {} }]), say("checking more", [{ name: "getChains", args: {} }]), say("checking more", [{ name: "getChains", args: {} }]), say("checking your chains", [{ name: "getChains", args: {} }]), say("Arc."));
  r = await runAgent(greedy.provider, ask);
  check("out of rounds: told to answer", r.text === "Arc.", r);

  const fine = fake(say("Hello."));
  r = await runAgent(fine.provider, ask);
  check("a normal answer costs one call", r.text === "Hello." && fine.inputs.length === 1);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
main();
