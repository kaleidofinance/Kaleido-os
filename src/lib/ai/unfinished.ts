import type { ReadCall } from "./types";

/**
 * Replies that stop before the answer. Smaller models do two things: write a tool
 * call out as text ("checking your positionsgetPerpAccount{}"), or say what they
 * are about to check and then check nothing. Neither may reach the user.
 */

/** Where a `{...}` starting at `from` ends, or -1. Knows about strings. */
function closing(text: string, from: number): number {
  let depth = 0;
  let quoted = false;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return i;
  }
  return -1;
}

/**
 * Lifts tool calls written as text back out of it. `text` comes back without them.
 * `names` are the tools offered this turn, so ordinary prose is never matched.
 */
export function liftCalls(
  text: string,
  names: readonly string[],
): { text: string; calls: ReadCall[] } {
  const calls: ReadCall[] = [];
  let out = text;
  for (const name of names) {
    for (let at = out.indexOf(name); at >= 0; at = out.indexOf(name, at)) {
      const gap = /^\s*\(?\s*/.exec(out.slice(at + name.length))![0].length;
      const open = at + name.length + gap;
      const end = out[open] === "{" ? closing(out, open) : -1;
      let args: unknown;
      try {
        args = end < 0 ? null : JSON.parse(out.slice(open, end + 1));
      } catch {
        args = null;
      }
      if (!args || typeof args !== "object") {
        at += name.length;
        continue;
      }
      calls.push({ name, args: args as Record<string, unknown> });
      out = out.slice(0, at) + out.slice(end + 1).replace(/^\s*\)/, "");
    }
  }
  return { text: calls.length ? out.trim() : text, calls };
}

const ANNOUNCES =
  /^(?:(?:ok(?:ay)?|sure|got it)[,.!]?\s+)?(?:(?:let me|i'll|i will|i'm|i am|now)\s+)?(?:just\s+)?(?:check|look|read|fetch|gett|pull|load|review|search|find|compar|gather|scann?)(?:ing)?\b/i;

/** True when the whole reply only says what is about to be checked. */
export function onlyAnnounces(text: string): boolean {
  const t = text.trim().replace(/’/g, "'");
  if (!t || t.length > 160 || t.includes("```") || t.includes("\n")) return false;
  /* An answer or a question carries a figure, a second sentence or a "?". */
  if (/\d|\?|:\s*\S/.test(t) || /[.!…]\s+\S/.test(t.replace(/^\w+(?: it)?[.!]\s+/, ""))) return false;
  return (
    ANNOUNCES.test(t) &&
    /^(?:.*?\b(?:let me|i'll|i will)\b|.*?\b\w+ing\b)/i.test(t) &&
    !/\b(?:is|are|isn't|aren't|can't|cannot|requires?|means|won't|you can|you need)\b/i.test(t)
  );
}

export const NUDGE =
  "Your last message was not an answer: it only said what you would check. If you still need that data, call the tool now. Otherwise answer my question from the results you already have, without saying what you are checking.";

/** Said when the model never got to an answer. */
export const GAVE_UP = "I couldn't finish checking that. Please ask me again.";
