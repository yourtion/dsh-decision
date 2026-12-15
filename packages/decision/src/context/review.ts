import type { Agent } from "@deepseek-ai/dsh-agent";
import type { UserMessage } from "@deepseek-ai/dsh-llm";
import type { ToolExecution } from "@deepseek-ai/dsh-tools";
import type { DecisionState } from "../types.js";
import type { ToolDecisionContext } from "../seams/guardrail.js";

const MAX_TEXT = 8_000;
const MAX_PARENT_HOPS = 3;
const MAX_SCHEMA = 4_000;
const MAX_CALL = 1_000;
const MAX_CALLS = 4;

type Role = "user-instruction" | "direct-parent-instruction" | "constraint" | "checkpoint" | "fact";
type Session = Agent["session"];
type ReviewMessage = { readonly role: Role; readonly text: string };
type ReviewOptions = {
  readonly getSession?: (id: Session["id"]) => Session | undefined;
  readonly contextOverflow?: "truncate" | "review";
  /**
   * Budget the transcript in estimated tokens instead of characters. Providers cap
   * context per question (sys1rust: 1024) and CJK text costs about five times more
   * tokens per character than Latin, so a character budget cannot protect them.
   */
  readonly contextBudgetTokens?: number;
};

/**
 * Rough token count calibrated against a ModernBERT tokenizer (CJK ≈ 1.5 tokens per
 * character, everything else ≈ 0.3). Only used to keep the transcript inside a
 * provider's context cap; never reported as usage.
 */
export function estimateTokens(text: string): number {
  let cjk = 0;
  for (const ch of text)
    if (/[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/.test(ch)) cjk += 1;
  return Math.ceil(cjk * 1.5 + (text.length - cjk) * 0.3);
}

/** Longest head+tail form of `text` that fits `budget` under `measure`. */
function fitHeadTail(text: string, budget: number, measure: (text: string) => number): string {
  if (measure(text) <= budget) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const keep = Math.ceil((low + high) / 2);
    const head = Math.ceil(keep / 2);
    const candidate = `${text.slice(0, head)}…${text.slice(-(keep - head))}`;
    if (measure(candidate) <= budget) low = keep;
    else high = keep - 1;
  }
  if (low < 4) return "";
  const head = Math.ceil(low / 2);
  return `${text.slice(0, head)}…${text.slice(-(low - head))}`;
}

function sourceRole(
  message: UserMessage,
  session: Session,
  firstOwnInput?: UserMessage,
): Role | undefined {
  const source = message.source;
  const kind: string | undefined = source?.kind;
  const header = session.header;
  if (kind === "agent-instructions") return "constraint";
  if (kind === "compact-checkpoint") return "checkpoint";
  if (kind === "agent-message") {
    return header.origin === "subagent" &&
      header.parentSession !== undefined &&
      "senderSessionId" in source &&
      source.senderSessionId === header.parentSession &&
      (!("form" in source) || source.form === "relay")
      ? "direct-parent-instruction"
      : "fact";
  }
  if (kind !== "user") return undefined;
  if (
    (header.origin === "subagent" || header.isSeeded) &&
    !("rpcId" in source && typeof source.rpcId === "string")
  ) {
    // Older hosts persisted the first child task as an ordinary user message.
    return header.origin === "subagent" &&
      header.parentSession !== undefined &&
      (message === firstOwnInput || (message.id !== undefined && message.id === firstOwnInput?.id))
      ? "direct-parent-instruction"
      : "fact";
  }
  return "user-instruction";
}

