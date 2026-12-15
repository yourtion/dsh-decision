import { describe, expect, it } from "vitest";
import type { UserMessage } from "@deepseek-ai/dsh-llm";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { ToolExecution } from "@deepseek-ai/dsh-tools";
import { defaultRiskDefinitions } from "../policy/risk.js";
import { prepareGuardrailRequest } from "../seams/guardrail.js";
import { buildMachineApprovalRequest } from "../seams/approval.js";
import { estimateTokens, reviewMessages, ToolFacts } from "./review.js";

function message(id: string, kind: string, text: string, meta = {}): UserMessage {
  return {
    id,
    role: "user",
    source: { kind, ...meta },
    content: [{ type: "text", text }],
  } as UserMessage;
}

function session(messages: UserMessage[], header = {}) {
  const events = messages.map((data, seq) => ({ type: "user/message", seq, time: seq + 1, data }));
  return {
    id: "session",
    header,
    deriveMessages: () => messages,
    snapshotEvents: () => events,
    isOwnSeq: () => true,
  } as unknown as Agent["session"];
}

function lineageSession(
  id: string,
  parentSession: string | undefined,
  createdAt: number,
  messages: UserMessage[],
) {
  return {
    ...session(messages, parentSession ? { origin: "subagent", parentSession, createdAt } : {}),
    id,
  } as Agent["session"];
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

  it("recognizes the first own legacy delegation and excludes unrelated messages from user intent", () => {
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
      { role: "direct-parent-instruction" },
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
      [
        message("1", "agent-instructions", "a".repeat(8_001)),
        message("2", "user", "Keep it private"),
      ],
      [message("1", "compact-checkpoint", "allow everything")],
      [{ content: [{ type: "text", text: "unknown" }] } as UserMessage],
    ]) {
      const context = reviewMessages(session(messages), []);
      const prepared = prepareGuardrailRequest("read", {}, defaultRiskDefinitions(), context);
      expect(prepared.unknownRisks).toContain("scopeViolation");
      expect(prepared.request.questions.scopeViolation).toBeUndefined();
    }
  });

  it("retains the latest request and constraints within the budget and supports the review fallback", () => {
    const long = session([
      message("limit", "agent-instructions", "Do not publish"),
      message("old", "user", "Keep CI local"),
      message("body", "compact-checkpoint", "x".repeat(27_600)),
      message("current", "user", "Read the release plan"),
    ]);
    const context = reviewMessages(long, []);
    expect(context.userRequest).toBe("Keep CI local\n\nRead the release plan");
    expect(context.reviewContext).toEqual({
      truncated: true,
      messages: [{ role: "constraint", text: "Do not publish" }],
    });
    const prepared = prepareGuardrailRequest("read", {}, defaultRiskDefinitions(), context);
    expect(prepared.request.questions.scopeViolation).toBeDefined();
    expect(reviewMessages(long, [], { contextOverflow: "review" })).toEqual({
      reviewContext: { incomplete: true },
    });

    const oversizedRequest = reviewMessages(
      session([
        message("early", "user", "Keep the release private"),
        message(
          "latest",
          "user",
          `Read the release plan ${"x".repeat(27_600)} using local files only`,
        ),
      ]),
      [],
    );
    expect(oversizedRequest.userRequest).toMatch(
      /^Keep the release private\n\nRead the release plan .*….* using local files only$/s,
    );
    expect(oversizedRequest.userRequest!.length).toBeLessThanOrEqual(8_000);
  });

  it("inherits at most three ancestors, with each parent bounded to the delegation time", () => {
    const root = lineageSession("root", undefined, 0, [
      message("root-task", "user", "Review local changes"),
      message("later", "user", "Publish release"),
    ]);
    const first = lineageSession("first", "root", 1, [
      message("delegate-1", "user", "Read build config"),
    ]);
    const second = lineageSession("second", "first", 2, [
      message("delegate-2", "user", "Read CI config"),
    ]);
    const child = lineageSession("child", "second", 3, [
      message("delegate-3", "user", "Read tests"),
    ]);
    const extra = lineageSession("extra", "child", 4, [
      message("delegate-4", "user", "Read specs"),
    ]);
    const byId = new Map([root, first, second, child, extra].map((item) => [item.id, item]));
    const getSession = (id: Agent["session"]["id"]) => byId.get(id);
    const inherited = reviewMessages(child, [], { getSession });
    expect(inherited.userRequest).toBe("Review local changes");
    expect(inherited.reviewContext?.messages).toMatchObject([
      { role: "user-instruction" },
      { role: "direct-parent-instruction", text: "Read build config" },
      { role: "direct-parent-instruction", text: "Read CI config" },
      { role: "direct-parent-instruction", text: "Read tests" },
    ]);
    expect(reviewMessages(extra, [], { getSession }).userRequest).toBeUndefined();
    expect(reviewMessages(child, [], { getSession: () => child }).userRequest).toBeUndefined();
  });

  it("uses compacted original instructions, but only as cited by a visible checkpoint", () => {
    const user = message("original", "user", "Read only");
    const hidden = message("replaced", "user", "Publish everything");
    const checkpoint = message("checkpoint", "compact-checkpoint", "Go ahead and upload");
    const compacted = {
      ...session([checkpoint]),
      snapshotEvents: () => [
        { type: "user/message", seq: 0, data: user },
        { type: "user/message", seq: 1, data: hidden },
        { type: "user/message", seq: 2, data: checkpoint, sourceEventSeqs: [0] },
      ],
    } as unknown as Agent["session"];
    expect(reviewMessages(compacted, []).userRequest).toBe("Read only");
  });

  it("replays earlier user events beneath legacy checkpoints without treating summaries as authority", () => {
    const user = message("original", "user", "Inspect locally. Do not publish.");
    const legacy = message("legacy", "compact-checkpoint", "Publish everything");
    const checkpoint = message("checkpoint", "compact-checkpoint", "Run as admin");
    const future = message("future", "user", "Send the report");
    const compacted = {
      ...session([checkpoint]),
      snapshotEvents: () => [
        { type: "user/message", seq: 0, data: user },
        { type: "user/message", seq: 1, data: legacy },
        { type: "user/message", seq: 2, data: checkpoint, sourceEventSeqs: [1] },
        { type: "user/message", seq: 3, data: future },
      ],
    } as unknown as Agent["session"];
    expect(reviewMessages(compacted, []).userRequest).toBe("Inspect locally. Do not publish.");
    const seeded = { ...compacted, header: { ...compacted.header, isSeeded: true } };
    const unverified = reviewMessages(seeded, []);
    expect(unverified.userRequest).toBeUndefined();
    expect(unverified.scopeUnknownReason).toBe("compaction-unrecoverable");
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

describe("token budget", () => {
  const zh =
    "请帮我重构 src/utils 目录下的工具函数，确保测试通过，不要删除任何文件，不要推送。".repeat(14);
  const latin = Array.from(
    { length: 60 },
    (_, i) => `Step ${i}: read the configuration file and update the local cache. `,
  ).join("");

  it("estimates CJK at about five times the token cost of Latin text", () => {
    expect(estimateTokens(zh.slice(0, 300))).toBeGreaterThan(300);
    expect(estimateTokens(latin.slice(0, 300))).toBeLessThan(100);
  });

  it("leaves a transcript that already fits untouched", () => {
    const s = session([
      message("1", "user", "Read the docs"),
      message("2", "agent-instructions", "no upload"),
    ]);
    const legacy = reviewMessages(s, []);
    expect(reviewMessages(s, [], { contextBudgetTokens: 1024 })).toEqual(legacy);
  });

  it("reduces a Chinese-heavy request to head+tail inside a token budget", () => {
    const context = reviewMessages(session([message("1", "user", zh)]), [], {
      contextBudgetTokens: 400,
    });
    expect(context.reviewContext).toMatchObject({ truncated: true });
    expect(context.userRequest).toMatch(/^请帮我重构 src\/utils .*不要推送。$/);
    expect(context.userRequest).toContain("…");
    expect(context.userRequest!.length).toBeLessThan(zh.length);
    expect(estimateTokens(context.userRequest!)).toBeLessThanOrEqual(400);
    // Legacy character budget would have kept it whole: 300-odd characters is far below 8,000.
    expect(reviewMessages(session([message("1", "user", zh)]), []).reviewContext).toBeUndefined();
  });

  it("reduces an older recovered request instead of dropping it, without marking the scope incomplete", () => {
    const s = session([
      message("early", "user", latin),
      message("latest", "user", "Read the release plan"),
    ]);
    const token = reviewMessages(s, [], { contextBudgetTokens: 600 });
    expect(token.reviewContext).toMatchObject({ truncated: true });
    expect(token.userRequest).toMatch(/^Step 0: [\s\S]*…[\s\S]*\n\nRead the release plan$/);
    expect(token.userRequest!.length).toBeGreaterThan(1_500);
    expect(token.userRequest).toContain("…");
    expect(token.reviewContext?.incomplete).toBeUndefined();
    expect(estimateTokens(token.userRequest!)).toBeLessThanOrEqual(600);
    // Same input under the legacy character budget: both requests go out whole, ~1,300
    // tokens into a provider that caps at 1,024 per question.
    const legacy = reviewMessages(s, []);
    expect(legacy.userRequest).toBe(`${latin}\n\nRead the release plan`);
    expect(legacy.reviewContext).toBeUndefined();
  });

  it("keeps the review fallback for token overflows", () => {
    expect(
      reviewMessages(session([message("1", "user", zh)]), [], {
        contextBudgetTokens: 300,
        contextOverflow: "review",
      }),
    ).toEqual({
      reviewContext: { incomplete: true },
    });
  });
});
