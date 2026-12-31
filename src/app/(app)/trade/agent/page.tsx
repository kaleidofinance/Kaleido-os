"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import Link from "next/link";
import { useActiveAccount } from "thirdweb/react";
import { quotaSessionMessage } from "@/lib/ai/quotaIdentity";
import { useWalletV2 } from "@/hooks/v2/useWalletV2";
import { useConnectWallet } from "@/lib/wallet";
import { useAgentSettings } from "@/hooks/v2/useAgentSettings";
import AgentModelSelector from "@/components/v2/AgentModelSelector";
import { useBorrowV2 } from "@/hooks/v2/useBorrowV2";
import { useV3Positions } from "@/hooks/dex/useV3Positions";
import { usePortfolio, type Portfolio } from "@/hooks/usePortfolio";
import { useLocalPlanner } from "@/hooks/v2/useLocalPlanner";
import { useChatHistory, type Msg } from "@/hooks/v2/useChatHistory";
import { useAgentTasks } from "@/hooks/v2/useAgentTasks";
import { isTerminalTaskStatus } from "@/lib/ai/taskRuntime";
import {
  chainTokens,
  chainsOffering,
  bridgeSourceCandidates,
} from "@/constants/tokens";
import { resolveChain } from "@/lib/ai/bridgeQuotes";
import { argusAddressToken } from "@/lib/argus/token";
import { ELYSIUM_CHAIN_ID } from "@/lib/elysium/addresses";
import { elysiumAddressToken } from "@/lib/elysium/token";
import { fetchHeldTokens, heldVocabulary } from "@/lib/wallet/heldTokens";
import { envVars } from "@/constants/envVars";
import type { IToken } from "@/constants/types/dex";
import { ARGUS_CHAIN_ID } from "@/lib/argus/addresses";
import AgentSettings from "@/components/v2/AgentSettings";
import AgentCards from "@/components/v2/AgentCards";
import Answer from "@/components/v2/Answer";
import dynamic from "next/dynamic";
import { useAtlasAccess } from "@/hooks/atlas/useAtlasAccess";
import { isPerpTalk, parsePerp, perpFromChat, proposePerp, type PerpAnswer } from "@/lib/atlas/luca";
import PlanReview, { type SettledStep } from "@/components/v2/PlanReview";
import ReceivePanel from "@/components/v2/ReceivePanel";
import SwapRoute from "@/components/v2/SwapRoute";
import { ChartToggle, usePublishChartPair } from "@/components/v2/ChartPanel";
import chart from "@/components/v2/ChartPanel.module.css";
import TxHistory from "@/components/v2/TxHistory";
import hist from "@/components/v2/TxHistory.module.css";
import { getChainMeta } from "@/constants/chains";
import { intentsFromChat } from "@/lib/v2/intents/fromChat";
import { traceFromChat } from "@/lib/v2/agentTurn";
import { readChatStream } from "@/lib/v2/chatStream";
import { renderIntent } from "@/lib/v2/intents";
import {
  cardsFromChat,
  figureCards,
  localCards,
  pastedTokenAddress,
  tokenFactsToAddressToken,
  tokenCardFrom,
  cardFollowUp,
  type CardTokenContext,
  type TokenFacts,
} from "@/lib/v2/cards";
import { planChainOf } from "@/lib/v2/intents/planChain";
import {
  ARRIVAL_WINDOW_MS,
  arrivalTarget,
  clearWatch,
  loadWatch,
  saveWatch,
  waitForArrival,
  type KeyValueStore,
} from "@/lib/v2/intents/afterBridge";
import { readBalanceOn } from "@/lib/chain/tokenBalance";
import {
  portfolioAnswer,
  healthAnswer,
  isPersonalHealthQuestion,
} from "@/lib/v2/cards/portfolio";
import { receiptFromSettled } from "@/lib/v2/cards/receipt";
import { readLifiPending } from "@/lib/bridge/lifiPending";
import { readCctpPending } from "@/lib/bridge/cctpPending";
import {
  readSynthraPending,
  removeSynthraPending,
} from "@/lib/bridge/synthraPending";
import { isCctpMinted } from "@/lib/bridge/cctpAttestation";
import {
  asksAboutLastResult,
  followThroughReply,
  reconcileFollowThrough,
  reviveFollowThrough,
  type FollowThrough,
} from "@/lib/v2/agentFollowThrough";
import { displayTxDetail, displayTxTitle } from "@/lib/v2/txDisplay";
import { matchFaq, isQuestionShaped } from "@/lib/ai/faq";
import { isCurrentChainQuestion } from "@/lib/ai/walletContext";
import {
  isDirectInstruction,
  isDirectFollowUp,
  isSlotReply,
  isStableExplanation,
} from "@/lib/ai/turnPolicy";
import {
  docsReply,
  groundingFor,
  MIN_ASK_SIMILARITY,
  outageReply,
  searchDocs,
} from "@/lib/ai/docsSearch";
import { visibleProse } from "@/lib/ai/actionsBlock";
import { createBrowserLocalIntentModel } from "@/lib/ai/browserLocalIntent";
import {
  poolQuestion,
  poolSnapshotAnswer,
  personalPortfolioQuestion,
} from "@/lib/ai/localMarketAnswer";
import { launchpadAnswer } from "@/lib/ai/localProtocolAnswer";
import { isLiveAnalysisRequest } from "@/lib/ai/liveAnalysis";
import {
  canUseBrowserLocalModel,
  type LocalIntentClassification,
} from "@/lib/ai/localIntent";
import {
  parseCommand,
  dollarSizedToken,
  parseFollowUp,
  containsActionVerb,
  fillSlot,
  clearSlot,
  draftFromCommand,
  capabilityHelp,
  type Command,
  type Draft,
  type ParseContext,
  type ParseResult,
  type Slot,
} from "@/lib/v2/intents/fromCommand";
import { fetchUsdPrice } from "@/lib/market/usdPrice";
import { arcLending } from "@/lib/lending/arcLending";

/* Read once: the registry is generated at build time. */
const ARC_LENDING = arcLending();
import { useTestnetMode } from "@/hooks/v2/useTestnetMode";
import { useTxLog } from "@/hooks/v2/useTxLog";
import { useBatchCalls } from "@/hooks/v2/useBatchCalls";
import { planRuns } from "@/lib/v2/intents/batch";
import { computeSuggestions } from "./suggestions";
import s from "./agent.module.css";

/**
 * Agent — Luca as a trading mode, shaped like a conversation.
 *
 * One well: a header naming who you are talking to, a transcript that owns the
 * leftover height, and a composer docked at the bottom.
 *
 * It used to wear the swap card's shape — prompt well, ↓ connector, plan well,
 * one full-width CTA — on the claim that describing a trade and filling the swap
 * form are the same act with a different input method. The claim is true and the
 * layout still failed, because a form's proportions gave the answer whatever
 * height five stacked non-shrinking controls left over: about one turn. Which
 * element is the content is not a style question.
 *
 * Wired to the real /api/chat route (AI engine + server-side auditor gate). When
 * a turn produces intents they render as numbered steps inside that turn and
 * sign through PlanReview — the same registry path a manual swap uses. The
 * engine emits intents; the frontend validates and signs them.
 */

/**
 * What the transcript's box is currently showing.
 *
 * It was already a surface that swaps its contents — it just had exactly one
 * thing to swap to, behind a `reviewing` boolean. Naming the state instead of
 * flagging it lets any surface land in that slot: receive today, send and
 * activity next, without another boolean each time.
 *
 * These are panels, not modals, and the distinction is behavioural. There is no
 * scrim and no focus trap; the composer below stays live, so typing a fresh
 * command is a valid way out and every panel also carries a Back control. The
 * one genuinely blocking step is signing, which PlanReview already owns.
 */
type Panel =
  | { kind: "idle" }
  | { kind: "plan" }
  | { kind: "perp" }
  | { kind: "receive" };

const PerpReview = dynamic(() => import("./_components/PerpReview"), {
  ssr: false,
});

/**
 * Where the expanded/compact preference lives.
 *
 * localStorage, matching agent *settings* rather than the transcript: how wide
 * you like the conversation is a standing preference about this screen, not
 * something about the conversation in it, and it should survive closing the tab
 * the way the slippage cap does. Nothing about a wallet is in it, so unlike the
 * thread it is not scoped per address.
 */
const WIDE_KEY = "kaleido.v2.agentExpanded";

/**
 * How many prior turns travel with a model request.
 *
 * Eight, i.e. four exchanges — one more than the server keeps, so the trimming
 * that decides what the model sees happens in exactly one place. Sending
 * slightly more than will be used costs a little bandwidth and buys the
 * property that changing the model's window is a one-file change on the server,
 * where the token bill is.
 */
const HISTORY_TURNS = 8;

/**
 * The transcript as a model can read it.
 *
 * Prose only. A `Msg` also carries `plan`, `cards`, `via` and `thinking`, and
 * none of them belong in a prompt: a plan is a signable artefact the auditor
 * already checked, cards are frames this client draws, `via` is our own routing,
 * and `thinking` is a record of reads whose results the loop re-fetches itself.
 * Replaying any of it would spend tokens describing our rendering to the model
 * that is meant to be reasoning about the user's money.
 *
 * Empty-text turns drop out — a receive panel or a card-only answer has prose of
 * "" — because a blank message is not a turn a model can interpret, and some
 * providers reject one outright.
 */
function historyForModel(
  thread: { role: "user" | "assistant"; text: string }[],
): { role: "user" | "assistant"; content: string }[] {
  return thread
    .slice(-HISTORY_TURNS)
    .filter((m) => m.text.trim().length > 0)
    .map((m) => ({ role: m.role, content: m.text }));
}

/*
 * The empty card's starting points live in ./suggestions, so a plain tsx test
 * can exercise the activity-aware row without importing this client page. The
 * row is intentionally short and state-derived rather than a product catalogue.
 */

/** What a perp answer adds to its message. */
const perpExtras = (a: PerpAnswer): Partial<Msg> => {
  const cards = localCards(a.cards ?? []);
  return { ...(cards.length ? { cards } : {}), ...(a.proposal ? { perp: a.proposal } : {}) };
};

