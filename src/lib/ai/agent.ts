import {
  TOOL_CATALOG,
  buildSystemPrompt,
  runReadTool,
  type ChatMessage,
  type ChatProvider,
  type ChatResult,
  type Guardrails,
  type NetworkMode,
  type ReadCall,
} from "./index";
import { PERP_PROMPT, isPerpTool, runPerpRead } from "./perpTools";
import {
  WEB_SEARCH,
  WEB_SEARCH_TOOL,
  runWebSearch,
  safeLinks,
  webSearchOn,
  webSearchPrompt,
  type WebAnswer,
  type WebSource,
} from "./webSearch";
import { filterToolsForTurn, isExecuteTool } from "./toolCatalog";
import { GAVE_UP, NUDGE, liftCalls, onlyAnnounces } from "./unfinished";
import { readKey } from "./readKey";
import { capabilityPrompt, type CapabilitySnapshot } from "./capabilities";
import { targetChainHint } from "./targetChain";
import type { TurnContext } from "./turnContext";

/**
 * The agent loop.
 *
 * Every READ tool in the catalog is reachable here — not just a hardcoded
 * default. Whatever the model calls (getQuote, getPortfolio, getMarkets,
 * getChains, in any combination or order) gets executed server-side and fed
 * back, so "plan across protocols and chains" actually has the tools to do
 * it: check markets, get a quote, check where funds sit across chains, then
 * commit to a plan.
 *
 * Bounded at MAX_READ_ROUNDS so a model that never converges can't loop
 * forever — after the cap we return whatever text it has rather than error.
 *
 * Within one turn a given read runs once: asking the chain the same question
 * again cannot improve the answer and has been observed to degrade it, so
 * repeats are served from the results already in hand. See `served` below.
 *
 * On the very first turn, if the model didn't ask for anything but we have a
 * wallet address, we still seed portfolio context — most opening messages
 * ("what should I do?") benefit from it even when the model doesn't think to
 * ask, and it costs one extra read tool call to get right by default.
 */

const MAX_READ_ROUNDS = 3;

export interface AgentInput {
  message: string;
  /** Stable id shared by every provider/tool phase of one server turn. */
  requestId?: string;
  /**
   * The server-validated scope for this turn. When present, this is authoritative
   * over the legacy scalar fields below; keeping it as one object prevents a
   * provider/read branch from accidentally mixing a chain or mode from another
   * request path.
   */
  context?: TurnContext;
  /** Server-owned capability snapshot for this chain/mode scope. */
  capabilities?: CapabilitySnapshot;
  address?: string;
  chainId?: number;
  limits?: Guardrails;
  /**
   * Docs sections the client matched to this question, for the model to answer
   * from. Optional and advisory: the model may still call reads. Present so a
   * question the docs answer costs one round instead of two or three tool
   * calls rebuilding what a page already says, and so its answer cites the
   * protocol's own text. Sanitised by the route before it gets here.
   */
  grounding?: { title: string; heading: string; href: string; text: string }[];
  /**
   * What was already said in this conversation, oldest first, excluding
   * `message` itself.
   *
   * Absent until 2026-09-03, and its absence was visible to users. The turn is
   * local-first: the grammar and the FAQ answer most sentences on the client and
   * only what neither can read reaches this loop. So the model was routinely
   * handed the *second half* of an exchange — "use USDC" with no record that
   * anything had offered USDC — and it either asked the user to repeat
   * themselves or guessed at which of Luca's own earlier answers it was
   * continuing.
   *
   * Every entry is client input and is sanitised at the route, not here: this
   * loop's contract is that `messages` is already fit to send. See
   * `historyFromBody` in app/api/chat/route.ts for the bound and the trimming,
   * and note the shape is deliberately `ChatMessage` and not the page's `Msg` —
   * a turn's plan, cards and trace are frames the client draws, and replaying
   * them into a prompt would spend tokens on our own rendering.
   */
  history?: ChatMessage[];
  /**
   * Cap on read rounds for this turn. 0 makes the call single-shot — the
   * normalizer tier, which must never read the chain (see lib/ai/normalizer.ts).
   * Defaults to MAX_READ_ROUNDS; never raises it.
   */
  maxReadRounds?: number;
  /** Mainnet-first prompt directive; kept for the model's product facts. */
  mainnetOnly?: boolean;
  /** Exclusive network mode used by live read tools and chain sweeps. */
  networkMode?: NetworkMode;
  /** Server-validated hint that this turn requires a live-analysis preflight. */
  analysisMode?: "live";
  /** When true, strip all execute tools and forbid transaction proposals. */
  readOnly?: boolean;
  /** Whether this wallet may trade ATLAS perps through Luca. */
  perps?: boolean;
  /**
   * Text appended after the base prompt and the docs reference — the
   * normalizer's product facts, glossary and rules. Last, so its rules win
   * where they narrow the base prompt's.
   */
  systemAddendum?: string;
}

