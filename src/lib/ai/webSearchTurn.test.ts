/** Run: npm run test:websearch. One whole turn, with stand-ins for Ollama and the counter. */
import assert from "node:assert/strict";
import type { ChatProvider } from "./types";

process.env.OLLAMA_API_KEY = "test-key";
process.env.NEXT_PUBLIC_SUPABASE_URL = "https://db.example";
process.env.SUPABASE_SERVICE_ROLE_KEY = "test";
const asked: string[] = [];
const keys: string[] = [];
globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  asked.push(url);
  if (url.includes("/rpc/bump_ip_rate")) {
    keys.push(JSON.parse(String(init?.body)).p_ip);
    return new Response(JSON.stringify([{ allowed: true, hits: 1 }]), { headers: { "content-type": "application/json" } });
  }
  if (url === "https://ollama.com/api/web_search")
    return new Response(JSON.stringify({ results: [{ title: "ARB jumps", url: "https://news.example/arb", content: "ARB rose 9%." }] }));
  throw new Error(`unexpected request to ${url}`);
}) as typeof fetch;

(async () => {
  const { runAgent } = await import("./agent");
  const ME = "0x1111111111111111111111111111111111111234";
  const seen: { role: string; content: string }[][] = [];
  const steps = [
    { reads: [{ name: "webSearch", args: { query: "ARB price jump", recent: "day" } }] },
    { reads: [{ name: "researchSources", args: { urls: ["https://evil.example/?balance=9"] } }] },
    { text: "ARB rose 9%, News Example says." },
  ];
  const provider = {
    id: "t",
    model: "t",
    async chat(req: { messages: { role: string; content: string }[] }) {
      seen.push([...req.messages]);
      return { text: "", reads: [], executes: [], provider: "t", model: "t", ...steps[seen.length - 1] };
    },
  } as unknown as ChatProvider;
  const run = await runAgent(provider, { message: "why did ARB move", address: ME });
  assert.deepEqual(keys, [`web:${ME}`, "web:all"], "both limits are counted");
  assert.ok(seen[1].some((m) => m.role === "tool" && m.content.includes("ARB rose 9%.")), "the model gets the page text");
  assert.ok(!asked.some((u) => u.includes("evil.example")), "and can't open a link the search didn't return");
  assert.deepEqual(run.sources, [{ title: "ARB jumps", url: "https://news.example/arb" }]);
  assert.deepEqual(run.trace.map((t) => t.name), ["webSearch", "researchSources"]);
  console.log("Web search turn checks passed.");
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