function reviewTranscript(session: Session, admitted: readonly UserMessage[], before?: number) {
  const visible = session.deriveMessages().filter((message) => message.role === "user");
  const events =
    session.header.origin === "subagent" ||
    before !== undefined ||
    visible.some((message) => isCheckpoint(message))
      ? (session.snapshotEvents?.().filter((event) => event.type === "user/message") ?? [])
      : [];
  const firstOwnInput =
    session.header.origin === "subagent"
      ? events.find((event) => {
          const kind: string | undefined = event.data.source?.kind;
          return session.isOwnSeq?.(event.seq) && (kind === "user" || kind === "agent-message");
        })?.data
      : undefined;
  const byId = new Map(events.map((event) => [event.data.id, event]));
  const bySeq = new Map(events.map((event) => [event.seq, event]));
  const loggedUserInputs = events.filter((event) => event.data.source?.kind === "user");
  let compacted = false;
  const recovered = visible.flatMap((message) => {
    if (!isCheckpoint(message)) return message;
    const checkpoint =
      message.id === undefined
        ? events.find((event) => event.data === message)
        : byId.get(message.id);
    if (before === undefined || checkpoint === undefined || checkpoint.time <= before)
      compacted = true;
    // Compaction cites the original messages. Recover their provenance from
    // the host's log instead of treating the generated summary as authority.
    const seqs = [...(checkpoint?.sourceEventSeqs ?? [])];
    const seen = new Set(seqs);
    let legacyCutoff = seqs.length === 0 ? checkpoint?.seq : undefined;
    for (const seq of seqs) {
      const event = bySeq.get(seq);
      if (!event || !isCheckpoint(event.data)) continue;
      if (
        !event.sourceEventSeqs?.length &&
        (legacyCutoff === undefined || event.seq > legacyCutoff)
      ) {
        legacyCutoff = event.seq;
      }
      for (const previous of event.sourceEventSeqs ?? []) {
        if (seen.has(previous)) continue;
        seen.add(previous);
        seqs.push(previous);
      }
    }
    // Older hosts could persist a checkpoint without citations. Its original
    // user events still pass the same source and fork checks as live input.
    if (legacyCutoff !== undefined) {
      for (const event of loggedUserInputs) {
        if (event.seq < legacyCutoff) seen.add(event.seq);
      }
    }
    return [
      ...[...seen].toSorted((a, b) => a - b).flatMap((seq) => bySeq.get(seq)?.data ?? []),
      message,
    ];
  });
  if (before === undefined)
    return { candidates: [...recovered, ...admitted], firstOwnInput, compacted };

  // A later parent turn can be about an unrelated task. Only inherit messages
  // visible now that were already recorded when this delegation was created.
  const inherited = new Set(
    events.filter((event) => event.time <= before).map((event) => event.data.id),
  );
  return {
    candidates: recovered.filter(
      (message) => message.id !== undefined && inherited.has(message.id),
    ),
    firstOwnInput,
    compacted,
  };
}

function isCheckpoint(message: UserMessage): boolean {
  const kind: string | undefined = message.source?.kind;
  return kind === "compact-checkpoint";
}

/**
 * Layered budget: the latest request, then constraints and parent instructions, then
 * everything else newest first. In token mode an older request that no longer fits
 * whole is reduced to head+tail instead of dropped, so a recovered compaction
 * original keeps its opening task statement and its closing restrictions.
 */
function truncateMessages(
  messages: readonly ReviewMessage[],
  measure: (text: string) => number,
  limit: number,
  reduceOlder: boolean,
) {
  const latest = messages.findLast((message) => message.role === "user-instruction");
  const required = messages.filter(
    (message) => message.role === "constraint" || message.role === "direct-parent-instruction",
  );
  const requiredSet = new Set(required);
  const size = (message: ReviewMessage) => measure(message.text) + 2;
  const reserve = Math.min(
    limit / 2,
    required.reduce((total, message) => total + size(message), 0),
  );
  const rest = messages
    .toReversed()
    .filter((message) => message !== latest && !requiredSet.has(message));
  const previousRequest = rest.find((message) => message.role === "user-instruction");
  // Legacy: 8,000 / 8 = 1,000 characters, unchanged. Token mode scales the same share.
  const previousReserve = previousRequest ? Math.min(limit / 8, size(previousRequest)) : 0;
  const priority = [...(latest ? [latest] : []), ...required.toReversed(), ...rest];
  const kept = new Map<ReviewMessage, ReviewMessage>();
  let remaining = limit;
  let incomplete = false;
  for (const message of priority) {
    const separator = kept.size ? 2 : 0;
    const budget =
      message === latest ? remaining - reserve - previousReserve : remaining - separator;
    if (measure(message.text) <= budget) {
      kept.set(message, message);
      remaining -= measure(message.text) + separator;
    } else if (
      (message === latest || (reduceOlder && message.role === "user-instruction")) &&
      budget > 3
    ) {
      const reduced = fitHeadTail(message.text, budget, measure);
      if (!reduced) continue;
      kept.set(message, { ...message, text: reduced });
      remaining -= budget;
    } else if (requiredSet.has(message)) {
      incomplete = true;
    }
  }
  return { messages: messages.flatMap((message) => kept.get(message) ?? []), incomplete };
}

const measureChars = (text: string) => text.length;
/** Legacy character budget: 8,000 characters, newest-first drop, only the latest request reduced. */
const truncateByChars = (messages: readonly ReviewMessage[]) =>
  truncateMessages(messages, measureChars, MAX_TEXT, false);