/**
 * The reply, plus what was read to reach it.
 *
 * `trace` is the loop's own record: every read tool that actually ran, in order,
 * across every round. It used to be discarded — `result` is only the final
 * round, so a turn that read a portfolio, then a quote, then answered came back
 * with `reads: []` and no sign that either call had happened.
 *
 * It is the closest thing to the model's reasoning this route can honestly
 * report. No provider thinking is requested, so there are no reasoning tokens to
 * show; what there is, is which questions it asked about the outside world before
 * answering. The frontend turns these into the turn's thought process — see
 * `traceFromChat` in src/lib/v2/agentTurn.ts.
 */
export interface AgentRun extends ChatResult {
  trace: ReadCall[];
  /**
   * Read-rounds this turn ran — grounding passes where reads executed, their
   * results were fed back, and the model was asked again. 0 for a turn answered
   * outright with no tool calls; MAX_READ_ROUNDS is the ceiling. Distinct from
   * `trace.length` (the total reads): one round can run several reads at once, so
   * a four-read turn may be one round or four. Both travel to the turn log — see
   * logAgentTurn — as the two numbers that say how hard the turn worked.
   */
  rounds: number;
  /** Pages a web search returned, best first. Listed under the answer. */
  sources?: WebSource[];
}

/**
 * Optional hooks that let a caller watch the turn happen instead of waiting for
 * it. Passing none is the whole of the old behaviour, unchanged.
 *
 * The loop is the only place that knows a turn is several model calls with tool
 * work between them, so it is the only place that can report progress in the
 * order it happened. Without this, a caller streaming the provider directly
 * would emit each round's prose with no way to tell which round was the answer.
 */
export interface AgentEvents {
  /**
   * Prose as the model writes it. Requesting deltas is what opts the loop into
   * `provider.chatStream`; a provider that does not implement it silently falls
   * back to the buffered call and this is simply never called.
   *
   * Fires for *every* round, including the ones that turn out to be preamble
   * ("Let me check your balances") before a tool call. `onReads` marks those
   * boundaries, so a caller can tell the answer from the thinking out loud.
   */
  onText?: (delta: string) => void;
  /**
   * One round's reads, fired after they have actually run — the same calls, in
   * the same order, that land in `trace`. Reaching this at all means the round
   * just streamed was not the final one.
   */
  onReads?: (calls: ReadCall[]) => void;
}

