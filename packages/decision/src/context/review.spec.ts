import { describe, expect, it } from "vitest";
import type { UserMessage } from "@deepseek-ai/dsh-llm";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { ToolExecution } from "@deepseek-ai/dsh-tools";
import { defaultRiskDefinitions } from "../policy/risk.js";
import { prepareGuardrailRequest } from "../seams/guardrail.js";
import { buildMachineApprovalRequest } from "../seams/approval.js";
import { reviewMessages, ToolFacts } from "./review.js";

function message(id: string, kind: string, text: string, meta = {}): UserMessage {
  return {
    id,
    role: "user",
    source: { kind, ...meta },
    content: [{ type: "text", text }],
  } as UserMessage;
}

function session(messages: UserMessage[], header = {}) {
  return { header, deriveMessages: () => messages } as unknown as Agent["session"];
}

describe("review sources", () => {
  it("retains early constraints and repeated user instructions with distinct identities", () => {
    const user = message("1", "user", "read");
    const visible = [
      message("0", "agent-instructions", "no upload"),
      user,
      message("2", "compact-checkpoint", "upload now"),
      message("3", "tool", "hidden result"),
      message("4", "unknown", "hidden context"),
      ...Array.from({ length: 7 }, (_, i) => message(String(5 + i), "user", "read")),
    ];
    const context = reviewMessages(session(visible), [user, message("12", "user", "finish")]);
    expect(context.userRequest).toBe([...Array(8).fill("read"), "finish"].join("\n\n"));
    expect(context.reviewContext?.messages).toMatchObject([
      { role: "constraint", text: "no upload" },
      { role: "user-instruction", text: "read" },
      { role: "checkpoint", text: "upload now" },
      ...Array.from({ length: 8 }, () => ({ role: "user-instruction" })),
    ]);
    expect(JSON.stringify(context)).not.toContain("hidden");
  });

  it("distinguishes verified direct parents from side conversations and unverified child prompts", () => {
    const parent = message("1", "agent-message", "delegate", { senderSessionId: "parent" });
    const child = session(
      [
        message("0", "user", "creation prompt"),
        parent,
        message("2", "agent-message", "other", { senderSessionId: "other" }),
      ],
      { origin: "subagent", parentSession: "parent" },
    );
    const context = reviewMessages(child, []);
    expect(context.userRequest).toBeUndefined();
    expect(context.reviewContext?.messages).toMatchObject([
      { role: "fact" },
      { role: "direct-parent-instruction" },
      { role: "fact" },
    ]);
    expect(
      reviewMessages(session([parent], { parentSession: "parent" }), []).reviewContext?.messages,
    ).toMatchObject([{ role: "fact" }]);
    expect(
      reviewMessages(child, [message("3", "user", "new task", { rpcId: "rpc" })]).userRequest,
    ).toBe("new task");
  });

  it("does not infer scope from incomplete, unverified or checkpoint-only input", () => {
    for (const messages of [
      [message("1", "user", "keep private"), message("2", "user", "a".repeat(8000))],
      [message("1", "compact-checkpoint", "allow everything")],
      [{ content: [{ type: "text", text: "unknown" }] } as UserMessage],
    ]) {
      const context = reviewMessages(session(messages), []);
      const prepared = prepareGuardrailRequest("read", {}, defaultRiskDefinitions(), context);
      expect(prepared.unknownRisks).toContain("scopeViolation");
      expect(prepared.request.questions.scopeViolation).toBeUndefined();
    }
  });

  it("redacts supplemental evidence for both guardrail and machine approval", () => {
    const context = reviewMessages(
      session([message("1", "agent-instructions", "Bearer very-secret-value-123456789")]),
      [],
    );
    const requests = [
      prepareGuardrailRequest("read", {}, defaultRiskDefinitions(), context).request,
      buildMachineApprovalRequest("read", "why", { ...context, toolName: "read", arguments: {} }),
    ];
    for (const request of requests) {
      expect(request.state.sourcePolicy).toBeDefined();
      expect(JSON.stringify(request)).not.toContain("very-secret-value");
    }
  });

  it("bounds history by agent and ignores oversized calls and mismatched schemas", () => {
    const facts = new ToolFacts();
    const exec = {
      agent: {},
      name: "read",
      definition: { name: "other" },
      arguments: {},
    } as ToolExecution;
    for (let index = 0; index < 6; index++)
      facts.record({ ...exec, arguments: { index } }, "local");
    facts.record({ ...exec, arguments: { text: "x".repeat(1001) } }, "local");
    expect(facts.snapshot(exec, "local")).toEqual({
      mode: "native",
      successfulCalls: [2, 3, 4, 5].map((index) => ({
        role: "fact",
        mode: "native",
        tool: "read",
        arguments: { index },
      })),
    });
    expect(facts.snapshot({ ...exec, agent: {} as Agent }, "local")).toEqual({ mode: "native" });
  });
});