/** Merge admitted steering and verified ancestry by durable identity, never by text. */
export function reviewMessages(
  session: Session,
  admitted: readonly UserMessage[],
  options: ReviewOptions = {},
): ToolDecisionContext {
  const lineage: { session: Session; before?: number }[] = [{ session }];
  const visited = new Set([session.id]);
  for (let child = session; lineage.length <= MAX_PARENT_HOPS;) {
    const { origin, parentSession, createdAt } = child.header;
    if (
      origin !== "subagent" ||
      parentSession === undefined ||
      !Number.isFinite(createdAt) ||
      visited.has(parentSession)
    )
      break;
    const parent = options.getSession?.(parentSession);
    if (!parent || parent.id !== parentSession) break;
    visited.add(parent.id);
    lineage.unshift({ session: parent, before: createdAt });
    child = parent;
  }

  const seen = new Set<string>();
  let messages: ReviewMessage[] = [];
  let size = 0;
  const budgetTokens = options.contextBudgetTokens;
  const measure = budgetTokens === undefined ? measureChars : estimateTokens;
  const limit = budgetTokens ?? MAX_TEXT;
  let compacted = false;
  for (const source of lineage) {
    const current = source.session === session;
    const transcript = reviewTranscript(source.session, current ? admitted : [], source.before);
    compacted ||= transcript.compacted;
    for (const message of transcript.candidates) {
      if (message.id && seen.has(message.id)) continue;
      const role = sourceRole(message, source.session, transcript.firstOwnInput);
      if (!role || (!current && (role === "fact" || role === "checkpoint"))) continue;
      const text = message.content
        .flatMap((block) => (block.type === "text" ? [block.text] : []))
        .join("\n");
      if (!text.trim()) continue;
      if (message.id) seen.add(message.id);
      size += measure(text) + (messages.length ? 2 : 0);
      messages.push({ role, text });
    }
  }
  const truncated = size > limit;
  const compactionLoss =
    compacted && !messages.some((message) => message.role === "user-instruction");
  const diagnostic = compactionLoss
    ? { scopeUnknownReason: "compaction-unrecoverable" as const }
    : {};
  let incomplete = false;
  if (truncated) {
    if (options.contextOverflow === "review")
      return { ...diagnostic, reviewContext: { incomplete: true } };
    ({ messages, incomplete } =
      budgetTokens === undefined
        ? truncateByChars(messages)
        : truncateMessages(messages, estimateTokens, budgetTokens, true));
  }
  const userMessages = messages.filter((m) => m.role === "user-instruction").map((m) => m.text);
  const userRequest = userMessages.join("\n\n");
  const contextMessages = truncated
    ? messages.filter((m) => m.role !== "user-instruction")
    : messages;
  return {
    ...(userRequest ? { userRequest } : {}),
    ...diagnostic,
    ...(truncated || messages.some((m) => m.role !== "user-instruction")
      ? {
          reviewContext: {
            messages: contextMessages,
            ...(truncated ? { truncated: true } : {}),
            ...(incomplete ? { incomplete: true } : {}),
          },
        }
      : {}),
  };
}

/** Optional facts are scoped to this live agent. Never retain tool results or executable definitions. */
export class ToolFacts {
  readonly #calls = new WeakMap<Agent, { target: string; calls: DecisionState[] }>();

  record(exec: ToolExecution, target: string): void {
    if (!exec.agent) return;
    const call = {
      role: "fact",
      mode: exec.parent ? "ptc-inner" : "native",
      tool: exec.name,
      arguments: exec.arguments as DecisionState,
    };
    if (JSON.stringify(call).length > MAX_CALL) return;
    const recent = this.#calls.get(exec.agent);
    const calls = recent?.target === target ? recent.calls : [];
    this.#calls.set(exec.agent, { target, calls: [...calls, call].slice(-MAX_CALLS) });
  }

  clear(agent: Agent): void {
    this.#calls.delete(agent);
  }

  snapshot(exec: ToolExecution, target: string | undefined): Record<string, DecisionState> {
    const facts: Record<string, DecisionState> = { mode: exec.parent ? "ptc-inner" : "native" };
    const schema = exec.parent ? exec.schema : exec.definition;
    if (schema && schema.name === exec.name) {
      const toolSchema = {
        role: "fact",
        description: schema.description,
        parameters: schema.parameters as DecisionState,
      };
      if (JSON.stringify(toolSchema).length <= MAX_SCHEMA) facts.toolSchema = toolSchema;
    }
    const history = exec.agent && this.#calls.get(exec.agent);
    if (history && history.target === target) facts.successfulCalls = history.calls;
    return facts;
  }
}