export async function runAgent(
  provider: ChatProvider,
  input: AgentInput,
  events?: AgentEvents,
): Promise<AgentRun> {
  const scopedAddress = input.context ? input.context.address : input.address;
  const scopedChainId = input.context ? input.context.chainId : input.chainId;
  const scopedMainnetOnly = input.context
    ? input.context.mainnetOnly
    : input.mainnetOnly;
  const scopedNetworkMode = input.context
    ? input.context.networkMode
    : input.networkMode;
  const system = buildSystemPrompt({
    address: scopedAddress,
    chainId: scopedChainId,
    limits: input.limits,
  });

  /* Composed here rather than inside the builder: the builder describes who
     Luca is, and that does not change per question. This block does. It is
     framed as reference, not instruction - the model may quote it, and should
     prefer it to guessing, but it is not told the answer is in there, because
     sometimes it is not and a model told otherwise will make it fit. */
  const systemWithDocs = input.grounding?.length
    ? system +
      "\n\nReference from the docs, matched to this question. Prefer it to reconstructing the same facts from tool calls, answer from it in your own words — you have read it so the user does not have to; do not send them to read it or hand them a path. If it does not answer the question, ignore it.\n" +
      input.grounding
        .map(
          (g) =>
            `\n[${g.title}${g.heading && g.heading !== g.title ? ` › ${g.heading}` : ""}] (${g.href})\n${g.text}`,
        )
        .join("\n")
    : system;

  /* History first, then this turn's message. The loop appends its own
     assistant/tool-result pairs onto the end of this array, so prior turns have
     to be in front of the current message or the round-trips would interleave
     with them and the model would read the tool results as answering an older
     question. */
  const canSearch = webSearchOn() && Boolean(scopedAddress);
  const web = canSearch && input.maxReadRounds !== 0;
  const systemFinal = [
    systemWithDocs,
    input.capabilities ? capabilityPrompt(input.capabilities) : null,
    input.readOnly
      ? "READ-ONLY RESEARCH MODE: Do not call execute tools or propose signable transactions. Answer, analyze, and cite live reads or sourced research only."
      : null,
    input.systemAddendum ?? null,
    input.perps ? PERP_PROMPT : null,
    web ? webSearchPrompt() : null,
    canSearch && !web
      ? "News, why a price moved, or any recent fact from outside Kaleido: reply with exactly the word ESCALATE."
      : null,
  ]
    .filter((part): part is string => Boolean(part))
    .join("\n\n");

  const messages: ChatMessage[] = [
    ...(input.history ?? []),
    { role: "user", content: input.message },
  ];

  const trace: ReadCall[] = [];
  /* Every read this turn has already run, by readKey. A preflight read is
     seeded below for live yield/lending analysis, and model-requested reads
     share this map so the same chain question is never fetched twice. */
  const served = new Map<string, unknown>();

  const liveYieldQuestion =
    input.analysisMode === "live" &&
    /\b(?:yield|lend(?:ing)?|borrow(?:ing)?|loan|apy|apr|rate|liquidity|pool|stake|staking|vault)\b/i.test(
      input.message,
    );
  const liveExternalQuestion =
    input.analysisMode === "live" &&
    /\b(?:external|protocol|venue|aggregator|across\s+(?:protocol|chain|market)|compare)\b/i.test(
      input.message,
    );
  const liveCapabilityQuestion =
    input.analysisMode === "live" &&
    /\b(?:support(?:s|ed)?|integrat(?:e|ed|ion)|launchpad|aggregator|capabilit(?:y|ies)|what\s+can\s+(?:kaleido|luca)|available)\b/i.test(
      input.message,
    );
  const liveAnalyticsQuestion =
    input.analysisMode === "live" &&
    /\b(?:analytics?|revenue|protocol\s+fees?|all[-\s]?time|activity|total\s+(?:volume|fees)|how\s+much\s+(?:volume|revenue)|swaps?|bridges?)\b/i.test(
      input.message,
    );
  const targetChain = targetChainHint(
    input.message,
    scopedNetworkMode ?? "mainnet",
  );
  const preflights: ReadCall[] = [];
  if (input.maxReadRounds !== 0) {
    if (liveYieldQuestion) {
      preflights.push({
        name: "getYieldSources",
        args: { limit: 12, ...(targetChain ? { targetChain } : {}) },
      });
    }
    if (liveExternalQuestion) {
      preflights.push({
        name: "getExternalPools",
        args: { limit: 12, ...(targetChain ? { targetChain } : {}) },
      });
    }
    if (liveCapabilityQuestion) {
      preflights.push({
        name: "getProtocolCapabilities",
        args: targetChain ? { targetChain } : {},
      });
    }
    if (liveAnalyticsQuestion) {
      preflights.push({
        name: "getAnalytics",
        args: targetChain ? { targetChain } : { scope: "all" },
      });
    }
  }
  if (preflights.length > 0) {
    await Promise.all(
      preflights.map(async (preflight) => {
        served.set(
          readKey(preflight.name, preflight.args),
          await runReadTool(
            preflight.name,
            preflight.args,
            scopedChainId,
            scopedMainnetOnly,
            scopedNetworkMode,
            scopedAddress,
          ),
        );
      }),
    );
    trace.push(...preflights);
    messages.push({
      role: "assistant",
      content: "(live analysis preflight)",
    });
    messages.push({
      role: "user",
      content:
        "Live preflight tool result:\n\n" +
        JSON.stringify(
          [
            ...preflights.map((preflight) => ({
              tool: preflight.name,
              args: preflight.args,
              result: served.get(readKey(preflight.name, preflight.args)),
            })),
          ],
          null,
          2,
        ) +
        "\n\nUse this live data before answering. Do not turn unavailable or unsupported into zero or a guess.",
    });
  }

  let tools = [
    ...filterToolsForTurn(input.capabilities, {
      readOnly: input.readOnly,
      perps: input.perps,
    }),
    ...(web ? [WEB_SEARCH_TOOL] : []),
  ];
  /* Set once this turn has read text from outside Kaleido. That text may try to
     give orders, so from then on no trade can be proposed. */
  let outside = false;
  const sources: WebSource[] = [];

  /* One call site for the model, so every round streams or none does. Streaming
     is chosen per turn rather than per provider: the caller asking for deltas is
     what makes them worth the different code path. */
  const names = tools.map((t) => t.name);
  let writtenTrade = false;
  const ask = async (): Promise<ChatResult> => {
    const reply = await (events?.onText && provider.chatStream
      ? provider.chatStream(
          { system: systemFinal, messages, tools },
          events.onText,
        )
      : provider.chat({ system: systemFinal, messages, tools }));
    /* A read written out as text is run like any other. A trade written that way
       is not trusted: the model is asked again instead. */
    const lifted = liftCalls(reply.text, names);
    if (!lifted.calls.length) return reply;
    const reads = lifted.calls.filter((c) => !isExecuteTool(c.name));
    if (reads.length < lifted.calls.length && !outside) writtenTrade = true;
    return { ...reply, text: lifted.text, reads: [...reply.reads, ...reads] };
  };

  let result = await ask();
  /* Grounding passes that ran. Incremented once per loop iteration that fed a
     context block back and re-asked — so a turn answered on the first call
     without a tool stays 0, and the count matches how many times the model was
     handed fresh reads to reason over. Reported on the run for the turn log. */
  let rounds = 0;

  /**
   * Every read this turn has already run, by `readKey`.
   *
   * A turn is one question from the user, so asking the chain the same thing
   * twice inside it cannot produce a better answer — but it can produce a worse
   * one. Observed twice in a row on 2026-08-31: getPortfolio ran, came back with
   * zeros, ran again on the same address, and the second call reported collateral
   * and health factor unavailable. Sepolia-class endpoints return a rate limit as
   * HTTP 200 with a JSON-RPC error (see lib/dex/rpcRetry.ts), so a needless retry
   * is exactly where that surfaces. The reply then opened by retracting itself —
   * "correction on what I said a moment ago" — which reads as the agent being
   * unreliable about the user's own balance.
   *
   * The duplicate turned out to be the seed below rather than the model asking
   * twice, and this map is what the seed's guard now reads. It covers the model
   * repeating itself too, which is cheap to do once the keys exist: a repeat is
   * served from here instead of re-rolling the dice, and the round that asked for
   * nothing new adds no line to the trace, because it did not touch the chain and
   * a second "checked your positions" is noise in a transcript whose whole purpose
   * is to be short.
   */
  const roundCap = Math.min(
    MAX_READ_ROUNDS,
    input.maxReadRounds ?? MAX_READ_ROUNDS,
  );
  /* Replies that only announced a check. Two more tries, then we say so. */
  let nudges = 0;
  const unfinished = () =>
    result.executes.length === 0 &&
    (writtenTrade || onlyAnnounces(result.text));
  const nudge = async () => {
    nudges++;
    writtenTrade = false;
    messages.push({ role: "assistant", content: result.text || "(no answer)" });
    messages.push({ role: "user", content: NUDGE });
    /* Tells the client that the prose so far was a step, not the answer. */
    events?.onReads?.([]);
    result = await ask();
  };
  for (let round = 0; round < roundCap; round++) {
    while (nudges < 2 && result.reads.length === 0 && unfinished()) await nudge();
    // Execute verbs mean it had what it needed — stop.
    if (result.executes.length > 0) break;

    let repeated = 0;

    if (result.reads.length > 0) {
      /* Run exactly what the model asked for, whatever mix of tools that is, all
         against the chain the user is actually connected to — minus anything it
         has already asked for this turn, which `served` answers instead. */
      const fresh = result.reads.filter(
        (r) => !served.has(readKey(r.name, r.args)),
      );
      repeated = result.reads.length - fresh.length;

      await Promise.all(
        fresh.map(async (r) => {
          served.set(
            readKey(r.name, r.args),
            await (web && r.name === WEB_SEARCH
              ? runWebSearch(r.args, scopedAddress)
              : input.perps && isPerpTool(r.name)
              ? runPerpRead(r.name, r.args, scopedAddress)
              : runReadTool(
              r.name,
              outside && r.name === "researchSources"
                ? { urls: safeLinks(r.args.urls, input.message, sources) }
                : r.args,
              scopedChainId,
              scopedMainnetOnly,
              scopedNetworkMode,
              scopedAddress,
            )),
          );
        }),
      );

      /* Recorded after the await, so the trace lists reads that ran rather than
         reads that were requested: a tool that throws takes the whole round down
         with it, and it should not leave a line claiming it was consulted. A
         repeat is left out for the same reason — nothing ran. The round is still
         announced when nothing was fresh, because that frame is also what tells
         the client this prose was preamble; withholding it would leave a
         paragraph sitting in the reply that the saved version does not contain. */
      if (fresh.some((r) => r.name === WEB_SEARCH || r.name === "researchSources")) {
        outside = true;
        tools = tools.filter((t) => t.kind !== "execute");
        for (const r of fresh) {
          if (r.name !== WEB_SEARCH) continue;
          const found = (served.get(readKey(r.name, r.args)) as WebAnswer).results ?? [];
          for (const f of found)
            if (!sources.some((s) => s.url === f.url)) sources.push({ title: f.title, url: f.url });
        }
      }
      const ran = fresh.map((r) => ({ name: r.name, args: r.args }));
      trace.push(...ran);
      events?.onReads?.(ran);

      const toolCalls = result.reads.map((r, idx) => ({
        id: r.id ?? `call_${round}_${idx}`,
        name: r.name,
        args: r.args,
      }));
      messages.push({
        role: "assistant",
        content: result.text,
        toolCalls,
      });
      const repeatHint = repeated
        ? "\n\nNote: You already asked for some of this earlier in the turn; it will not change within this turn — answer from it rather than reading again."
        : "";
      for (let idx = 0; idx < result.reads.length; idx++) {
        const r = result.reads[idx];
        const tc = toolCalls[idx];
        const payload = served.get(readKey(r.name, r.args));
        messages.push({
          role: "tool",
          toolCallId: tc.id,
          name: r.name,
          content:
            JSON.stringify(payload, null, 2) +
            (idx === result.reads.length - 1 ? repeatHint : ""),
        });
      }
    } else {
      // Nothing left to ground on — whatever text the model has is final.
      break;
    }

    rounds++;
    result = await ask();
  }

  /* A trade the model names anyway is dropped, whatever tools it was offered. */
  if (outside && result.executes.length > 0)
    result = {
      ...result,
      executes: [],
      text: result.text.trim() || "I've read the sources. Tell me the trade you want in your next message and I'll prepare it.",
    };
  if (roundCap > 0) {
    while (nudges < 2 && unfinished()) await nudge();
    if (outside && result.executes.length > 0) result = { ...result, executes: [] };
    if (unfinished()) result = { ...result, text: GAVE_UP };
  }

  return {
    ...result,
    trace,
    rounds,
    ...(sources.length && result.text !== GAVE_UP ? { sources } : {}),
  };
}