export default function AgentPage() {
  const { chainId, address } = useWalletV2();
  const perpsAllowed = useAtlasAccess(address) === true;
  const activeAccount = useActiveAccount();
  const connectWallet = useConnectWallet();
  /* The exit request waiting on the Abstract wallet: set when the connect card
     is shown, replayed once the wallet is on Abstract (effect below send). */
  const [pendingExit, setPendingExitState] = useState<string | null>(null);
  /* Kept in sessionStorage too (10 min), because connecting a different wallet
     reloads this page's transcript and remounts it — component state alone was
     lost exactly at the moment the wallet connected. */
  const PENDING_EXIT_KEY = "luca:pendingExit";
  const setPendingExit = (text: string | null) => {
    setPendingExitState(text);
    try {
      if (text)
        sessionStorage.setItem(
          PENDING_EXIT_KEY,
          JSON.stringify({ text, at: Date.now() }),
        );
      else sessionStorage.removeItem(PENDING_EXIT_KEY);
    } catch {
      /* private mode: the in-memory copy still works within this mount */
    }
  };
  useEffect(() => {
    try {
      const raw = sessionStorage.getItem(PENDING_EXIT_KEY);
      if (!raw) return;
      const p = JSON.parse(raw) as { text?: string; at?: number };
      if (p.text && p.at && Date.now() - p.at < 10 * 60_000)
        setPendingExitState(p.text);
      else sessionStorage.removeItem(PENDING_EXIT_KEY);
    } catch {
      /* unreadable or blocked storage: nothing to resume */
    }
  }, []);
  const settingsStore = useAgentSettings(address);
  const { settings, update } = settingsStore;
  const { buildPlan } = useLocalPlanner();
  const { showTestnets } = useTestnetMode();
  /* The chip row is derived from this wallet's activity, not a canned testnet
     catalogue. The log is a wallet-bound React store; the pure ranking function
     lives in suggestions.ts so it remains directly testable. */
  const { entries: txEntries } = useTxLog();
  // Open loans, so "repay" resolves on its own when there's only one.
  const { loans } = useBorrowV2();
  // V3 positions, so "collect fees position 42" / "remove position 42" can
  // find the position and its real liquidity value without asking.
  const { positions } = useV3Positions();
  /*
   * Everything the address holds, for "what are my balances".
   *
   * The same hook /portfolio renders, deliberately: the agent quoting a net value
   * that page disagrees with would be worse than not answering. It costs one
   * mirror read and one price read on mount, both shared through react-query with
   * every other surface that wants them, and it is the data this screen is most
   * often asked for.
   */
  const portfolio = usePortfolio();
  const suggestions = useMemo(
    () =>
      computeSuggestions({
        recentEntries: txEntries.slice(0, 6),
        walletSymbols: portfolio.walletHoldings.map(
          (holding) => holding.symbol,
        ),
      }),
    [portfolio.walletHoldings, txEntries],
  );
  const suggestionHeading =
    txEntries.length > 0
      ? "Based on your activity"
      : portfolio.walletHoldings.length > 0
        ? "Based on your balances"
        : "Start with";
  /*
   * The latest portfolio, readable from inside an async turn.
   *
   * `planLocally` closes over the render that created it, and the reads above
   * settle on their own schedule — so a turn that lands mid-fetch would answer
   * "you hold nothing", which is the one wrong answer this read can give. A ref
   * written from an effect rather than during render, so a double render in
   * development cannot make the two disagree.
   */
  const portfolioRef = useRef<Portfolio>(portfolio);
  useEffect(() => {
    portfolioRef.current = portfolio;
  }, [portfolio]);
  /*
   * The transcript, persisted per wallet and capped — see useChatHistory. It
   * lives in a hook rather than here because this route unmounts whenever you
   * step over to /trade/swap, so an in-memory thread was lost on a tab change,
   * not only on a reload.
   */
  const {
    messages,
    setMessages,
    clear: clearThread,
    hydrated,
  } = useChatHistory(address);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [readOnlyMode, setReadOnlyMode] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [panel, setPanel] = useState<Panel>({ kind: "idle" });
  const [dismissedTaskId, setDismissedTaskId] = useState<string | null>(null);
  const { activeTask, resumeTask, cancelTask } = useAgentTasks(
    address,
    activeAccount,
  );
  /** A command awaiting one more slot. Kept so a bare "kld" completes it. */
  const [pending, setPending] = useState<{
    draft: Draft;
    missing: Slot;
    /** What to prepare once this draft's plan lands — the send a funding
        bridge is for. See lib/v2/intents/afterBridge.ts. */
    then?: Command;
  } | null>(null);
  /* The send waiting on the bridge plan currently up for review; replaced by
     every plan built, so an abandoned bridge can't trigger it later. */
  const afterBridgeRef = useRef<Command | null>(null);
  /* The running arrival watch, so Clear or leaving the page stops it. */
  const arrivalWatchRef = useRef<AbortController | null>(null);
  /* Stopped on leaving the page AND on a wallet switch: a send prepared for one
     wallet must never be built for another. The saved record stays, so
     switching back (or reloading) resumes it. */
  useEffect(() => () => arrivalWatchRef.current?.abort(), [address]);
  /*
   * The last command that planned successfully, so later referential messages
   * can continue it. `pending` is the other half of this and they are not the
   * same thing: that one resumes a draft Luca asked about, this one continues a
   * plan the user completed. See parseFollowUp.
   */
  const [lastCommand, setLastCommand] = useState<Command | null>(null);
  /* The token the last token card was about. A card is a display, not a
     command, so without this nothing carried it into the next message: "buy 10
     usdc" had no token and "buy 10 usdc of GLITCH" named a launch symbol the
     registry doesn't carry. Read by cardFollowUp only when a message fails to
     parse on its own; replaced by the next card, dropped on Clear. */
  const [cardToken, setCardToken] = useState<CardTokenContext | null>(null);
  /* Identity read for a contract-address command. Kept for the duration of the
     turn so the local plan can render the same name/source the lookup returned. */
  const tokenIdentityRef = useRef<TokenFacts | null>(null);
  const [lastOutcome, setLastOutcome] = useState<FollowThrough | null>(null);
  const localIntentModelRef = useRef<ReturnType<
    typeof createBrowserLocalIntentModel
  > | null>(null);
  const localIntentDisabledRef = useRef(false);
  const [localModelStatus, setLocalModelStatus] = useState<
    "checking" | "idle" | "loading" | "ready" | "failed" | "unavailable"
  >("checking");
  useEffect(() => {
    if (!canUseBrowserLocalModel() || typeof window === "undefined") {
      setLocalModelStatus("unavailable");
      return;
    }
    setLocalModelStatus("idle");
    const warm = () => {
      if (localIntentDisabledRef.current) return;
      const model =
        localIntentModelRef.current ??
        (localIntentModelRef.current = createBrowserLocalIntentModel());
      if (!model?.warmup) {
        setLocalModelStatus("failed");
        localIntentDisabledRef.current = true;
        return;
      }
      setLocalModelStatus("loading");
      void model.warmup().then(
        () => setLocalModelStatus("ready"),
        () => {
          localIntentDisabledRef.current = true;
          setLocalModelStatus("failed");
        },
      );
    };
    const requestIdle = (
      window as unknown as {
        requestIdleCallback?: (
          callback: () => void,
          options?: { timeout: number },
        ) => number;
      }
    ).requestIdleCallback;
    const idle = requestIdle
      ? requestIdle(warm, { timeout: 12_000 })
      : window.setTimeout(warm, 12_000);
    return () => {
      const cancelIdle = (
        window as unknown as {
          cancelIdleCallback?: (id: number) => void;
        }
      ).cancelIdleCallback;
      if (requestIdle && cancelIdle) cancelIdle(idle);
      else window.clearTimeout(idle);
    };
  }, []);
  const [contextHydrated, setContextHydrated] = useState(false);
  const contextKeyRef = useRef<string | null>(null);
  /* The transcript hook persists the visible conversation. This companion
     snapshot persists the structured command Luca needs for references such as
     "double it" after a route change or reload. It is session-scoped and wallet
     scoped, matching the transcript's privacy boundary. */
  useEffect(() => {
    const key = `kaleido.v2.agentContext.${address ?? "anon"}`;
    setContextHydrated(false);
    let restored: Command | null = null;
    let restoredOutcome: FollowThrough | null = null;
    try {
      const raw = sessionStorage.getItem(key);
      const parsed = raw ? (JSON.parse(raw) as Partial<Command>) : null;
      if (
        parsed &&
        typeof parsed === "object" &&
        typeof parsed.kind === "string"
      ) {
        restored = parsed as Command;
      }
      const outcomeRaw = sessionStorage.getItem(`${key}.outcome`);
      restoredOutcome = outcomeRaw
        ? reviveFollowThrough(JSON.parse(outcomeRaw))
        : null;
    } catch {
      restored = null;
      restoredOutcome = null;
    }
    contextKeyRef.current = key;
    setLastCommand(restored);
    setLastOutcome(restoredOutcome);
    setContextHydrated(true);
  }, [address]);
  useEffect(() => {
    const key = `kaleido.v2.agentContext.${address ?? "anon"}`;
    if (!contextHydrated || contextKeyRef.current !== key) return;
    try {
      if (lastCommand) sessionStorage.setItem(key, JSON.stringify(lastCommand));
      else sessionStorage.removeItem(key);
    } catch {
      /* unavailable storage leaves the context in memory */
    }
  }, [lastCommand, address, contextHydrated]);
  useEffect(() => {
    const key = `kaleido.v2.agentContext.${address ?? "anon"}`;
    if (!contextHydrated || contextKeyRef.current !== key) return;
    try {
      if (lastOutcome)
        sessionStorage.setItem(`${key}.outcome`, JSON.stringify(lastOutcome));
      else sessionStorage.removeItem(`${key}.outcome`);
    } catch {
      /* unavailable storage leaves the outcome in memory */
    }
  }, [lastOutcome, address, contextHydrated]);
  /** Remaining model requests today. Null until known, or when unmetered. */
  const [credits, setCredits] = useState<{
    remaining: number;
    quota: number;
  } | null>(null);

  /*
   * Expanded mode.
   *
   * The card is 520px wide because it was designed to stand beside the chart and
   * to read like one column of a trading screen. That is the right default and
   * the wrong ceiling: a plan with four steps, a route with two legs and a
   * paragraph of reasoning is a document, and reading it 520px at a time is the
   * complaint. This widens the same card in place rather than opening a second
   * surface — same transcript, same composer, same scroll position — so the
   * toggle is a view of the conversation and never a different one.
   *
   * Starts compact and is corrected in an effect rather than read during render:
   * localStorage does not exist on the server, so seeding state from it directly
   * makes the first client render disagree with the markup Next sent.
   */
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    try {
      setExpanded(localStorage.getItem(WIDE_KEY) === "1");
    } catch {
      /* storage unavailable — compact is the safe default, and it fits */
    }
  }, []);
  const toggleWide = () => {
    const next = !expanded;
    setExpanded(next);
    try {
      localStorage.setItem(WIDE_KEY, next ? "1" : "0");
    } catch {
      /* the preference just doesn't outlive the tab */
    }
  };

  /** The connected wallet as of this render, readable from a stale closure. */
  const addrRef = useRef(address);
  addrRef.current = address;

  /*
   * Tokens the wallet holds that the registry doesn't list (an Argus launch
   * bought last week), so "sell 100% of GLITCH" names the GLITCH in this
   * wallet instead of "I don't know a token called GLITCH". Read once per
   * wallet and chain from thirdweb Insight in the browser; see heldTokens.ts.
   */
  const [heldTokens, setHeldTokens] = useState<IToken[]>([]);
  useEffect(() => {
    setHeldTokens([]);
    if (!address || !chainId) return;
    let live = true;
    void fetchHeldTokens(address, chainId, envVars.thirdwebClientId).then(
      (t) => {
        if (live) setHeldTokens(t);
      },
    );
    return () => {
      live = false;
    };
  }, [address, chainId]);

  /**
   * Reads the balance without spending one, so the count is visible before the
   * user finds out the hard way.
   *
   * Called on connect and again after a stopped request — an aborted turn never
   * receives the reply that carries the new count, but the credit is gone all
   * the same, so the number on screen would otherwise be a lie until reload.
   */
  const refreshCredits = useCallback((addr?: string) => {
    if (!addr) return;
    fetch(`/api/chat?address=${addr}`)
      .then((r) => r.json())
      .then((d) => {
        // Only apply if this is still the connected wallet. A slow reply for an
        // account you have since switched away from must not overwrite the
        // count being shown for the current one.
        if (typeof d?.remaining === "number" && addrRef.current === addr) {
          setCredits({ remaining: d.remaining, quota: d.quota });
        }
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    refreshCredits(address);
  }, [address, refreshCredits]);

  /*
   * What this turn is doing, as it does it.
   *
   * "Thinking…" was one static word for a wait that can be a parse, a chain read,
   * a quote, or a model round-trip that reads your portfolio and then prices
   * something — four very different waits reported identically, so the only
   * information in it was "still busy".
   *
   * Two layers, and both are things this page can actually witness. Live: the
   * stages below, recorded as they happen and rendered in the turn that is
   * coming — for a model turn that includes each read tool the moment the server
   * says it ran, and the preamble the model wrote before calling it. Afterwards:
   * how the turn ended, appended from the reply (see traceFromChat). What is
   * deliberately NOT here is invented reasoning — no provider thinking is
   * requested, so there are no reasoning tokens to show, and paraphrasing the
   * model's job into "considering your options…" would be a caption written by
   * the UI and read as a quote from the agent.
   *
   * A ref alongside the state because `say` needs to read the turn's record at
   * the moment it appends the message, and every entry is a fresh array so the
   * snapshot a message keeps can't be mutated by a later stage.
   */
  const [thinking, setThinking] = useState<string[]>([]);
  const traceRef = useRef<string[]>([]);
  const note = useCallback((line: string) => {
    traceRef.current = [...traceRef.current, line];
    setThinking(traceRef.current);
  }, []);

  const say = (text: string, extra?: Partial<Msg>) =>
    setMessages((m) => [
      ...m,
      {
        role: "assistant",
        text,
        /* When this answer was produced, so a plan hanging off it knows how old
           its quotes are. Harmless on a reply with no plan. */
        ts: Date.now(),
        /* Attached here rather than at each call site: every answer is the end of
           some sequence of steps, and there is no reply this page can produce
           that shouldn't be able to say how it got there. Spread first, so a
           caller can still override or drop it. */
        ...(traceRef.current.length ? { thinking: traceRef.current } : {}),
        ...extra,
      },
    ]);

  /**
   * Waits for the portfolio reads to settle, then hands back whatever they hold.
   *
   * Bounded, because `isLoading` staying true is a real outcome — a throttled RPC,
   * a chain with no deployment — and a turn that never answers is worse than one
   * that answers from what arrived. The caller says which of the two happened.
   */
  const readPortfolio = async (signal: AbortSignal): Promise<Portfolio> => {
    const deadline = Date.now() + 8_000;
    while (
      portfolioRef.current.isLoading &&
      !signal.aborted &&
      Date.now() < deadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 120));
    }
    return portfolioRef.current;
  };

  /**
   * Turns a successful parse into a rendered plan. Returns false when the
   * command can't be planned locally, so the caller can fall through.
   *
   * Takes the turn's abort signal so a plan built against chain reads can be
   * thrown away if the user stopped while it was being assembled.
   */
  const planLocally = async (
    result: ParseResult,
    signal: AbortSignal,
    then?: Command,
  ): Promise<boolean> => {
    if (result.status === "incomplete") {
      setPending({ draft: result.draft, missing: result.missing });
      note("Needs one more detail before it can be built");
      say(result.prompt, { via: "local" });
      return true;
    }
    if (result.status === "refused") {
      setPending(null);
      note("Declined a conditional order it can't place from a sentence");
      say(result.message, { via: "local" });
      return true;
    }
    if (result.status !== "ok") return false;

    setPending(null);
    /* Recorded only on the path that actually produced a plan, so a refused or
       half-read sentence never becomes the thing a follow-up continues. */
    setLastCommand(result.command);

    if (result.command.kind === "help") {
      note("Answered from the command reference");
      say(
        "Tell me what you want in plain language and I'll build the transaction " +
          "for you to review and sign — nothing goes on-chain without your " +
          "signature. Here's the range:\n\n" +
          `${capabilityHelp({ showTestnets, arcLending: ARC_LENDING })}\n\n` +
          "You can also just ask — I answer " +
          (showTestnets
            ? "health factor, kfUSD, staking, slippage, agent permissions, "
            : "swaps, bridging, slippage, agent permissions, ") +
          "and which chains are live directly.",
        {
          via: "local",
          /* A few of the list above as chips — the list is reference you read to
             find out what exists, and these are a way in, which a line of text
             cannot be. Drawn from computeSuggestions so the help card and empty
             card both reflect this wallet's live balances and activity. Clicking
             fills the box; nothing sends. */
          cards: localCards([
            {
              kind: "actions",
              title: suggestionHeading,
              /* The same wallet-derived chips the empty card shows. No faucet,
                 stake, mint, lending, or arbitrary swap is suggested unless the
                 wallet has a real signal for it. Label is the request itself —
                 clicking fills the box with exactly it. */
              actions: suggestions.map((p) => ({ label: p, prompt: p })),
            },
          ]),
        },
      );
      return true;
    }

    /*
     * Receive resolves to a panel, not a plan. It is the only command here that
     * builds no intents and needs no contract — an address and a QR are true on
     * every chain today — so it short-circuits ahead of the planner rather than
     * asking it for a transaction that does not exist.
     */
    if (result.command.kind === "receive") {
      note("Opened your receive panel");
      setPanel({ kind: "receive" });
      return true;
    }

    /*
     * The portfolio, same shape: an answer, not a plan. It short-circuits here
     * for the same reason receive does — there is no transaction that is a
     * balance sheet — and it waits for the hooks rather than reporting whatever
     * they happened to hold when the turn started.
     */
    if (result.command.kind === "portfolio") {
      note("Reading your balances and positions");
      const held = await readPortfolio(signal);
      if (signal.aborted) return true;
      if (held.isLoading) {
        note("Some reads didn't come back — answering from the rest");
      }
      const scopedChainId =
        "chainId" in result.command ? result.command.chainId : undefined;
      const scopedChainName =
        "chainName" in result.command ? result.command.chainName : undefined;
      if (scopedChainId !== undefined) {
        const meta = getChainMeta(scopedChainId);
        const chainName = scopedChainName ?? meta?.shortName ?? "that chain";
        if (meta?.network === "testnet" && !showTestnets) {
          say(
            `Turn on testnet networks to check wallet balances on ${chainName}.`,
            { via: "local" },
          );
          return true;
        }
        const rows = held.walletHoldings
          .filter((holding) => holding.chainId === scopedChainId)
          .map((holding) => ({
            symbol: holding.symbol,
            amount: holding.amount,
            note: chainName,
          }));
        const unread = (held.walletUnread ?? []).filter((item) =>
          item.toLowerCase().endsWith(` on ${chainName.toLowerCase()}`),
        );
        const cards = rows.length
          ? localCards([
              {
                kind: "balance",
                title: `Wallet balances · ${chainName}`,
                rows,
              },
            ])
          : [];
        const walletLoading = held.walletLoading ?? held.isLoading;
        const answer = rows.length
          ? `Your registered wallet balances on ${chainName}:${unread.length || walletLoading ? " Some registered assets could not be checked, so this may be incomplete." : ""}`
          : unread.length || walletLoading
            ? `I couldn't confirm all registered wallet balances on ${chainName}. Some reads did not finish, so I won't report an empty balance.`
            : `I found no nonzero balances for registered tokens in your wallet on ${chainName}. Tokens outside Kaleido's registry may not appear.`;
        say(answer, { via: "local", ...(cards.length ? { cards } : {}) });
        return true;
      }
      const answer = portfolioAnswer(held, { connected: Boolean(address) });
      const cards = localCards(answer.cards);
      say(answer.text, { via: "local", ...(cards.length ? { cards } : {}) });
      return true;
    }

    /*
     * Someone else's balances — "check the balance of 0x…". Read on the server
     * with the same getBalances the model's tool runs, shown as a balance card.
     * No model involved, so it answers even when the model is down.
     */
    /* "Move everything off Abstract": the bridges are signed from Abstract, so
       a wallet that isn't there gets a card that opens the Abstract Global
       Wallet connector instead of a dead-end refusal. */
    if (
      result.command.kind === "exitChain" &&
      /^abs/i.test(result.command.fromChain) &&
      chainId !== 2741
    ) {
      note("Needs the Abstract wallet connected first");
      const c = result.command;
      setPendingExit(
        `move everything off ${c.fromChain} to ${c.toChain} as ${c.toAsset.toLowerCase()}`,
      );
      say(
        "Those funds are on Abstract, so the bridges have to be signed from your Abstract wallet. Connect it and I'll carry on and build the plan to move everything out.",
        {
          via: "local",
          cards: [
            {
              kind: "connect",
              wallet: "agw",
              title: "Connect your source wallet",
              body: "Connect a supported wallet holding these assets, then switch to Abstract. You'll review every bridge before it's sent.",
              label: "Connect wallet",
            },
          ],
        },
      );
      return true;
    }

    if (result.command.kind === "lookup") {
      const who = result.command.address;
      const short = `${who.slice(0, 6)}…${who.slice(-4)}`;
      const onChain = chainId ?? 5042;
      note(`Reading ${short}'s balances on chain`);
      let data: {
        error?: string;
        chain?: string;
        holdings?: { symbol: string; amount: string }[];
        unread?: string[];
      } = {};
      try {
        const r = await fetch(
          `/api/lookup/balances?address=${who}&chainId=${onChain}`,
          { signal },
        );
        data = await r.json();
      } catch {
        data = { error: "The balance read didn't come back." };
      }
      if (signal.aborted) return true;
      if (data.error) {
        say(
          `I couldn't read ${short}'s balances right now — ${data.error.split(" - ")[0]}. That isn't the same as an empty wallet.`,
          { via: "local" },
        );
        return true;
      }
      const rows = (data.holdings ?? []).map((h) => {
        const n = Number(h.amount);
        return {
          symbol: h.symbol,
          amount: Number.isFinite(n)
            ? n.toLocaleString("en-US", {
                maximumFractionDigits: n >= 1 ? 4 : 8,
              })
            : h.amount,
        };
      });
      const unread = data.unread?.length
        ? ` I couldn't read ${data.unread.join(", ")}, so those may not be zero.`
        : "";
      const text =
        rows.length === 0
          ? `${short} holds none of the tokens I know on ${data.chain ?? "this chain"}.${unread}`
          : `${short} on ${data.chain ?? "this chain"}:${unread}`;
      const cards = rows.length
        ? localCards([
            {
              kind: "balance",
              title: `${short} · ${data.chain ?? ""}`.trim(),
              rows,
            },
          ])
        : [];
      say(text, { via: "local", ...(cards.length ? { cards } : {}) });
      return true;
    }

    /*
     * Adding liquidity resolves to a *screen*, which is the third answer in this
     * grammar that is not a plan — and the only one that leaves the page.
     *
     * /pool/new is a better collector than a conversation for this one request,
     * and that is a claim about the form rather than about the parser. Four values
     * decide a position — the pair, the tier, the range and two amounts that
     * derive from it — and the form shows all of them at once, with each amount
     * box computing the other from the range's own ratio. A slot loop asks for
     * them one at a time and cannot show a range at all, so the local path would
     * take more turns than the model it was meant to undercut.
     *
     * So the parser's job is only to carry what the sentence already named. The
     * pair comes from the same `chainTokens(chainId)` list the form itself offers,
     * so a token matched here is a token it can select; `chain` is the wallet's,
     * which makes the form's own cross-chain hint stay quiet when they agree, and
     * is omitted when no wallet is connected rather than guessed.
     */
    if (result.command.kind === "openLiquidity") {
      const { token0, token1, fee } = result.command;
      const params = new URLSearchParams();
      if (token0) params.set("token0", token0.address);
      if (token1) params.set("token1", token1.address);
      if (chainId !== undefined) params.set("chain", String(chainId));
      if (fee !== undefined) params.set("fee", String(fee));

      const pair =
        token0 && token1
          ? `${token0.symbol}/${token1.symbol}`
          : (token0 ?? token1)?.symbol;
      const tier = fee !== undefined ? ` at ${fee / 10_000}%` : "";

      note(
        "Read it as a request to open a position — no reasoning request needed",
      );
      say(
        pair
          ? `Opening the add-liquidity form for ${pair}${tier}. Pick a price range there and the two amounts follow from it — type one side and the other fills itself.`
          : "Opening the add-liquidity form. Choose the pair and a fee tier there, then a price range — the two deposit amounts follow from it.",
        {
          via: "local",
          link: {
            href: `/pool/new?${params.toString()}`,
            label: pair ? `Add liquidity to ${pair}` : "Add liquidity",
          },
        },
      );
      return true;
    }

    /*
     * No deployment gate here.
     *
     * This used to refuse to build anything unless `isDeployed(chainId)`, on the
     * reasoning that a plan assembled from the dead pre-rewrite addresses would
     * look signable and fail on submit. That reasoning was right about the risk
     * and wrong about where to put the guard: refusing at *build* time meant the
     * plan well never rendered, so the component this screen exists to design
     * could not be looked at on any chain — and the app is pre-integration, so
     * that is every chain.
     *
     * The signature is the real gate, and it is the user's own. PlanReview
     * already requires a connected wallet and sends each step individually, so
     * an address with no code fails there, loudly, at the one moment the failure
     * is informative. Rendering the steps costs nothing and is the whole point
     * of the screen.
     */
    note("Reading balances and quotes to price the steps");
    const built = await buildPlan(result.command, {
      slippageBps: settings.slippageBps,
      deadlineMin: 20,
      loans,
      positions,
    });

    /*
     * Stopped while the planner was reading chain state.
     *
     * `buildPlan` awaits quotes and balances, so it is cancellable in the only
     * sense that matters here: the result can be discarded. Rendering a plan
     * after the user pressed Stop would put signable steps on screen for a turn
     * they abandoned — the one outcome a stop button must prevent.
     */
    if (signal.aborted) return true;

    if (!built.ok) {
      /* A refusal that proposes another command first — a send the chain can't
         cover, answered with a bridge from wherever the token is held. Held as
         the pending draft, so naming a chain builds that bridge. */
      if (built.next) {
        setPending({
          draft: built.next.draft,
          missing: built.next.missing,
          ...(built.next.then ? { then: built.next.then } : {}),
        });
        note("Can't send it from there — offered a bridge first");
        say(`${built.error}\n\n${built.next.prompt}`, { via: "local" });
        return true;
      }
      /*
       * A refusal that names a fixable value keeps the turn alive.
       *
       * The planner knows things the grammar cannot — which assets this chain's
       * lending market actually accepts, which collateral kfUSD takes — so a
       * sentence that parsed cleanly can still be refused here. Before this, that
       * refusal ended the local turn: `pending` was only ever set for a parse
       * that came back "incomplete", so "use USDC" arrived at the next turn as a
       * bare fragment, fell through the grammar as unknown, and spent a reasoning
       * request answering the question the planner had just asked.
       *
       * `retry` carries the slot to re-ask, so the draft is rebuilt from the
       * command with that one value cleared and everything else — the amount, the
       * rate, the term — kept. Refusals with no `retry` are terminal and still
       * end the turn: "staking isn't available on this chain" has no slot whose
       * answer would change it.
       */
      if (built.retry) {
        const draft = draftFromCommand(result.command);
        if (draft) {
          setPending({
            draft: clearSlot(draft, built.retry.slot),
            missing: built.retry.slot,
          });
          note("Refused, but one answer away — asked for it");
          say(`${built.error}\n\n${built.retry.prompt}`, { via: "local" });
          return true;
        }
      }
      note("Couldn't build it — the reply says why");
      say(built.error, { via: "local" });
      return true;
    }

    /*
     * The auditor, before the plan is shown to sign — the gate a direct command
     * used to miss.
     *
     * buildPlan produces the same intents the model path produces, but only the
     * model path was ever audited: the per-action USD ceiling from Agent Settings
     * was checked on a reasoned plan and silently skipped on a typed one, so a
     * $1,000 cap did not stop a "swap 1500 USDC to KLD". /api/audit runs the same
     * auditPlan server-side, where the cap is not the client's to edit, and a
     * blocked plan is never rendered.
     *
     * Fails CLOSED. A ceiling that quietly stops being checked is the exact bug
     * this closes, so if the audit cannot be reached the plan is not presented —
     * the turn asks for a retry rather than putting up an unaudited plan.
     */
    let verdict: { ok: boolean; refusal: string | null };
    /* Audit against the chain the plan is FOR, not the wallet's current one. The
       auditor checks every intent against one chainId, and a "from X" bridge (or
       a CCTP mint) carries its own chain — so the connected chain would fail
       every per-chain check for a cross-chain plan. Same derivation the sign flow
       pins to; falls back to the connected chain for an ordinary plan. */
    const auditChainId = planChainOf(built.build.intents) ?? chainId;
    try {
      const res = await fetch("/api/audit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal,
        body: JSON.stringify({
          plan: built.build.intents,
          chainId: auditChainId,
          limits: {
            maxPerAction: settings.maxPerAction,
            maxPerDay: settings.maxPerDay,
            minHealthFactor: settings.minHealthFactor,
            slippageBps: settings.slippageBps,
            allowedActions: settings.allowedActions,
          },
        }),
      });
      if (!res.ok) throw new Error(`audit ${res.status}`);
      verdict = (await res.json()) as { ok: boolean; refusal: string | null };
    } catch {
      if (signal.aborted) return true;
      note("Couldn't check it against your Agent Settings limits");
      say(
        "I built those steps, but couldn't check them against the limits in your Agent Settings just now — so I won't put them up to sign yet. Try again in a moment.",
        { via: "local" },
      );
      return true;
    }

    if (signal.aborted) return true;

    if (!verdict.ok) {
      note("A limit in your Agent Settings stops this one");
      say(
        verdict.refusal ??
          "That would cross a limit you set in Agent Settings.",
        { via: "local" },
      );
      return true;
    }

    const n = built.build.intents.length;
    note(`Built ${n} step${n === 1 ? "" : "s"} to sign`);
    afterBridgeRef.current =
      then && built.build.intents.some((it) => it.kind === "bridge")
        ? then
        : null;
    const identityFacts = tokenIdentityRef.current;
    const identityCard =
      identityFacts?.ok &&
      !identityFacts.isQuote &&
      identityFacts.source !== "unknown"
        ? tokenCardFrom(identityFacts)
        : null;
    say(built.build.summary, {
      via: "local",
      plan: built.build.intents,
      ...(identityCard ? { cards: localCards([identityCard]) } : {}),
    });
    return true;
  };

  /* Where the watch is kept across reloads — this browser, per wallet. */
  const watchStore = (): KeyValueStore | null => {
    try {
      return typeof window !== "undefined" ? window.localStorage : null;
    } catch {
      return null;
    }
  };

  /*
   * Watch the destination balance until it covers the send, then build that send
   * and put it up for review. Never signs it. Ends at the deadline; an abort
   * (Clear, leaving the page, switching wallet) stops it, and only Clear also
   * forgets it — otherwise a reload picks it up again (the effect below).
   */
  const watchArrival = async (then: Command, deadline: number) => {
    const target = arrivalTarget(then);
    const owner = address;
    if (!target || !owner) return;
    arrivalWatchRef.current?.abort();
    const watch = new AbortController();
    arrivalWatchRef.current = watch;
    const outcome = await waitForArrival({
      read: () =>
        readBalanceOn(target.chainId, owner, target.token, target.isNative),
      need: target.units,
      intervalMs: 8_000,
      timeoutMs: Math.max(0, deadline - Date.now()),
      signal: watch.signal,
    });
    if (arrivalWatchRef.current === watch) arrivalWatchRef.current = null;
    if (outcome === "aborted") return;
    clearWatch(watchStore(), owner);
    if (outcome === "timeout") {
      say(
        `Your ${target.symbol} hasn't reached ${target.chainName} yet, so I've stopped watching. Ask me about your bridge status, or ask me to send it again once it lands.`,
        { via: "local" },
      );
      return;
    }
    say(
      `Your ${target.symbol} arrived on ${target.chainName}. Here's the send — check the address, then sign.`,
      { via: "local" },
    );
    await planLocally({ status: "ok", command: then }, watch.signal);
  };

  /* After a funding bridge is signed: announce the watch, save it, start it. */
  const prepareAfterBridge = async (then: Command) => {
    const target = arrivalTarget(then);
    if (!target || !address) {
      say(
        "Bridge sent. When it lands, ask me to send it again and I'll build the send.",
        { via: "local" },
      );
      return;
    }
    const to = then.kind === "send" ? then.to : "";
    say(
      `Bridge sent. I'll have your send of ${then.kind === "send" ? then.amount : ""} ${target.symbol} to ${to} ready to review as soon as it lands on ${target.chainName}. If you leave, come back to this page and I'll pick it up.`,
      { via: "local" },
    );
    const deadline = Date.now() + ARRIVAL_WINDOW_MS;
    saveWatch(watchStore(), address, { then, deadline });
    await watchArrival(then, deadline);
  };

  /*
   * Resume a watch saved before a reload (or a wallet switch back). Past its
   * deadline it still reads the balance ONCE — the bridge may well have landed
   * while the page was closed — unless it's over a day old, which is forgotten
   * quietly rather than surfacing a stale send.
   */
  const resumedForRef = useRef<string | null>(null);
  useEffect(() => {
    if (!address || resumedForRef.current === address) return;
    resumedForRef.current = address;
    const saved = loadWatch(watchStore(), address);
    if (!saved) return;
    const target = arrivalTarget(saved.then);
    if (!target || Date.now() - saved.deadline > 24 * 60 * 60_000) {
      clearWatch(watchStore(), address);
      return;
    }
    if (saved.deadline > Date.now()) {
      say(
        `Still watching for your ${target.symbol} to land on ${target.chainName} — your send to ${saved.then.kind === "send" ? saved.then.to : ""} will be ready to review when it does.`,
        { via: "local" },
      );
    }
    void watchArrival(saved.then, saved.deadline);
    return () => {
      arrivalWatchRef.current?.abort();
      resumedForRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [address]);

  /**
   * Cancels the in-flight model request (if any) and resets the busy state.
   *
   * The credit is spent the moment the server receives the POST — before
   * `runAgent` runs — so stopping doesn't refund it. The count is refreshed
   * explicitly rather than waiting for the next turn, since the aborted request
   * never returns its updated balance.
   */
  const abortRef = useRef<AbortController | null>(null);
  const stop = () => {
    if (abortRef.current) abortRef.current.abort();
    abortRef.current = null;
    setBusy(false);
    refreshCredits(address);
  };

  /* Picks the exit back up the moment the Abstract wallet is connected, so the
     connect card leads somewhere instead of asking the user to repeat
     themselves. Fires once: the pending request is cleared before it runs. */
  useEffect(() => {
    if (!pendingExit || chainId !== 2741 || !address) return;
    const text = pendingExit;
    setPendingExit(null);
    void send(text);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingExit, chainId, address]);

  const send = async (text: string) => {
    const content = text.trim();
    if (!content || busy) return;
    tokenIdentityRef.current = null;

    /* A halted plan already carries its safe resume index. Reopen that review
       locally instead of sending "continue" to the model, which could invent a
       fresh plan and re-sign a step that already landed. */
    if (
      /\b(resume|continue|retry(?: the)? failed step|try again)\b/i.test(
        content,
      ) &&
      latest &&
      typeof latest.planFrom === "number" &&
      latest.planFrom > 0
    ) {
      // Capture the narrowed number in a const: TS drops control-flow narrowing of
      // a property access (latest.planFrom) inside the setMessages closure below,
      // which is the "possibly undefined" build error. A const local keeps `number`.
      const resumeFrom = latest.planFrom;
      if (!latest.plan) {
        setMessages((m) => [
          ...m,
          { role: "user", text: content },
          {
            role: "assistant",
            text: `That plan was paused before step ${resumeFrom + 1}. I kept the safe checkpoint, but the old transaction data expired after reload. Ask me to build the action again for a fresh review.`,
            via: "local",
          },
        ]);
        setInput("");
        return;
      }
      setMessages((m) => [
        ...m,
        { role: "user", text: content },
        {
          role: "assistant",
          text: `I kept the completed steps. Reopen the review to resume from step ${resumeFrom + 1}.`,
          via: "local",
        },
      ]);
      setPanel({ kind: "plan" });
      setInput("");
      return;
    }

    /* Bridge status is a live route question, not a generic model prompt.
       Read the persisted LI.FI route and ask the status proxy so Luca never
       calls a source-chain confirmation the same thing as destination arrival. */
    if (
      /\b(bridge|route|transfer)\b/i.test(content) &&
      /\b(status|complete|completed|arrived|landed|finish|finished|where)\b/i.test(
        content,
      ) &&
      address
    ) {
      const routes = readLifiPending(address);
      const cctpRoutes = readCctpPending(address);
      const synthraRoutes = readSynthraPending(address);
      setMessages((m) => [...m, { role: "user", text: content }]);
      setInput("");
      if (synthraRoutes.length > 0) {
        const route = synthraRoutes[0];
        try {
          const response = await fetch(
            `/api/bridge/status?provider=synthra&requestId=${encodeURIComponent(route.requestId)}&tx=${route.txHash}&from=${route.sourceChainId}&to=${route.destinationChainId}`,
            { cache: "no-store" },
          );
          const data = (await response.json()) as {
            status?: string;
            destinationTxHash?: string | null;
          };
          if (data.status === "DONE") {
            removeSynthraPending(address, route.requestId);
          }
          const status =
            data.status === "DONE"
              ? `completed — your ${route.amount} ${route.symbol} arrived on ${route.destinationChainName}`
              : data.status === "FAILED"
                ? `failed or was refunded on the route to ${route.destinationChainName}; check the provider result before retrying`
                : `source-confirmed and still settling on ${route.destinationChainName}`;
          setMessages((m) => [
            ...m,
            {
              role: "assistant",
              text: `Your Synthra bridge is ${status}.`,
              via: "local",
            },
          ]);
        } catch {
          setMessages((m) => [
            ...m,
            {
              role: "assistant",
              text: `The source transaction is recorded, but I couldn't read Synthra's destination status right now. The route to ${route.destinationChainName} remains pending; try again shortly.`,
              via: "local",
            },
          ]);
        }
        return;
      }
      if (routes.length === 0 && cctpRoutes.length > 0) {
        const route = cctpRoutes[0];
        try {
          const minted = await isCctpMinted({
            sourceChainId: route.sourceChainId,
            destChainId: route.destChainId,
            txHash: route.txHash,
          });
          const status = minted
            ? `completed — your ${route.amount} ${route.symbol} has been minted on ${route.destChainName}`
            : `source-confirmed and waiting for Circle attestation or destination minting on ${route.destChainName}`;
          setMessages((m) => [
            ...m,
            {
              role: "assistant",
              text: `Your CCTP bridge is ${status}.`,
              via: "local",
            },
          ]);
        } catch {
          setMessages((m) => [
            ...m,
            {
              role: "assistant",
              text: `Your CCTP burn is source-confirmed, but I couldn't read the destination mint status right now. It remains pending for ${route.destChainName}.`,
              via: "local",
            },
          ]);
        }
        return;
      }
      if (routes.length === 0) {
        setMessages((m) => [
          ...m,
          {
            role: "assistant",
            text: "I don't have an active LI.FI route saved for this wallet. If you bridged elsewhere, share the source transaction hash and I can check it.",
            via: "local",
          },
        ]);
        return;
      }
      const route = routes[0];
      try {
        const response = await fetch(
          `/api/bridge/status?tx=${route.txHash}&from=${route.sourceChainId}&to=${route.destinationChainId}`,
          { cache: "no-store" },
        );
        const data = (await response.json()) as {
          status?: string;
          destinationTxHash?: string | null;
        };
        const status =
          data.status === "DONE"
            ? `completed — your ${route.amount} ${route.symbol} arrived on ${route.destinationChainName}`
            : data.status === "FAILED"
              ? `failed on the route to ${route.destinationChainName}; the source transaction was confirmed, but the destination leg needs attention`
              : `still processing after the source transaction; it has not yet arrived on ${route.destinationChainName}`;
        setMessages((m) => [
          ...m,
          {
            role: "assistant",
            text: `Your LI.FI bridge is ${status}.`,
            via: "local",
          },
        ]);
      } catch {
        setMessages((m) => [
          ...m,
          {
            role: "assistant",
            text: `The source transaction is recorded, but I couldn't read LI.FI's destination status right now. The route to ${route.destinationChainName} remains pending; try again shortly.`,
            via: "local",
          },
        ]);
      }
      return;
    }

    /* A receipt is structured context, not a model question. Keep result
       follow-through local so Luca reports the actual hash it observed rather
       than guessing from the previous prose. */
    if (lastOutcome && asksAboutLastResult(content)) {
      /* Load the RPC adapter only for an explicit status check. Keeping this
         browser-only path lazy avoids constructing the read provider while the
         agent page is being prerendered. */
      const { providerForChain } = await import("@/config/provider");
      const provider = providerForChain(chainId);
      const currentOutcome = provider
        ? await reconcileFollowThrough(lastOutcome, async (hash) =>
            provider.getTransactionReceipt(hash),
          )
        : lastOutcome;
      setLastOutcome(currentOutcome);
      setMessages((m) => [
        ...m,
        { role: "user", text: content },
        {
          role: "assistant",
          text: followThroughReply(currentOutcome),
          via: "local",
        },
      ]);
      setInput("");
      return;
    }

    // The vocabulary the parser resolves symbols against, scoped to the chain
    // the user is on. "swap 500 usdc" names a different contract on each chain,
    // so there is no chain-free answer to what "usdc" means.
    const registryTokens = chainTokens(chainId);
    const vocabulary = [
      ...registryTokens,
      ...heldVocabulary(registryTokens, heldTokens),
    ];
    /* A command can name a token by contract address on any supported EVM
       chain. The server identity read below fills this closure before parsing;
       Arc/Elysium keep their existing provisional fallback if the read is
       unavailable, so a transient metadata RPC failure never changes routing. */
    let resolvedTokenFacts: TokenFacts | null = null;
    let resolvedAddress: string | null = null;
    const fallbackAddressToken =
      chainId === ARGUS_CHAIN_ID
        ? argusAddressToken
        : chainId === ELYSIUM_CHAIN_ID
          ? elysiumAddressToken
          : undefined;
    const addressToken = (word: string): IToken | null => {
      if (
        resolvedTokenFacts &&
        resolvedAddress &&
        word.toLowerCase() === resolvedAddress.toLowerCase()
      ) {
        return tokenFactsToAddressToken(resolvedTokenFacts, chainId ?? 0);
      }
      return fallbackAddressToken?.(word) ?? null;
    };
    /* What the grammar needs to explain a miss rather than ask again: this
       chain's name, which other chains carry a symbol it doesn't (kept to the
       viewer's network), and whether a phrase names a chain — so "swap 50
       USDC to Sepolia" is read as the bridge it is. */
    const parseCtx: ParseContext = {
      chainName: getChainMeta(chainId)?.shortName,
      elsewhere: (symbol) =>
        chainsOffering(symbol, showTestnets ? "testnet" : "mainnet"),
      /* The chains a bridge source could be on, for a token the connected chain
         lacks (BNB → BSC). Narrowed to chains the wallet actually HOLDS it on
         when the balances are loaded, so one holding is inferred and several are
         asked about — never the first chain in the list. With no known holding
         every chain that has the token is offered. */
      sourceTokens: (symbol) => {
        const mode = showTestnets ? "testnet" : "mainnet";
        const all = bridgeSourceCandidates(symbol, mode).filter(
          (candidate) => getChainMeta(candidate.chainId)?.network === mode,
        );
        const s = symbol.toLowerCase();
        const heldOn = new Set(
          portfolio.walletHoldings
            .filter((h) => h.symbol.toLowerCase() === s)
            .map((h) => h.chainId),
        );
        const held = all.filter((c) => heldOn.has(c.chainId));
        return held.length > 0 ? held : all;
      },
      isChain: (phrase) => resolveChain(phrase) !== undefined,
      balanceChain: (text) => {
        if (!/\bbalances?\b/i.test(text)) return undefined;
        const words = text.toLowerCase().match(/[a-z0-9-]+/g) ?? [];
        let match:
          | { chainId: number; chainName: string; length: number }
          | undefined;
        for (let i = 0; i < words.length; i++) {
          if (!["on", "in", "across"].includes(words[i])) continue;
          const start = words[i + 1] === "the" ? i + 2 : i + 1;
          for (
            let length = 1;
            length <= 4 && start + length <= words.length;
            length++
          ) {
            const meta = resolveChain(
              words.slice(start, start + length).join(" "),
            );
            if (meta && (!match || length > match.length)) {
              match = { chainId: meta.id, chainName: meta.shortName, length };
            }
          }
        }
        return match
          ? { chainId: match.chainId, chainName: match.chainName }
          : undefined;
      },
      /* On Arc, let a bare token address be a swap side so an Argus launch named
         by address reaches the build branch. Chain-gated here; the real arming
         switch is the SERVER's ARGUS_ENABLED (the plan route refuses when off),
         so this is inert until the pilot is turned on. */
      addressToken,
    };

    /* Structured agent context survives turns and reloads. parseFollowUp requires
       an explicit reference before applying an old amount, so a lone "50" cannot
       silently re-price a stale swap. A complete fresh command still wins and
       replaces this context. */
    const carriedCommand = lastCommand;

    setMessages((m) => [...m, { role: "user", text: content }]);
    setInput("");
    setBusy(true);
    /* A turn's record starts empty. Cleared here and not when the turn ends, so
       the lines stay readable in the busy row until its answer replaces them. */
    traceRef.current = [];
    setThinking([]);
    // A new question invalidates whatever panel is open, so drop back to the
    // steps view rather than leaving a stale signing flow open over it. Any
    // panel the turn goes on to open (receive, below) is set after this and
    // therefore wins.
    setPanel({ kind: "idle" });

    // A fresh controller per request. The old one (if any) is already spent.
    const abort = new AbortController();
    abortRef.current = abort;

    /* After reload, the old signable plan is intentionally gone, but the
       persisted command remains safe to rebuild. Re-run the local planner so
       balances, quotes, allowances, and bridge routes are read fresh before a
       new review appears. */
    if (
      /\b(resume|continue|retry(?: the)? failed step|try again)\b/i.test(
        content,
      ) &&
      latest &&
      typeof latest.planFrom === "number" &&
      latest.planFrom > 0 &&
      !latest.plan &&
      lastCommand
    ) {
      note("Rebuilding the expired plan from your original command");
      await planLocally({ status: "ok", command: lastCommand }, abort.signal);
      return;
    }

    /*
     * The bubble a streamed answer is being written into, when there is one.
     *
     * Declared out here so the catch below can tell a stop that interrupted an
     * answer already on screen from a stop that interrupted the wait for one —
     * two different things to leave behind, and only the second one deserves a
     * turn of its own that says "Stopped."
     */
    let live: { text: string; open: boolean } | null = null;

    try {
      /* Which net answered, recorded after the fact and never awaited. The
         local nets were all written from a corpus we imagined; this is how the
         next topic gets chosen from what people actually typed. keepalive so a
         navigation does not cancel it; the catch so a logging failure cannot
         become a visible one. See supabase/migrations/20260910000000. */
      const log = (route: string) => {
        void fetch("/api/agent/log", {
          method: "POST",
          keepalive: true,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ question: content, route, chainId, address }),
        }).catch(() => {});
      };

      /* Perps, for wallets that have them. A complete command is checked right here;
         anything else about perps goes to the model, past the answers written for
         swaps and loans. A bare "20 usdt" or "make it 5x" belongs to the trade
         being discussed. */
      const perp = perpsAllowed && !readOnlyMode ? parsePerp(content) : null;
      if (perp) {
        setPending(null);
        note("Checked it against your ATLAS account and live prices");
        log(`command:perp:${perp.action}`);
        const answer = await proposePerp(perp, address, settings);
        if (abort.signal.aborted) return;
        say(answer.text, { via: "local", ...perpExtras(answer) });
        return;
      }
      const perpTalk =
        perpsAllowed &&
        (isPerpTalk(content) ||
          (!isQuestionShaped(content) &&
            messages
              .filter((m) => m.role === "user")
              .slice(-3)
              .some((m) => isPerpTalk(m.text)) &&
            parseCommand(content, vocabulary, parseCtx).status !== "ok"));

      const direct = isDirectInstruction(content) && !perpTalk;
      const slotReply = isSlotReply(
        content,
        (value) =>
          vocabulary.some(
            (t) => t.symbol.toLowerCase() === value.toLowerCase(),
          ) || Boolean(parseCtx.isChain?.(value)),
      );

      // Local-first. A stated command is not a reasoning problem, and routing it
      // through a provider costs a credit, adds latency, and introduces the one
      // failure mode a grammar can't have: a confidently wrong number.
      /* A message that is a whole command on its own is a NEW request, not the
         answer to the question still pending: "move everything off Abstract to
         Arc" typed after an unanswered "Which token?" was being read as the
         token and looped. Only a fragment ("USDC", "50") fills the slot. */
      if (
        pending &&
        direct &&
        parseCommand(content, vocabulary, parseCtx).status === "ok"
      )
        setPending(null);
      else if (pending && slotReply) {
        const filled = fillSlot(
          pending.draft,
          pending.missing,
          content,
          vocabulary,
          parseCtx,
        );
        if (filled.status !== "unknown") {
          note("Took this as the answer to what I asked");
          log(`asks:${pending.missing}`);
          await planLocally(filled, abort.signal, pending.then);
          return;
        }
        // The reply didn't answer the question, so drop the draft and let the
        // message be read fresh rather than trapping the user in a slot loop.
        setPending(null);
      } else if (pending) setPending(null);

      /*
       * Paste-a-contract net. A message that is ONLY a contract (or a chart /
       * explorer link to one) is a request to see the token, not a command —
       * answer with its live card, whose buttons send ready-made buy/sell
       * commands back through this same path (grammar → plan → audit → review
       * → signature). After a pending slot, since a pasted address may be the
       * answer to "which token?"; before the FAQ and grammar, which have
       * nothing to say about a bare address. pastedTokenAddress refuses
       * anything with a space, so "buy 0x… with 5 usdc" still reaches the
       * parser.
       */
      /* An address one character short (or long) — a common paste/typing slip.
         Say exactly what's wrong instead of a generic "invalid address" from
         the model: count the hex digits and name the expected 40. */
      const nearAddr = content.match(/\b0x([0-9a-fA-F]{30,50})\b/);
      if (nearAddr && nearAddr[1].length !== 40) {
        note("Checked the address length");
        log("address-length");
        const n = nearAddr[1].length;
        say(
          `That address has ${n} characters after 0x — a full address has 40, so ${n < 40 ? `${40 - n} is missing` : `there ${n - 40 === 1 ? "is 1" : `are ${n - 40}`} too many`}. Check it against the source and paste it again.`,
          { via: "local" },
        );
        return;
      }

      const pasted = pastedTokenAddress(content);
      if (pasted) {
        note("Looking up the token you pasted");
        log("token-card");
        let facts: TokenFacts;
        try {
          const res = await fetch(
            `/api/token/card?chainId=${chainId ?? ""}&address=${pasted}`,
            { signal: abort.signal, cache: "no-store" },
          );
          facts = (await res.json()) as TokenFacts;
        } catch {
          if (abort.signal.aborted) return;
          facts = {
            ok: false,
            address: pasted,
            reason: "Couldn't reach the token lookup — try again in a moment.",
          };
        }
        if (abort.signal.aborted) return;
        /* Not a token contract — most often it's a WALLET someone pasted to see
           what it holds. Answer that (the same local read as "check the balance
           of 0x…") rather than "no card for that contract". A read failure for
           a reason other than "not a token" still shows its card. */
        if (!facts.ok && /isn't a token contract/i.test(facts.reason ?? "")) {
          note("Not a token — reading it as a wallet");
          await planLocally(
            { status: "ok", command: { kind: "lookup", address: pasted } },
            abort.signal,
          );
          return;
        }
        const tradable =
          facts.ok &&
          !facts.isQuote &&
          (facts.source === "argus" ||
            facts.source === "peach" ||
            facts.source === "elysium" ||
            facts.source === "listed");
        const tokenCard = tokenCardFrom(facts);
        setCardToken(
          tradable && tokenCard.kind === "token" && tokenCard.ref
            ? { ref: tokenCard.ref, symbol: tokenCard.symbol }
            : null,
        );
        say(
          tradable
            ? `Here's ${facts.symbol ?? "that token"}. Tap a size or type an amount to get a plan — you review and sign before anything moves.`
            : "Here's what I found for that contract.",
          { via: "local", cards: localCards([tokenCard]) },
        );
        return;
      }

      /* A command containing one contract address is still a trade command,
         not a card-only lookup. Resolve its ERC-20 identity before the grammar
         runs so the plan and review never fall back to `0x1234…abcd`. The same
         endpoint also reports the launchpad (Argus, Peach, or an Elysium
         launchpad) when the address is a verified launch token. */
      const commandAddresses = content.match(/\b0x[0-9a-fA-F]{40}\b/g) ?? [];
      if (commandAddresses.length === 1) {
        const commandAddress = commandAddresses[0];
        note("Resolving the token identity before building the trade");
        log("token-identity");
        try {
          const res = await fetch(
            `/api/token/card?chainId=${chainId ?? ""}&address=${commandAddress}`,
            { signal: abort.signal, cache: "no-store" },
          );
          const facts = (await res.json()) as TokenFacts;
          const identity = tokenFactsToAddressToken(facts, chainId ?? 0);
          if (identity) {
            resolvedTokenFacts = facts;
            resolvedAddress = commandAddress;
            tokenIdentityRef.current = facts;
            const launch = facts.launchpadLabel
              ? ` · ${facts.launchpadLabel}`
              : "";
            note(
              `Confirmed ${facts.name ?? facts.symbol} (${facts.symbol})${launch}`,
            );
          }
        } catch {
          /* The provisional chain resolver remains available below. A failed
             identity read must not turn a normal command into a hard error. */
        }
        if (abort.signal.aborted) return;
      }

      // Second local net: static questions with a fixed, known answer. Checked
      // against the parser rather than after it — see the ordering below — and
      // before the model, since "what is slippage" has one correct answer that
      // doesn't need reasoning. A miss here is silent: most real questions are
      // open-ended, so falling through is the expected case, not a failure.
      const answerFromFaq = (text: string): boolean => {
        if (!isStableExplanation(text)) return false;
        const faq = matchFaq(text);
        if (!faq) return false;
        note("Matched a question I already know the answer to");
        log(`faq:${faq.id}`);
        /*
         * The answer, plus its frames. Static cards come from the topic; a
         * `figure` is filled here because faq.ts is a lib and these values —
         * your caps, your floor, your remaining quota — are only knowable from
         * the hooks on this page. Both halves go through the same validator the
         * engine's cards do, so the frames only ever receive one shape.
         */
        const cards = localCards([
          ...(faq.cards ?? []),
          ...(faq.figure ? figureCards(faq.figure, { settings, credits }) : []),
        ]);
        say(faq.answer, {
          via: "local",
          ...(cards.length ? { cards } : {}),
        });
        return true;
      };

      /*
       * Which net goes first depends on the sentence, because the grammar reads a
       * verb anywhere in it. "stake kld" is an instruction and must reach the
       * parser; "is there a limit on the faucet" contains the same kind of verb
       * and used to reach it too, answering a question with a claim transaction.
       * An opening interrogative is the cheap, reliable split between the two, and
       * either way a miss falls through to the other net before the model — so
       * "how do I swap" still opens a swap draft, which is the better answer.
       */
      /*
       * A question about the reader's OWN health factor gets the live number as
       * a gauge, ahead of the FAQ. The FAQ owns the definitional "what IS health
       * factor" and answers it well; it cannot know yours. See
       * isPersonalHealthQuestion for the split — a personal marker plus a health
       * term, so "what is health factor" still falls through to the FAQ below.
       */
      if (direct && isPersonalHealthQuestion(content)) {
        note("Reading your live health factor");
        log("health");
        const held = await readPortfolio(abort.signal);
        if (abort.signal.aborted) return;
        const answer = healthAnswer(held, { connected: Boolean(address) });
        const cards = localCards(answer.cards);
        say(answer.text, { via: "local", ...(cards.length ? { cards } : {}) });
        return;
      }

      if (isCurrentChainQuestion(content)) {
        const meta = getChainMeta(chainId);
        say(
          !address || chainId === undefined
            ? "Connect your wallet to see its current network."
            : meta
              ? `Your wallet is connected to ${meta.name}.`
              : `Your wallet is connected to an unrecognised network (chain ID ${chainId}).`,
          { via: "local" },
        );
        return;
      }

      const question = isQuestionShaped(content);
      /* Dynamic protocol questions are not stable FAQ/docs answers. Keep them
         on the server agent path so it can read current chain/provider state. */
      const liveAnalysisRequest = perpTalk || isLiveAnalysisRequest(content);
      if (question) {
        const launchpads = launchpadAnswer(content, {
          chainId,
          showTestnets,
        });
        if (launchpads) {
          note("Read the registered launchpad integrations");
          log("local-launchpads");
          say(launchpads, { via: "local" });
          return;
        }
      }
      if (question && !liveAnalysisRequest && answerFromFaq(content)) return;

      // Read-only wallet questions use the same partial-read rules as the
      // portfolio panel and never spend a cloud reasoning request.
      if (direct && personalPortfolioQuestion(content)) {
        log("local-portfolio");
        await planLocally(
          { status: "ok", command: { kind: "portfolio" } },
          abort.signal,
        );
        return;
      }

      const marketQuestion = direct ? poolQuestion(content) : null;
      if (marketQuestion) {
        const onChain = chainId ?? ARGUS_CHAIN_ID;
        const meta = getChainMeta(onChain);
        if (meta?.network === (showTestnets ? "testnet" : "mainnet")) {
          if (showTestnets) {
            say(
              "I can read live pool data for mainnet right now. Testnet pool snapshots are not published yet.",
              { via: "local" },
            );
            return;
          }
          try {
            const response = await fetch("/api/pools", {
              signal: abort.signal,
              cache: "no-store",
            });
            if (!response.ok) throw new Error("Pool snapshot unavailable");
            const payload: unknown = await response.json();
            if (abort.signal.aborted) return;
            note("Read the pool market snapshot");
            log(`local-pools:${marketQuestion}`);
            say(
              poolSnapshotAnswer(marketQuestion, payload, {
                chainId: onChain,
                chainName: meta.shortName,
              }),
              { via: "local", link: { label: "View pools", href: "/pool" } },
            );
            return;
          } catch {
            if (abort.signal.aborted) return;
            say(
              "I couldn't read the pool snapshot right now. Try again shortly.",
              { via: "local" },
            );
            return;
          }
        }
      }

      /* A question that contains a verb. "do lp fees compound" parses as a
         compoundYield command and "can i repay part of my loan" as a repay -
         each a question answered with a transaction, the exact failure the
         FAQ-first ordering exists to prevent, reaching the grammar because
         the FAQ had no topic for it. So between the FAQ and the grammar, a
         question-shaped sentence gets one more chance: if the docs bank has
         an ask that says the same thing, it is a question about the action,
         not the action. Question-shaped only, so no imperative can be
         diverted, and two shared content words at least, so a passing word
         cannot: "do I have any KLD" shares "kld" with "what is kld" and is a
         balance question, which the grammar reads as a portfolio read. "how do I
         add liquidity" still opens the form - decided on purpose, and the
         bank deliberately carries no ask for it. */
      /* Set by the docs-ask gate below when a question-shaped sentence names
         an action ("can i repay part of my loan"). It used to be answered by
         quoting the docs section with a link; now the quick model answers it
         in Luca's own words from that same section — but the grammar must
         still be kept off it, or "repay" reads as a repay. */
      let askedAboutAction = false;
      if (question && !liveAnalysisRequest) {
        const exact = searchDocs(content);
        if (
          exact &&
          exact.via === "ask" &&
          exact.score >= MIN_ASK_SIMILARITY &&
          /* Two shared content words guard a loose match — but a near-verbatim
             ask (score >= 0.9) needs no such guard, and requiring two words
             was rejecting real short how-tos ("how do i stake", score 1.0,
             one shared word) into the model. */
          ((exact.shared ?? 0) >= 2 || exact.score >= 0.9)
        ) {
          note("Read this as a question about the action, not the action");
          log(`docs:${exact.slug}`);
          if (!address && isStableExplanation(content)) {
            /* No wallet means no model turn (the route meters by wallet), so
               the section is quoted as before. */
            const reply = docsReply(exact);
            say(reply.text, { via: "local", link: reply.link });
            return;
          }
          askedAboutAction = true;
        }
      }

      /* "$100 worth of cirBTC" (or of an Argus meme by address): read that token's
         live price first, so the grammar converts dollars to an amount instead of
         reading 100 as 100 tokens. No price → the grammar hands it to the model. */
      const sized =
        askedAboutAction || !direct
          ? null
          : dollarSizedToken(content, vocabulary, parseCtx.addressToken);
      if (sized) {
        const usd = await fetchUsdPrice(sized.token, chainId);
        if (usd !== null) {
          parseCtx.usdPrice = (t) =>
            t.address.toLowerCase() === sized.token.address.toLowerCase()
              ? usd
              : null;
          note(
            `Priced ${sized.token.symbol} at $${usd.toPrecision(6)} to size $${sized.usd}`,
          );
        }
      }
      const parsed: ParseResult =
        liveAnalysisRequest || askedAboutAction || !direct
          ? { status: "unknown" }
          : parseCommand(content, vocabulary, parseCtx);
      /* A referential sentence that names the last plan's own verb — "do the
         same swap once again", "swap again", "repeat that swap" — parses as a
         Draft with an empty slot: the grammar reads the verb and finds no
         token. Asking "which token do you want to spend?" there is the wrong
         question about a sentence that said exactly what it wants. So before
         accepting the ask, the follow-up reader gets the sentence against the
         carried command: with the verb agreeing it is a repeat (plus whatever
         the sentence changes) and resolves; otherwise the ask stands. */
      if (parsed.status === "incomplete" && carriedCommand) {
        const repeated = parseFollowUp(content, vocabulary, carriedCommand);
        if (repeated.status === "ok") {
          note("Read it as a repeat of the last plan");
          log(`command:${repeated.command.kind}`);
          await planLocally(repeated, abort.signal);
          return;
        }
      }
      /* A bare buy/sell typed while a token card is showing ("buy 10 usdc",
         "sell half", "buy 10 usdc of GLITCH") is about that card's token. Only
         when the message failed on its own, and only for a sentence that is
         purely a buy/sell of it (cardFollowUp returns null otherwise); the
         rewritten command is the card's own, so it takes the same plan →
         audit → review → signature path as a tap. */
      if (direct && parsed.status !== "ok" && cardToken && !askedAboutAction) {
        const rewritten = cardFollowUp(content, cardToken);
        const onCard = rewritten
          ? parseCommand(rewritten, vocabulary, parseCtx)
          : null;
        if (onCard?.status === "ok") {
          note(`Read it as about ${cardToken.symbol} on the card`);
          log(`command:${onCard.command.kind}:card`);
          await planLocally(onCard, abort.signal);
          return;
        }
      }
      /* A conditional/market-cap trade: refuse here, with the grammar's own
         message, and do NOT escalate — the model would drop the condition and
         build a market order. */
      if (parsed.status === "refused") {
        note("Declined a conditional order it can't place from a sentence");
        log("refused:conditional");
        say(parsed.message, { via: "local" });
        return;
      }
      if (parsed.status !== "unknown") {
        note("Read it as a direct command — no reasoning request needed");
        log(
          parsed.status === "ok"
            ? `command:${parsed.command.kind}`
            : `asks:${parsed.missing}`,
        );
        await planLocally(parsed, abort.signal);
        return;
      }

      /* A continuation of the last plan, tried only once the grammar has
         declined the sentence outright. Order matters: a sentence with its own
         verb is a fresh command and parseFollowUp refuses it anyway, so this
         can never re-point an instruction at the previous action. */
      if (
        carriedCommand &&
        !askedAboutAction &&
        !liveAnalysisRequest &&
        isDirectFollowUp(content)
      ) {
        const followed = parseFollowUp(content, vocabulary, carriedCommand);
        if (followed.status !== "unknown") {
          note("Read it as a follow-up to the last plan");
          log(
            followed.status === "ok"
              ? `command:${followed.command.kind}`
              : followed.status === "refused"
                ? "refused:conditional"
                : `asks:${followed.missing}`,
          );
          await planLocally(followed, abort.signal);
          return;
        }
      }

      if (!question && !liveAnalysisRequest && answerFromFaq(content)) return;

      /* Third local net: the docs. Only reached once the FAQ has had both its
         chances and the grammar has declined the sentence, which is the
         property that keeps "stake 100 KLD" from coming back as a paragraph
         about staking. It quotes the section and links to it - never a
         paraphrase, because a local answer that invents a detail is worse than
         escalating. See src/lib/ai/docsSearch.ts. */
      /* Skipped for an imperative that names an action the grammar could not
         finish — "add $50 USDC and $50 KLD to my KLD/USDC position" has no docs
         answer worth giving, because the user asked us to DO it, not read about
         it. Those go to the model, which can call getPositions to find the
         position and build the step. Questions and non-action sentences still
         get the docs net. */
      if (
        (question && !liveAnalysisRequest) ||
        (!question && !containsActionVerb(content))
      ) {
        const hit = searchDocs(content);
        if (hit) {
          note("Found the section of the docs that answers this");
          log(`docs:${hit.slug}`);
          if (!address && isStableExplanation(content)) {
            const reply = docsReply(hit);
            say(reply.text, { via: "local", link: reply.link });
            return;
          }
          /* With a wallet, not answered here: the fetch below carries this
             section as grounding, and the quick model answers from it in
             Luca's own words rather than handing over a link. */
        }
      }

      /* Optional local semantic pass. The grammar remains authoritative: this
       * classifier never creates a command, amount, token, route, or calldata.
       * It only gives the server model a bounded hint when the deterministic
       * parser and local docs/FAQ paths could not decide the turn. The worker is
       * lazy, so ordinary commands and known questions never download a model. */
      let localIntent: LocalIntentClassification | null = null;
      if (
        !askedAboutAction &&
        !liveAnalysisRequest &&
        direct &&
        localModelStatus === "ready" &&
        !localIntentDisabledRef.current &&
        canUseBrowserLocalModel()
      ) {
        if (!localIntentModelRef.current) {
          localIntentModelRef.current = createBrowserLocalIntentModel();
          if (!localIntentModelRef.current)
            localIntentDisabledRef.current = true;
        }
        if (localIntentModelRef.current) {
          try {
            setLocalModelStatus("loading");
            localIntent = await Promise.race([
              localIntentModelRef.current.classify(content, {
                lastKind: carriedCommand?.kind,
                hasActiveTask: Boolean(pending),
                chainId,
              }),
              new Promise<null>((resolve) =>
                window.setTimeout(() => resolve(null), 150),
              ),
            ]);
            setLocalModelStatus("ready");
            if (localIntent && localIntent.kind !== "unknown") {
              note("Used local context to interpret this turn");
              log(`local-intent:${localIntent.kind}`);
            }
          } catch {
            /* A weak device, blocked WebGPU, or a failed model download must
             * never block Luca. Disable this session and use the normal route. */
            localIntentDisabledRef.current = true;
            setLocalModelStatus("failed");
            localIntent = null;
          }
        }
      }
      log("model");

      let quotaAuth: { quotaSignature: string; quotaSignedAt: number } | null = null;
      if (address) {
        const key = `luca:quotaSession:${address.toLowerCase()}`;
        try {
          const cached = sessionStorage.getItem(key);
          if (cached) {
            const parsed = JSON.parse(cached) as {
              signature?: string;
              signedAt?: number;
            };
            if (
              typeof parsed.signature === "string" &&
              typeof parsed.signedAt === "number" &&
              Date.now() - parsed.signedAt < 11 * 60 * 60_000
            ) {
              quotaAuth = {
                quotaSignature: parsed.signature,
                quotaSignedAt: parsed.signedAt,
              };
            }
          }
        } catch {
          /* ignore storage read errors */
        }
      }

      /* Only genuine questions reach the model.
       *
       * No trace line for crossing that boundary. The one that used to be here
       * — "Not a command I know — asking the reasoning engine" — reported the
       * app's own dispatch: which of two code paths the sentence had fallen
       * down, named after the machinery at the bottom of it. The reads that
       * follow are things that happened to the user's positions, which is what
       * a record is for; this was only ever a note about us. */
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: abort.signal,
        body: JSON.stringify({
          message: content,
          /* What was already said. `messages` is this render's value, so it is
             the thread *before* the line just added above — which is what the
             server wants, since `message` is that line.

             This page answers most sentences itself, so without this the model
             saw only the fragments the grammar could not read: "use USDC" after
             Luca had listed USDC as an option arrived as a standalone request
             with nothing to attach it to. Bounded and re-sanitised server-side
             (historyFromBody), since a client is sending it. */
          history: historyForModel(messages),
          ...(localIntent && localIntent.kind !== "unknown"
            ? { localIntent }
            : {}),
          /* The two docs sections closest to the question, so the model can
             answer from the protocol's own text instead of reconstructing it
             from tool calls. Re-checked server-side like everything else that
             arrives from a client. */
          ...(perpTalk
            ? {}
            : liveAnalysisRequest
            ? { analysisMode: "live" }
            : {
                grounding: groundingFor(content, 2).map((g) => ({
                  title: g.title,
                  heading: g.heading,
                  href: g.href,
                  text: g.text,
                })),
              }),
          ...(readOnlyMode ? { readOnly: true } : {}),
          // No fallback. The old `?? 11124` silently told the server every
          // disconnected user was on Abstract Testnet, so answers came back
          // confidently scoped to a chain the user wasn't on. Undefined is the
          // truth when no wallet is connected, and the server can say so.
          chainId,
          address,
          ...(quotaAuth ?? {}),
          /* Testnets hidden by default (useTestnetMode). Sent so the server's
             reads and facts match the UI's posture — no testnet balances
             surfaced, no steering to a testnet the user cannot see. */
          showTestnets,
          // The model chosen in settings, when one is. Omitted rather than sent
          // empty so the server's own default answers — and re-checked there
          // against its allow-list either way, since this arrives from a client.
          ...(settings.model ? { model: settings.model } : {}),
          // Guardrails travel with the request so the server-side auditor gate
          // can enforce the user's own limits, not a hardcoded threshold.
          limits: {
            maxPerAction: settings.maxPerAction,
            maxPerDay: settings.maxPerDay,
            minHealthFactor: settings.minHealthFactor,
            slippageBps: settings.slippageBps,
            allowedActions: settings.allowedActions,
          },
          /* Ask for frames. The server answers them only on the provider path;
             a quota refusal, the legacy proxy and anything that fails before
             dispatch still reply in plain JSON, which is why the content type
             below decides how to read this and not the flag above. */
          // Reach the streaming agent directly; no serial classifier/normalizer wait.
          tier: "agent",
          stream: true,
        }),
      });

      /*
       * The streamed turn.
       *
       * Prose lands in the transcript as the model writes it instead of after
       * the whole turn — which, with up to three model calls and chain reads
       * between them, is the difference between the first sentence appearing in
       * a few seconds and the screen sitting still for most of a minute.
       *
       * Wire format and the reader are in src/lib/v2/chatStream.ts. What is left
       * here is the part only this page can do: deciding where each frame goes
       * in a transcript.
       */
      if (
        res.body &&
        (res.headers.get("content-type") ?? "").includes("ndjson")
      ) {
        live = { text: "", open: false };

        /* Opens the bubble on the first delta and patches it after. The decision
           and the mutation both happen out here so the updater stays pure —
           React may call it twice, and an updater that flipped `open` itself
           would append a second bubble the second time.

           What goes on screen is `visibleProse`, not the raw accumulation: a
           reply that ends by offering choices carries them as a fenced block
           (src/lib/ai/actionsBlock.ts), and that block streams like any other
           text. Cutting it here is the difference between the answer ending on
           its last sentence and ending on a second of raw JSON. `finish`
           replaces all of this with the server's stripped reply either way, so
           this is only about what the live view shows.

           Opening waits for prose rather than for the first delta, since a reply
           whose first characters are the fence has nothing to put in a bubble
           yet. */
        const write = (chunk: string) => {
          live!.text += chunk;
          const text = visibleProse(live!.text);
          if (!text) return;
          const first = !live!.open;
          live!.open = true;
          setMessages((m) =>
            first
              ? [...m, { role: "assistant", text, via: "model" }]
              : m.map((msg, i) =>
                  i === m.length - 1 ? { ...msg, text } : msg,
                ),
          );
        };

        /* The end of the turn, streamed or not: the server's text is what gets
           saved, so it replaces whatever accumulated — it carries the build
           notes and any refusal, which the deltas never included. */
        const finish = (
          response: string,
          context: Record<string, unknown> | undefined,
        ) => {
          /* The model could not answer. The old reply was the bare error -
             "the reasoning service returned an error" - which tells the user
             nothing about their question. Say what happened and give them the
             closest thing the docs have, marked as such. */
          if (
            (context as { status?: string } | undefined)?.status ===
            "provider_error"
          ) {
            const o = outageReply(content);
            say(o.text, { via: "local", ...(o.link ? { link: o.link } : {}) });
            return;
          }
          const data = { response, context };
          const credit = (context as any)?.credits;
          if (credit && typeof credit.remaining === "number") {
            setCredits({ remaining: credit.remaining, quota: credit.quota });
          }
          const plan = intentsFromChat(data);
          const cards = cardsFromChat(data);
          /* The outcome line only. `context.reads` is sent on this path too, but
             every one of them was already noted as it ran — passing the payload
             through whole would print the whole trace a second time. */
          for (const line of traceFromChat({
            ...data,
            context: { ...(context ?? {}), reads: [] },
          })) {
            note(line);
          }
          const extra: Partial<Msg> = {
            via: "model",
            /* When this turn landed. Carried on the message for two readers: a
               plan's quotes are re-checked against it at sign time (see PlanReview),
               and a card restored from storage shows it as the "as of" of its
               dimmed, historical rendering. Set unconditionally because this path
               does not go through `say`, which stamps it otherwise. */
            ts: Date.now(),
            ...(plan.length ? { plan } : {}),
            ...(cards.length ? { cards } : {}),
            perp: perpFromChat(data),
          };
          if (!live?.open) {
            say(response, extra);
            return;
          }
          /* Patched, not appended — the bubble is already on screen. `thinking`
             has to be attached here rather than at open time, because most of
             it happened after the bubble existed. */
          const thinking = traceRef.current;
          setMessages((m) =>
            m.map((msg, i) =>
              i === m.length - 1
                ? {
                    ...msg,
                    text: response,
                    ...(thinking.length ? { thinking } : {}),
                    ...extra,
                  }
                : msg,
            ),
          );
        };

        const terminal = await readChatStream(res.body, {
          onText: write,
          onRound: (preamble, reads) => {
            if (preamble) note(preamble);
            /* Server-reported and validated on the way in — the names come from
               a reply, so traceFromChat drops anything that isn't one of the
               read tools with a plausible name rather than printing it. */
            for (const line of traceFromChat({ context: { reads } }))
              note(line);
            /* That round's prose was preamble, and it is a line of thought
               process now. The bubble it was going into gets dropped: the answer
               is the round that follows, and the saved reply will not contain
               what was in there. */
            if (live!.open) {
              live!.open = false;
              live!.text = "";
              setMessages((m) =>
                m.length && m[m.length - 1].role === "assistant"
                  ? m.slice(0, -1)
                  : m,
              );
            } else {
              live!.text = "";
            }
          },
          onDone: finish,
          onError: finish,
        });

        if (!terminal) {
          /* The body ended with no final frame, so the connection dropped. The
             text that arrived is real and stays on screen; what is missing is
             any confirmation that it was the whole answer, and presenting half a
             sentence as finished would be the one thing worse than saying so.

             `visibleProse` again, because this is the one path that saves the
             streamed text instead of replacing it with the server's: nothing is
             coming to strip a half-arrived actions block, so it has to be cut
             here or it is what gets persisted. */
          const partial = visibleProse(live.text).trim();
          if (live.open && partial) {
            finish(
              `${partial}\n\n---\n\nThe connection dropped before that answer finished.`,
              undefined,
            );
          } else {
            say(
              "The connection dropped before that answer finished. Try again shortly.",
              { via: "local" },
            );
          }
        }
        return;
      }

      const data = await res.json().catch(() => null);
      const reply =
        data?.response ??
        data?.error ??
        "I couldn't work that out just now. Try again shortly.";
      const used = data?.context?.credits;
      if (used && typeof used.remaining === "number") {
        setCredits({ remaining: used.remaining, quota: used.quota });
      }

      const plan = intentsFromChat(data);
      const cards = cardsFromChat(data);
      /* What the model read, and how the turn ended, appended to the stages this
         page recorded itself. Server-reported and validated on the way in — the
         names come from a reply, so traceFromChat drops anything that isn't one
         of the read tools with a plausible name rather than printing it. */
      for (const line of traceFromChat(data)) note(line);
      // A 429 never reached a provider, so it isn't a model answer. Tagging it
      // as one would misreport where the turn was served.
      say(reply, {
        via: res.status === 429 ? "local" : "model",
        plan: plan.length ? plan : undefined,
        cards: cards.length ? cards : undefined,
        perp: perpFromChat(data),
      });
    } catch (err) {
      /*
       * A stop is not a failure, and must not be reported as one.
       *
       * `fetch` rejects with an AbortError when the controller fires, which is
       * the same catch that handles a dead network. Falling through would print
       * "I can't think that through" to someone who pressed Stop —
       * blaming the infrastructure for the user's own decision, and offering
       * help nobody asked for. The stopped turn says so itself, once.
       */
      if (err instanceof DOMException && err.name === "AbortError") {
        /* A stop during a streamed answer already has a bubble on screen with
           real text in it. A second turn saying "Stopped." would leave that
           partial answer looking finished, so the note goes on the turn it
           interrupted instead. Stripped, for the same reason as the dropped
           connection above: this text is kept, not replaced. */
        const stoppedAt = live ? visibleProse(live.text).trim() : "";
        if (live?.open && stoppedAt) {
          const text = `${stoppedAt}\n\n— Stopped.`;
          const thinking = traceRef.current;
          setMessages((m) =>
            m.map((msg, i) =>
              i === m.length - 1
                ? {
                    ...msg,
                    text,
                    ...(thinking.length ? { thinking } : {}),
                  }
                : msg,
            ),
          );
          return;
        }
        say("Stopped.", { via: "local" });
        return;
      }
      /* Why it failed, recorded — the server's log ends at a 200, so a throw
         here (a dropped stream, a bad payload) was invisible. The error's NAME
         only, never its message: a message can carry the user's text back. */
      console.error("[agent] model turn failed", err);
      const failed = (err instanceof Error ? err.name : typeof err)
        .replace(/[^a-zA-Z0-9_-]/g, "")
        .slice(0, 32);
      void fetch("/api/agent/log", {
        method: "POST",
        keepalive: true,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          question: content,
          route: `failed:${failed || "unknown"}`,
          chainId,
          address,
        }),
      }).catch(() => {});
      // The model being unreachable is no longer a dead end: commands still
      // execute, so say what still works instead of only apologising.
      say(
        "I can't think that one through right now, but I can still act on any " +
          `command directly:\n\n${capabilityHelp({ showTestnets, arcLending: ARC_LENDING })}`,
        { via: "local" },
      );
    } finally {
      /*
       * Only the request that is still current may clear the flag. `stop()`
       * already cleared it and nulled the ref; if a newer turn has since started,
       * this stale `finally` would otherwise unset *its* spinner.
       */
      if (abortRef.current === abort) {
        abortRef.current = null;
        setBusy(false);
      }
    }
  };

  /*
   * The newest assistant turn. Not for placement — every turn renders where it
   * falls in the transcript — but because the plan and the "Direct" provenance
   * tag belong to *this* turn specifically, and an older turn that also carried a
   * plan must not claim the review button, which can only act on the current one.
   */
  const latest = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === "assistant") return messages[i];
    }
    return undefined;
  }, [messages]);

  /*
   * Pins the transcript to the newest turn.
   *
   * Keyed on the message *count*, not the array: `onComplete` rewrites the array
   * to drop a spent plan, and yanking someone to the bottom because a signature
   * finished would fight them mid-read. A new turn is always something the user
   * just asked for, so following it is what they expect. Stage count too, for the
   * same reason: the turn in flight grows a line at a time, and a wait that
   * reports its progress below the fold reports it to nobody.
   */
  const threadRef = useRef<HTMLDivElement>(null);

  /**
   * Whether the reader is still at the foot of the transcript.
   *
   * A new turn always follows, per the paragraph above. This flag governs the
   * other reason the view moves — the transcript changing size underneath it —
   * where following is only right if that is where they already were. Someone who
   * has scrolled up to re-read turn three must not be thrown to the bottom
   * because the chart beside them finished laying out.
   */
  const pinned = useRef(true);

  /*
   * `hydrated` is in the deps because a restored thread has to open where the
   * conversation left off, and one assignment was not enough to do it.
   *
   * `.card` takes its height from `.stage`'s `align-items: stretch`, which means
   * from the tallest thing in that row, which is the chart panel beside it. On a
   * reload the transcript is therefore measured against a provisional box: the
   * content fits, `scrollHeight` equals `clientHeight`, and the assignment clamps
   * to zero. The row then settles, the thread gets its real height, the content
   * starts overflowing — and the offset is still zero, so the conversation opened
   * at its oldest turn with the newest reply cut off below the fold. Which is
   * what a reload actually looked like.
   *
   * The ResizeObserver is the direct statement of that: re-pin whenever the
   * measurement changes, for as long as the reader is at the foot of it. It covers
   * that class of thing generally — the card expanding, a phone rotating, a font
   * swapping in late — rather than only the load that provoked it. The turns are
   * observed alongside the container because the two move independently: this is a
   * scroll container, so it does *not* grow with its content, and a turn that
   * reflows or streams in changes `scrollHeight` while the box stays put.
   *
   * useLayoutEffect, so a restored thread is never painted at the top and then
   * corrected — a visible jump on every reload would be a second, smaller version
   * of the same bug. Same reasoning as TracePlayer's.
   *
   * `panel.kind` is in there because a panel *replaces* the transcript rather than
   * covering it, so opening Receive or reviewing a plan unmounts this element and
   * closing one hands back a fresh box at offset zero. Same symptom as the reload,
   * reached a different way: the conversation you were just having, rewound to its
   * first turn.
   */
  useLayoutEffect(() => {
    const el = threadRef.current;
    if (!el || !hydrated) return;
    el.scrollTop = el.scrollHeight;
    pinned.current = true;
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (pinned.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    for (const turn of Array.from(el.children)) observer.observe(turn);
    return () => observer.disconnect();
  }, [hydrated, messages.length, thinking.length, panel.kind]);

  /**
   * Hands control back the moment the reader takes it.
   *
   * The threshold is a line's worth rather than an exact bottom, because a scroll
   * container rounds: a fractional line height leaves `scrollTop + clientHeight`
   * a pixel or two short of `scrollHeight` when it is visually at the end, and
   * unpinning there would strand the very reader who never scrolled at all.
   */
  const onThreadScroll = useCallback(() => {
    const el = threadRef.current;
    if (!el) return;
    pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
  }, []);

  /*
   * The composer grows with the sentence in it, from one line to the four-line
   * cap `.inp`'s max-height sets.
   *
   * Done in JS because a textarea has no content-driven height of its own: `rows`
   * is a fixed number of lines, so the old `rows={2}` was two lines whether you
   * had typed one word or six. `field-sizing: content` will replace this outright,
   * but it is Chromium-only today and a composer that only sizes itself in one
   * browser is worse than one that sizes itself everywhere.
   *
   * The height is cleared before it is read: `scrollHeight` on an element already
   * fixed at 88px reports 88px, so growing would work and shrinking never would —
   * delete a paragraph and the box would keep the height of the text you removed.
   */
  const inputRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [input]);

  const plan = latest?.plan;
  const steps = useMemo(() => (plan ? plan.map(renderIntent) : []), [plan]);
  /* What the handoff counts is wallet CONFIRMATIONS, not steps: on a wallet that
     signs a bundle as one (EIP-5792), an approve-and-swap is one confirmation. */
  const { support: batchSupport } = useBatchCalls();
  const confirmations = useMemo(
    () =>
      !plan ? 0 : batchSupport.supported ? planRuns(plan).length : plan.length,
    [plan, batchSupport.supported],
  );

  /*
   * What the chart beside this card follows.
   *
   * There is no pair to read here the way Swap has one, so it follows the
   * conversation: a plan carrying a swap charts that swap's two sides, and with
   * nothing proposed it falls back to the chain's own asset. That makes the panel
   * answer the question the turn just raised — ask Luca to swap ETH for USDC and
   * the price you would be trading at is already on screen.
   *
   * TWO THINGS THIS GOT WRONG, and the panel was blank for a swap plan either
   * way, which is why they are worth naming rather than just fixing.
   *
   * It published addresses. `usePublishChartPair` documents its arguments as
   * symbols — the feed is keyed by symbol, see ChartPanel.tsx:124 — and
   * `swap.tokenIn` is the contract. So every swap plan published a 42-character
   * string to a lookup keyed by "ETH", found nothing, and drew the empty state.
   * `symbolIn`/`symbolOut` are the fields the same intent carries for exactly
   * this, and they are what the Swap page passes.
   *
   * And it matched `kind === "swap"` only, so a routed swap — the one plan shape
   * where the user most needs to see the market, since it moves their money
   * through a token they never named — fell through to the chain's native asset.
   * `swapMultiHop`'s `symbolIn`/`symbolOut` are the route's two ends, which is
   * the pair the user asked about; the intermediate is a pool, not a market they
   * chose. Same filter bug `swapRoute()` in agentTurn.ts carried.
   */
  const charted = useMemo(() => {
    const swap = plan?.find(
      (i) => i.kind === "swap" || i.kind === "swapMultiHop",
    );
    if (swap && (swap.kind === "swap" || swap.kind === "swapMultiHop")) {
      return { base: swap.symbolIn, quote: swap.symbolOut };
    }
    const native = getChainMeta(chainId)?.nativeCurrency.symbol ?? "ETH";
    return { base: native, quote: null };
  }, [plan, chainId]);
  usePublishChartPair(charted.base, charted.quote);

  /**
   * Puts a suggestion in the prompt box rather than sending it.
   *
   * A chip is a starting point, not a decision: "Lend 1,000 USDC at 10% for 60
   * days" is a template whose numbers are almost certainly not the ones you
   * want, and firing it on one click spends the turn — and past the parser, a
   * model credit — on a request nobody actually made. Pasting leaves the send
   * button as the only control that commits, which is the same contract the rest
   * of this screen keeps: Luca proposes, you approve.
   *
   * Focus moves with the text and the caret goes to the end. Without that the
   * words appear in a box the user is not in, so editing the amount costs a
   * second click to reach a caret that would otherwise sit at position zero,
   * in front of the verb.
   */
  const fillPrompt = (text: string) => {
    setInput(text);
    const el = inputRef.current;
    el?.focus();
    el?.setSelectionRange(text.length, text.length);
  };

  /**
   * Report what actually settled, rather than leaving the plan's own sentence.
   *
   * This used to clear the plan and stop, on the reasoning that "the well still
   * says what was done". It did not: that sentence was written BEFORE anything
   * was signed, so "stake 100 KLD" was answered with "Stake 100 KLD for stKLD."
   * both before and after the wallet prompt. A tester reported it as a reply
   * that repeats itself and never says whether the transaction worked, and they
   * were reading it correctly — there was no second sentence to read.
   *
   * The outcome is a NEW message rather than an edit of the old one, because the
   * two say different things and both are worth keeping: the first is what was
   * proposed and approved, the second is what happened. Overwriting the first
   * would lose the record of what the user actually agreed to.
   *
   * A hash is quoted per step that broadcast one. A step that broadcast nothing
   * says so instead of being silently dropped: an approve that was already in
   * place and a signature-only step are both legitimately hashless, and a list
   * that omitted them would not add up to the plan the user just signed.
   */
  const onComplete = (settled: SettledStep[] = []) => {
    setPanel({ kind: "idle" });
    /* The funding bridge landed its source transaction: prepare the send it was
       for. Only when the plan was that bridge and its last step (the bridge)
       broadcast — a cancelled or half-run plan prepares nothing. */
    const then = afterBridgeRef.current;
    afterBridgeRef.current = null;
    const bridged =
      !!latest?.plan?.some((it) => it.kind === "bridge") &&
      !!settled[settled.length - 1]?.hash;
    if (then && bridged) void prepareAfterBridge(then);
    setLastOutcome({
      kind: settled.some((step) => step.hash && !step.skipped)
        ? "confirmed"
        : "nothing",
      steps: settled,
      at: Date.now(),
    });

    /* The headline as prose, the per-step outcome as a receipt card with a mark
       on each line — see receiptFromSettled. The timing stays in each step's
       detail because the wait is the thing testers report as slow, and a number
       they can see separates "it hung" from "the chain took 14s". */
    const { head, card } = receiptFromSettled(settled);
    const cards = card ? localCards([card]) : [];

    setMessages((prev) => [
      ...prev.map((m) =>
        m === latest ? { ...m, plan: undefined, planFrom: undefined } : m,
      ),
      {
        role: "assistant" as const,
        text: head,
        via: "local" as const,
        ...(cards.length ? { cards } : {}),
      },
    ]);
  };

  /*
   * Where a stopped-short plan should resume. Recorded on the plan's message so
   * that closing and re-opening the review panel — which unmounts and remounts
   * PlanReview — resumes at the step after the ones that landed, instead of
   * re-signing them from the top. The panel reports this on every halt (a
   * decline, a revert, a manual-mode pause), and the mount below reads it back as
   * `startFrom`.
   */
  /*
   * Cancel, beside the sign button: the user has read the plan and does not want
   * it. The plan comes off its message, so the button goes and a reload cannot
   * bring it back, and a one-line note says what did (not) happen — a plan that
   * silently vanishes reads like a glitch. Nothing is on-chain to undo: a halted
   * plan's landed steps already have their own receipts.
   */
  const onPerpDone = (text: string) => {
    setPanel((p) => (p.kind === "perp" ? { kind: "idle" } : p));
    setMessages((prev) => [
      ...prev.map((m) => (m.perp ? { ...m, perp: undefined } : m)),
      { role: "assistant" as const, text, via: "local" as const, ts: Date.now() },
    ]);
  };

  const cancelPlan = () => {
    const from = latest?.planFrom ?? 0;
    setMessages((prev) => [
      ...prev.map((m) =>
        m === latest
          ? { ...m, plan: undefined, planFrom: undefined, perp: undefined }
          : m,
      ),
      {
        role: "assistant" as const,
        text:
          from > 0
            ? `Cancelled. The first ${from} step${from === 1 ? "" : "s"} already went through; nothing after that was signed.`
            : "Cancelled. Nothing was signed.",
        via: "local" as const,
      },
    ]);
  };

  const onHalt = (nextIndex: number) => {
    setMessages((prev) =>
      prev.map((m) => (m === latest ? { ...m, planFrom: nextIndex } : m)),
    );
  };

  /*
   * The plan handoff's label. Its own control now, rather than a third meaning
   * for the send button.
   *
   * That button used to be the send, the stop and the review at once, so its
   * label was a three-way expression and `busy` had to be checked first — a turn
   * in flight owned the button no matter what was on screen behind it, or a plan
   * from the previous turn would keep the "Review and sign" label and leave no way
   * to stop the running request. Splitting the controls removes the precedence
   * question rather than answering it: the send button sends or stops, and this
   * appears only when there is a plan to open.
   */
  const planLabel = plan
    ? latest?.planFrom
      ? `Resume · step ${latest.planFrom + 1} of ${plan.length}`
      : confirmations > 1
        ? `Review and sign · ${confirmations} confirmations`
        : "Review and sign"
    : "";

  return (
    <div
      className={`${s.card} ${expanded ? s.wide : ""} ${messages.length === 0 && panel.kind === "idle" ? s.emptyState : ""}`}
      data-agent-state={
        messages.length === 0 && panel.kind === "idle" ? "empty" : "active"
      }
    >
      <AgentSettings
        settingsStore={settingsStore}
        address={address}
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        localModelStatus={localModelStatus}
      />

      <div
        className={`${s.box} ${s.raised} ${s.chat}`}
        role="region"
        aria-label="Luca agent chat"
      >
        {activeTask && activeTask.id !== dismissedTaskId && (
          <div
            className={s.taskBanner}
            role="status"
            aria-label="Active durable task"
          >
            <div className={s.taskMeta}>
              <span
                className={`${s.taskBadge} ${s[`task_${activeTask.status}`] ?? ""}`}
              >
                {activeTask.status.replace("_", " ")}
              </span>
              <span className={s.taskTitle} title={activeTask.objective}>
                {activeTask.objective}
              </span>
            </div>
            <div className={s.taskActions}>
              {activeTask.status === "paused" && (
                <button
                  type="button"
                  className={s.taskResumeBtn}
                  onClick={async () => {
                    const ok = await resumeTask(activeTask);
                    if (ok) {
                      setMessages((prev) => [
                        ...prev,
                        {
                          role: "assistant",
                          text: `Resumed task: ${activeTask.objective}`,
                          via: "local",
                        },
                      ]);
                    }
                  }}
                >
                  Resume
                </button>
              )}
              {!isTerminalTaskStatus(activeTask.status) && (
                <button
                  type="button"
                  className={s.taskCancelBtn}
                  onClick={async () => {
                    const ok = await cancelTask(activeTask);
                    if (ok) {
                      setMessages((prev) => [
                        ...prev,
                        {
                          role: "assistant",
                          text: `Cancelled task: ${activeTask.objective}`,
                          via: "local",
                        },
                      ]);
                    }
                  }}
                >
                  Cancel
                </button>
              )}
              <button
                type="button"
                className={s.taskDismissBtn}
                onClick={() => setDismissedTaskId(activeTask.id)}
                title="Dismiss task banner"
                aria-label="Dismiss task banner"
              >
                ✕
              </button>
            </div>
          </div>
        )}
        {/* The panels take the transcript's box rather than appearing below it.
            They are modes of the conversation, not additions to it: you are
            reviewing what Luca just proposed, and Back returns you to the words
            that proposed it. The composer stays live underneath either way. */}
        {panel.kind === "plan" && plan ? (
          <div className={s.panelScroll}>
            <PlanReview
              intents={plan}
              submitLabel="Sign & run"
              source="agent"
              /* The one caller that passes it, because the setting is on the
                 agent: this is a plan the user is reading for the first time,
                 not a form they just filled in.

                 `agent` maps to `auto` here rather than being passed through.
                 That mode is the on-chain mandate, which executes against the
                 contract without producing a plan for anyone to review - so if
                 a plan IS on screen under it, the user is signing this one
                 themselves and has asked not to be stopped between steps. */
              stepMode={settings.stepMode === "manual" ? "manual" : "auto"}
              /* Pin to the chain the plan was built for: a model plan is prepared
                 for the connected chain and read for the first time here, so a
                 wallet that switches networks before signing would sign the wrong
                 chain's addresses. */
              pinChain
              /* When the plan's quotes were priced, so PlanReview refuses to sign
                 a quote-bearing plan that has gone stale while it sat here. */
              quotedAt={latest?.ts}
              /* Resume where a prior attempt stopped, so re-opening the panel
                 never re-signs a step that already landed. */
              startFrom={latest?.planFrom ?? 0}
              onHalt={onHalt}
              onComplete={onComplete}
              onCancel={() => setPanel({ kind: "idle" })}
            />
          </div>
        ) : panel.kind === "perp" && latest?.perp && perpsAllowed ? (
          <div className={s.panelScroll}>
            <PerpReview
              key={latest.ts}
              proposal={latest.perp}
              onDone={onPerpDone}
              onBack={() => setPanel({ kind: "idle" })}
            />
          </div>
        ) : panel.kind === "receive" ? (
          <div className={s.panelScroll}>
            <ReceivePanel onBack={() => setPanel({ kind: "idle" })} />
          </div>
        ) : (
          /* The conversation, scrolling inside its own bounded box.

             It used to sit above both wells as one clipped line per turn, so
             every exchange pushed the prompt and the plan further down the page
             until they left the viewport — the wells got smaller as the session
             got longer, which is backwards. Then it moved into the lower well and
             was bounded but starved: five non-shrinking controls in the well above
             left it about one turn's worth of height. It now takes the leftover
             height of the card itself, so turn fifty costs exactly what turn one
             did. */
          <div className={s.thread} ref={threadRef} onScroll={onThreadScroll}>
            {messages.length === 0 ? (
              /* Chips only. The paragraph that used to sit above them explained
                 that Luca proposes and you sign — which the numbered steps and
                 the footnote under the composer both say again, in the place
                 where they matter. Seven tappable examples teach the same thing
                 by being pressed, and cost a third of the height. */
              <div className={s.empty}>
                <div className={s.emptyTitle}>{suggestionHeading}</div>
                <div className={s.suggest}>
                  {suggestions.map((sug) => (
                    <button
                      key={sug}
                      className={s.chip}
                      onClick={() => fillPrompt(sug)}
                      disabled={busy}
                    >
                      {sug}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              messages.map((m, i) =>
                m.role === "user" ? (
                  /* Clickable, to put a past prompt back in the box. Only user
                     turns are — the previous version made Luca's lines buttons
                     too, with a handler that deliberately did nothing. */
                  <button
                    key={i}
                    className={`${s.turn} ${s.turnUser}`}
                    onClick={() => fillPrompt(m.text)}
                    title="Put this back in the prompt"
                  >
                    <span className={s.who}>You</span>
                    <span className={s.said}>{m.text}</span>
                  </button>
                ) : (
                  <div key={i} className={s.turn}>
                    <span className={`${s.who} ${s.whoAgent}`}>Luca</span>
                    <div className={s.said}>
                      {/* How the turn got here, folded away. Above the answer,
                          in the place the live stages occupied while it was
                          being written, so the reply doesn't shift when it
                          lands and the record stays where you watched it.

                          Two lines or more, or nothing: a single line is not a
                          process, and the "Direct" tag below already reports
                          the one thing a one-step turn has to say. Closed by
                          default — the answer is the content, and this is
                          available rather than presented. */}
                      {m.thinking && m.thinking.length >= 2 && (
                        <details className={s.think}>
                          <summary className={s.thinkHead}>
                            How I answered
                          </summary>
                          <ol className={s.thinkList}>
                            {m.thinking.map((line, k) => (
                              <li key={k} className={s.thinkLine}>
                                {line}
                              </li>
                            ))}
                          </ol>
                        </details>
                      )}

                      <Answer text={m.text} />

                      {/* Frames for the turn's data — rendered on every turn
                          that carries them, not only the newest. A turn restored
                          from storage is marked `historical`: its cards survive the
                          reload now, but rendered dimmed and dated so a balance from
                          earlier reads as a snapshot, not a reading of now. See
                          toStored/fromStored in useChatHistory for the rule. */}
                      {m.cards && m.cards.length > 0 && (
                        <AgentCards
                          cards={m.cards}
                          onPrompt={fillPrompt}
                          onSend={(t) => void send(t)}
                          onConnect={() => connectWallet()}
                          agwConnected={chainId === 2741 && !!address}
                          historical={m.historical ? { at: m.ts } : undefined}
                        />
                      )}

                      {/* A route this turn offers. Rendered on every turn that
                          carries one rather than only the newest, like the
                          cards above and unlike a plan: a link cannot go stale
                          the way signable steps do — the form it opens reads
                          the wallet's chain when it loads, and re-reads the
                          pair from the URL either way.

                          Deliberately not an `actions` card. Those put a
                          sentence in the prompt box and stop there, precisely
                          so a model-emitted one cannot navigate; this is set
                          only by the local branches above, and Msg.link says
                          why that distinction is enforced rather than
                          promised. */}
                      {m.link && (
                        <Link href={m.link.href} className={s.goLink}>
                          {m.link.label}
                          <span aria-hidden="true"> →</span>
                        </Link>
                      )}

                      {/* Steps render on the turn that proposed them, and only on
                          the newest one. An older plan left on screen would sit
                          above a review button that can no longer act on it. */}
                      {m === latest && plan && steps.length > 0 && (
                        <>
                          {/* The pool and the floor, above the steps, when the
                              plan swaps. A route is a property of the plan
                              rather than of any one step — with two legs it is
                              the thing neither step can state alone — and it is
                              read off the intents themselves, so what it draws
                              is what the signature does. Renders nothing when no
                              step is a swap. */}
                          <SwapRoute intents={plan} />
                          <ol className={s.steps}>
                            {steps.map((v, j) => (
                              <li key={j} className={s.step}>
                                <span className={s.marker}>{j + 1}</span>
                                <div className={s.stepBody}>
                                  <div className={s.stepTitle}>
                                    {displayTxTitle(v.title)}
                                  </div>
                                  {v.detail && (
                                    <div className={s.stepDetail}>
                                      {displayTxDetail(v.detail)}
                                    </div>
                                  )}
                                </div>
                                <span className={s.stepMeta}>
                                  {v.chain ?? ""}
                                </span>
                              </li>
                            ))}
                          </ol>
                        </>
                      )}

                      {/* A record of the plan a past turn proposed, kept when the
                          signable plan itself was dropped on reload. Read-only by
                          construction — there is no plan to act on, only the titles
                          of the steps it offered — so it says what was proposed
                          without re-arming a signature against a market that has
                          since moved. Only historical turns carry planSummary, so
                          this never competes with the live steps above. */}
                      {m.planSummary && m.planSummary.length > 0 && (
                        <div className={s.planPast}>
                          <div className={s.planPastHead}>Proposed earlier</div>
                          <ol className={s.planPastList}>
                            {m.planSummary.map((t, j) => (
                              <li key={j} className={s.planPastStep}>
                                <span className={s.marker}>{j + 1}</span>
                                <span>{t}</span>
                              </li>
                            ))}
                          </ol>
                        </div>
                      )}

                      {/* Newest turn only. Tagging every local turn is more
                          literally accurate, but five identical "Which token…"
                          replies in a row meant five chips, each costing a line —
                          and this tag is provenance, not a feature. It answers
                          "did that one cost a credit", which is a question about
                          the turn you just took. */}
                      {m === latest && m.via === "local" && (
                        <span
                          className={s.viaTag}
                          title="Handled on-device, no model call"
                        >
                          Direct
                        </span>
                      )}
                    </div>
                  </div>
                ),
              )
            )}

            {/* The turn in flight, standing where its answer will appear.

                The wait used to be reported on the button, as a spinner and the
                word "Thinking…" in place of "Ask Luca". That put the status on the
                control instead of in the conversation, and it meant the button had
                to say two things at once — which is also how Stop ended up hidden
                behind a hover. Here the transcript says it is waiting, in the
                shape of the turn that is coming, and the button is free to be a
                stop button. */}
            {busy && (
              <div className={s.turn}>
                <span className={`${s.who} ${s.whoAgent}`}>Luca</span>
                {/* The stages, as they happen, with the spinner on the newest —
                    it is the one still running, and the ones above it are done.
                    Falls back to "Thinking…" for the instant before the first
                    stage is recorded, so the row never appears empty.

                    aria-live, because this is the only place the wait is
                    reported now that the button is a plain ■: a screen reader
                    otherwise hears nothing between the question and the answer. */}
                <div
                  className={`${s.said} ${s.thinking}`}
                  aria-live="polite"
                  aria-atomic="false"
                >
                  {(thinking.length > 0 ? thinking : ["Thinking…"]).map(
                    (line, i, all) => {
                      const now = i === all.length - 1;
                      return (
                        <div
                          key={i}
                          className={`${s.thinkLine} ${now ? s.thinkNow : ""}`}
                        >
                          {now ? (
                            <span className={s.spin} aria-hidden="true">
                              ↻
                            </span>
                          ) : (
                            <span className={s.thinkDone} aria-hidden="true">
                              ✓
                            </span>
                          )}
                          {line}
                        </div>
                      );
                    },
                  )}
                </div>
              </div>
            )}
          </div>
        )}

        {/* The composer. `flex: none`, so it stays where you left it however long
            the conversation runs — the transcript is what absorbs the height. */}
        <div className={s.composer}>
          {/* The plan handoff, and nothing else in this slot.

              A row of predicted chips used to share it — the sequel to your last
              command, then your own past phrasings — and it is gone on purpose.
              Suggestions belong to the empty card, where the question is "what
              can this do". Once you have typed one sentence you have answered
              that, and a standing row of guesses above the field stops being an
              offer and becomes competition for the thing you were already
              writing. It also spent the composer's height on furniture on every
              turn of the conversation, not just the first.

              Hidden while a panel is open, because "Review 3 steps" above an open
              review is a button pointing at itself. */}
          {(plan || latest?.perp) && panel.kind === "idle" ? (
            <div className={s.planRow}>
              <button
                type="button"
                className={s.ctaPlan}
                onClick={() => setPanel({ kind: plan ? "plan" : "perp" })}
              >
                {plan ? planLabel : "Review and sign"}
              </button>
              <button
                type="button"
                className={s.ctaCancel}
                onClick={cancelPlan}
              >
                Cancel
              </button>
            </div>
          ) : null}

          <div className={s.sendRow}>
            <textarea
              ref={inputRef}
              className={s.inp}
              rows={1}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                // Enter sends, Shift+Enter breaks the line. A textarea is here
                // for wrapping, not for composing paragraphs.
                if (
                  e.key === "Enter" &&
                  !e.shiftKey &&
                  !e.nativeEvent.isComposing
                ) {
                  e.preventDefault();
                  send(input);
                }
              }}
              placeholder="Message Luca…"
              aria-label="Message Luca"
            />
            {/* Send, and stop while a turn is in flight — the same button,
                deliberately, because the cancel has to be where the eye already
                is. Never disabled while busy: that was the old behaviour and it is
                exactly what made a running request uncancellable.

                The stop state is a plain ■ rather than a spinner that reveals
                "Stop" on hover. A cancel you have to point at to discover is one
                most people never find, and the transcript above is already
                reporting the wait. */}
            <div className={s.composerActions}>
              <div className={s.composerTools}>
                <AgentModelSelector
                  value={settings.model}
                  onChange={(model) => update({ model })}
                />
                <button
                  type="button"
                  className={`${s.modeToggle} ${readOnlyMode ? s.modeToggleActive : ""}`}
                  aria-pressed={readOnlyMode}
                  onClick={() => setReadOnlyMode((v) => !v)}
                  title={
                    readOnlyMode
                      ? "Research mode (read-only): Luca will not propose signable transactions"
                      : "Switch to Research mode (read-only, no transaction proposals)"
                  }
                >
                  {readOnlyMode ? "Research · Read-only" : "Prepare actions"}
                </button>
                {credits && (
                  <span
                    className="tabular"
                    title="Reasoning requests left today"
                  >
                    {credits.remaining}/{credits.quota}
                    <span className={s.creditsWord}> left</span>
                  </span>
                )}
                {/* A persisted thread needs a way out, and it is a safety control
                rather than a convenience: this transcript survives reloads and
                route changes, and it holds what you asked about your own
                positions. On a shared machine the only honest answer to "how do I
                get rid of this" cannot be "close the tab".

                Clears storage as well as state — `clear` empties the array, and
                the hook removes the key when the array is empty. */}
                {messages.length > 0 && (
                  <button
                    type="button"
                    className={s.clear}
                    onClick={() => {
                      clearThread();
                      setPending(null);
                      setCardToken(null);
                      afterBridgeRef.current = null;
                      arrivalWatchRef.current?.abort();
                      if (address) clearWatch(watchStore(), address);
                      setPanel({ kind: "idle" });
                    }}
                    title="Delete this conversation from this device"
                  >
                    Clear
                  </button>
                )}
                {/* Compact ↔ expanded. A view control, so it sits with the other view
                controls rather than in settings: it changes nothing about the
                conversation or the account, and it is the sort of thing you press
                mid-read and press back. Hidden below 721px, where the card is
                already the width of the screen and there is nothing to widen
                into — see the media query in agent.module.css. */}
                <button
                  type="button"
                  className={`${s.expand} ${expanded ? s.expandOn : ""}`}
                  onClick={toggleWide}
                  aria-pressed={expanded}
                  aria-label={
                    expanded
                      ? "Collapse the conversation"
                      : "Expand the conversation"
                  }
                  title={expanded ? "Compact view" : "Expanded view"}
                >
                  <svg
                    viewBox="0 0 16 16"
                    width="13"
                    height="13"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                    focusable="false"
                  >
                    {expanded ? (
                      /* Arrows pointing in: pressing this makes it smaller. */
                      <>
                        <path d="M9.5 6.5h4M9.5 6.5v-4M9.5 6.5 14 2" />
                        <path d="M6.5 9.5h-4M6.5 9.5v4M6.5 9.5 2 14" />
                      </>
                    ) : (
                      <>
                        <path d="M10 2.5h3.5V6M13.5 2.5 9.5 6.5" />
                        <path d="M6 13.5H2.5V10M2.5 13.5l4-4" />
                      </>
                    )}
                  </svg>
                </button>
                <span className={s.desktopTool}>
                  <ChartToggle className={chart.toggleRound} />
                </span>
                {/* Same log the swap card shows — a swap Luca signed for you is still
                your swap, so both surfaces read one history rather than each
                keeping its own. `.triggerRound` is TxHistory's own 30px variant,
                the same escape hatch ChartToggle offers above, because this
                header's controls are circles. */}
                <TxHistory className={hist.triggerRound} />
                <button
                  className={s.gear}
                  onClick={() => setSettingsOpen(true)}
                  aria-label="Agent settings"
                >
                  ⚙
                </button>
              </div>
              <button
                type="button"
                className={s.send}
                disabled={!busy && !input.trim()}
                onClick={() => (busy ? stop() : send(input))}
                title={busy ? "Stop this request" : "Send"}
                aria-label={busy ? "Stop this request" : "Send"}
              >
                <span aria-hidden="true">{busy ? "■" : "↑"}</span>
              </button>
            </div>
          </div>

          {/* The signature caveat belongs to whichever surface is asking for the
              signatures. While the plan sits unopened in the transcript that is
              this footnote, because the CTA above is the only thing offering to
              sign. Once the review panel takes the box it prints the same
              sentence itself (PlanReview.tsx:235), and both were rendering — the
              identical line twice, a few rows apart, on the one surface where a
              reader is being asked to trust what it says. */}
          {plan && panel.kind !== "plan" ? (
            <p className={s.foot}>
              Each step is a separate signature. Nothing runs until you approve
              it, and a failure stops the rest.
            </p>
          ) : (
            /* The trust claim that used to ride a header row of its own above the
               card. It belongs under the field anyway — it qualifies what sending
               does, and a footnote is a cheaper shape for that than a row. */
            <p className={`${s.foot} ${s.live}`}>
              <span className={s.dot} />
              You approve every transaction
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
