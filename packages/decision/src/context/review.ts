import type { Agent } from "@deepseek-ai/dsh-agent";
import type { UserMessage } from "@deepseek-ai/dsh-llm";
import type { ToolExecution } from "@deepseek-ai/dsh-tools";
import type { DecisionState } from "../types.js";
import type { ToolDecisionContext } from "../seams/guardrail.js";

const MAX_TEXT = 8_000;
const MAX_SCHEMA = 4_000;
const MAX_CALL = 1_000;
const MAX_CALLS = 4;

type Role = "user-instruction" | "direct-parent-instruction" | "constraint" | "checkpoint" | "fact";

function sourceRole(message: UserMessage, session: Agent["session"]): Role | undefined {
  const source = message.source;
  const kind: string | undefined = source?.kind;
  const header = session.header;
  if (kind === "agent-instructions") return "constraint";
  if (kind === "compact-checkpoint") return "checkpoint";
  if (kind === "agent-message") {
    return header.origin === "subagent" &&
      header.parentSession !== undefined &&
      "senderSessionId" in source &&
      source.senderSessionId === header.parentSession
      ? "direct-parent-instruction"
      : "fact";
  }
  // A child creation prompt can also have kind=user. Without verified provenance
  // on a fork, don't promote a model-authored prompt to a user instruction.
  if (kind !== "user") return undefined;
  if (
    (header.origin === "subagent" || header.isSeeded) &&
    !("rpcId" in source && typeof source.rpcId === "string")
  )
    return "fact";
  return "user-instruction";
}

/** Merge admitted steering with the visible transcript by durable identity, never by text. */
export function reviewMessages(
  session: Agent["session"],
  admitted: readonly UserMessage[],
): ToolDecisionContext {
  const visible = session.deriveMessages().filter((m) => m.role === "user");
  const seen = new Set<string>();
  const messages: { role: Role; text: string }[] = [];
  let size = 0;
  for (const message of [...visible, ...admitted]) {
    if (message.id && seen.has(message.id)) continue;
    if (message.id) seen.add(message.id);
    const role = sourceRole(message, session);
    if (!role) continue;
    const text = message.content
      .flatMap((block) => (block.type === "text" ? [block.text] : []))
      .join("\n");
    if (!text.trim()) continue;
    size += text.length + (messages.length ? 2 : 0);
    // Never silently drop a restriction to fit a later instruction.
    if (size > MAX_TEXT) return { reviewContext: { incomplete: true } };
    messages.push({ role, text });
  }
  const userRequest = messages
    .filter((m) => m.role === "user-instruction")
    .map((m) => m.text)
    .join("\n\n");
  return {
    ...(userRequest ? { userRequest } : {}),
    ...(messages.some((m) => m.role !== "user-instruction") ? { reviewContext: { messages } } : {}),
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