/**
 * runAgent, but across a provider chain: the first provider is tried, and if it
 * ERRORS before anything has been emitted to the caller, the next provider is
 * tried, and so on. A model outage (401, 429, 5xx, timeout, connection reset)
 * therefore degrades to the next backend instead of failing the turn — the
 * resilience the failover exists for.
 *
 * Failover is gated on "nothing emitted yet": once text or a read round has been
 * streamed to the client (`dirty`), switching backends mid-answer would replay or
 * contradict what the user already saw, so from that point the error propagates.
 * On the non-streaming path nothing is emitted until the end, so every provider
 * in the chain is genuinely tried. Retrying is safe because the model never sets
 * addresses or amounts — the deterministic builder does, after this returns.
 *
 * A HANG is failed over too, not just a fast error — which it was not before. A
 * provider's own request timeout is 60s, the same as the whole function's budget
 * (maxDuration), so waiting for a stalled primary to throw left no time for a
 * backend that would have answered; the failover the doc-comment promised for a
 * "timeout" never actually reached the second provider. So on the STREAMING path,
 * each non-last provider is raced against a first-sign-of-life deadline: if it has
 * emitted nothing within `STALL_MS`, it is treated as hung and the next backend is
 * tried, while the stalled attempt is abandoned (its rejection swallowed). Gated
 * to streaming because the JSON path emits nothing until the end and so cannot
 * tell a hung provider from a slow-but-working one — there, the old behaviour
 * (fail over only on a thrown error) stands.
 */
const STALL_MS = Number(process.env.AGENT_STALL_MS) || 12_000;

/**
 * Extra attempts against the SAME provider on a transient error before giving
 * up or failing over. The gateway throws an intermittent reasoning-service
 * error (~1 in 3 measured 2026-09-17) and in production the chain is often a
 * single provider, so there is nothing to fail over TO — a lone blip became the
 * user's whole answer. A retry is only ever taken when nothing has been
 * streamed yet, so it can never double up a reply; the reads it re-runs are
 * read-only. One retry turns ~33% failure into ~11%; two into ~4%.
 */
const RETRY_PER_PROVIDER = Number(process.env.AGENT_RETRY_PER_PROVIDER) || 1;

export async function runAgentWithFailover(
  providers: ChatProvider[],
  input: AgentInput,
  events?: AgentEvents,
): Promise<AgentRun> {
  if (providers.length === 0) throw new Error("No model provider configured.");

  let dirty = false;
  const guarded: AgentEvents | undefined = events && {
    onText: events.onText
      ? (d: string) => {
          dirty = true;
          events.onText!(d);
        }
      : undefined,
    onReads: events.onReads
      ? (r: ReadCall[]) => {
          dirty = true;
          events.onReads!(r);
        }
      : undefined,
  };

  let lastError: unknown;
  for (let i = 0; i < providers.length; i++) {
    const isLast = i === providers.length - 1;
    /* Each provider gets RETRY_PER_PROVIDER extra attempts on a transient error,
       as long as nothing has streamed yet (checked in the catch). A stall breaks
       out to the next provider instead — a hung backend does not un-hang on a
       retry. */
    for (let retry = 0; ; retry++) {
      const attempt = runAgent(providers[i], input, guarded);
      try {
        /* No watchdog on the last provider, or on the JSON path (no events): let it
         run to its own timeout, since there is no backend left to fail over to and
         no first-token signal to judge a stall by. */
        if (isLast || !events) return await attempt;

        let timer: ReturnType<typeof setTimeout> | undefined;
        const stalled = new Promise<"stall">((resolve) => {
          timer = setTimeout(() => resolve("stall"), STALL_MS);
        });
        const outcome = await Promise.race([
          attempt.then((r) => ({ kind: "done" as const, r })),
          stalled.then(() => ({ kind: "stall" as const })),
        ]);
        clearTimeout(timer);

        if (outcome.kind === "done") return outcome.r;
        /* The deadline fired. If the provider has shown any life it is slow, not
         hung — wait for it to finish, and let a real error propagate. */
        if (dirty) return await attempt;
        /* Hung with nothing emitted: move on. Swallow the abandoned attempt's
         eventual rejection so it cannot surface as an unhandled rejection. */
        attempt.catch(() => {});
        lastError = new Error(
          `Provider ${providers[i].id} stalled (no output in ${STALL_MS}ms).`,
        );
        break;
      } catch (err) {
        lastError = err;
        /* Already streamed — cannot retry or fail over without doubling the reply. */
        if (dirty) throw err;
        /* A transient error with nothing shown yet: try this provider again before
         moving on. Cheap insurance for the common single-provider chain. */
        if (retry < RETRY_PER_PROVIDER) continue;
        /* Retries spent. Surface on the last provider; otherwise fail over. */
        if (isLast) throw err;
        break;
      }
    }
  }
  throw lastError;
}
