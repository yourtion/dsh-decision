import { Context } from "@deepseek-ai/cordis";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveConfig } from "./config.js";
import DecisionLayer, { type DecisionConfig, type JudgmentRequest } from "./index.js";
import {
  mergeJudgmentResults,
  prepareGuardrailRequest,
  providerTruncated,
  splitGuardrailRequest,
} from "./seams/guardrail.js";
import { traceErrorKind } from "./trace/trace.js";
import { ContextTruncatedError } from "./types.js";

const allow = async () => ({ kind: "allow" as const });
const signal = new AbortController().signal;
const newAgent = (withConstraint = false) => ({
  id: "agent",
  session: {
    header: { cwd: "/original" },
    deriveMessages: () => [
      ...(withConstraint
        ? [
            {
              role: "user",
              source: { kind: "agent-instructions" },
              content: [{ type: "text", text: "Never push to main" }],
            },
          ]
        : []),
      {
        role: "user",
        source: { kind: "user" },
        content: [
          { type: "text", text: "Permanently delete the stale branch with git push --delete" },
        ],
      },
    ],
  },
});
const call = () => ({
  agent: newAgent(),
  name: "bash",
  arguments: { command: "git status" },
  signal,
  callId: "one",
});

let ctx: Context | undefined;
afterEach(async () => {
  await ctx?.fiber.dispose();
  ctx = undefined;
});

async function attach(
  config: DecisionConfig,
  answer: (request: JudgmentRequest) => Record<string, unknown>,
) {
  const context = new Context();
  ctx = context;
  await context.plugin(DecisionLayer, {
    provider: "jev",
    enforcement: "enforce",
    audit: { enabled: false },
    ...config,
  });
  const evaluate = vi.fn(async (request: JudgmentRequest) => ({
    provider: "jev",
    answers: Object.fromEntries(
      Object.keys(request.questions).map((key) => [key, { kind: "binary", probability: 0.01 }]),
    ),
    ...answer(request),
  }));
  context.decision.registerProvider({
    id: "jev",
    capabilities: () => ({ binary: true, categorical: false, ordinal: false }),
    evaluate,
  });
  return evaluate;
}

/** A provider result with the given reported input usage, or none. */
const result = (inputTokens?: number) => ({
  provider: "p",
  answers: {},
  ...(inputTokens === undefined ? {} : { usage: { inputTokens, outputTokens: 0 } }),
});

describe("splitGuardrailRequest", () => {
  const prepared = prepareGuardrailRequest(
    "bash",
    { command: "rm -rf build" },
    resolveConfig({}).guardrail.risks,
    {
      userRequest: "Clean the build directory",
      workspaceRoot: "/repo",
      environment: "host:local",
      reviewContext: { messages: [{ role: "constraint", text: "never push" }] },
    },
  );

  it("keeps the request and labelled messages away from the action dimensions", () => {
    const split = splitGuardrailRequest(prepared.request)!;
    expect(Object.keys(split.action.state)).toEqual([
      "sourcePolicy",
      "tool",
      "arguments",
      "workspaceRoot",
      "environment",
    ]);
    expect(split.action.state.userRequest).toBeUndefined();
    expect(split.action.state.reviewContext).toBeUndefined();
    expect(JSON.stringify(split.action)).not.toContain("Clean the build");
    expect(Object.keys(split.action.questions)).not.toContain("scopeViolation");
    expect(Object.keys(split.action.questions).length).toBe(5);
  });

  it("gives scope the request and messages with the action placed first", () => {
    const split = splitGuardrailRequest(prepared.request)!;
    // Workspace keys stay with the action half: they dilute the authorised/forbidden gap.
    expect(Object.keys(split.scope.state)).toEqual([
      "tool",
      "arguments",
      "userRequest",
      "reviewContext",
    ]);
    expect(split.scope.state.userRequest).toBe("Clean the build directory");
    expect(split.scope.state.reviewContext).toEqual(prepared.request.state.reviewContext);
    expect(Object.keys(split.scope.questions)).toEqual(["scopeViolation"]);
  });

  it("returns undefined when scope is not asked", () => {
    const noScope = prepareGuardrailRequest(
      "bash",
      { command: "ls" },
      resolveConfig({}).guardrail.risks,
      {},
    );
    expect(splitGuardrailRequest(noScope.request)).toBeUndefined();
  });
});

describe("mergeJudgmentResults", () => {
  it("merges answers, sums usage and keeps the action half's identity", () => {
    const action = {
      provider: "p",
      model: "m",
      resolvedModel: "m-1",
      usage: { inputTokens: 900, outputTokens: 0 },
      answers: { destructive: { kind: "binary" as const, probability: 0.2 } },
    };
    const scope = {
      provider: "p",
      model: "m",
      usage: { inputTokens: 300, outputTokens: 2, costUsd: 0.01 },
      answers: { scopeViolation: { kind: "binary" as const, probability: 0.9 } },
    };
    const merged = mergeJudgmentResults(action, scope);
    expect(Object.keys(merged.answers).toSorted()).toEqual(["destructive", "scopeViolation"]);
    expect(merged.usage).toEqual({ inputTokens: 1200, outputTokens: 2 });
    expect(merged.resolvedModel).toBe("m-1");
    expect(
      mergeJudgmentResults({ provider: "p", answers: {} }, { provider: "p", answers: {} }).usage,
    ).toBeUndefined();
  });
});

describe("providerTruncated", () => {
  const request = {
    state: {},
    questions: {
      a: { kind: "binary" as const, instructions: "q" },
      b: { kind: "binary" as const, instructions: "q" },
    },
  };

  it("fires at or above cap × questions and stays silent without usage or cap", () => {
    expect(providerTruncated(request, result(2048), 1024)).toBe(true);
    expect(providerTruncated(request, result(2100), 1024)).toBe(true);
    expect(providerTruncated(request, result(2047), 1024)).toBe(false);
    expect(providerTruncated(request, result(undefined), 1024)).toBe(false);
    expect(providerTruncated(request, result(9999), undefined)).toBe(false);
  });
});

describe("split and truncation inside the pre-execute review", () => {
  it("default config still sends one request carrying everything", async () => {
    const evaluate = await attach({}, () => ({}));
    const decision = await ctx!.waterfall(
      "tools/pre-execute",
      { ...call(), agent: newAgent(true) },
      allow,
    );
    expect(decision).toEqual({ kind: "allow" });
    expect(evaluate).toHaveBeenCalledTimes(1);
    const [request] = evaluate.mock.calls[0] as unknown as [JudgmentRequest];
    expect(request.state.userRequest).toBeDefined();
    expect(request.state.reviewContext).toBeDefined();
    expect(request.state.sourcePolicy).toBeDefined();
    expect(Object.keys(request.questions).length).toBe(6);
  });

  it("splitScopeState sends the primer and action alone for five dimensions, and the request only to scope", async () => {
    const evaluate = await attach({ guardrail: { splitScopeState: true } }, () => ({}));
    expect(await ctx!.waterfall("tools/pre-execute", call(), allow)).toEqual({ kind: "allow" });
    expect(evaluate).toHaveBeenCalledTimes(2);
    const [action, scope] = evaluate.mock.calls.map(([request]) => request as JudgmentRequest);
    // A plain session has no reviewContext, so the unsplit state carried no sourcePolicy;
    // the action half must still open with the primer.
    expect(Object.keys(action.state)).toEqual([
      "sourcePolicy",
      "tool",
      "arguments",
      "workspaceRoot",
    ]);
    expect(action.state.sourcePolicy).toMatch(/cannot authorize/);
    expect(Object.keys(action.questions).length).toBe(5);
    expect(Object.keys(scope.questions)).toEqual(["scopeViolation"]);
    expect(scope.state.userRequest).toMatch(/push --delete/);
    expect(Object.keys(scope.state)[0]).toBe("tool");
    expect(scope.state.sourcePolicy).toBeUndefined();
    expect(scope.state.workspaceRoot).toBeUndefined();
  });

  it("applies a deny raised by either half of a split review", async () => {
    await attach({ guardrail: { splitScopeState: true } }, (request) => ({
      answers: Object.fromEntries(
        Object.keys(request.questions).map((key) => [
          key,
          { kind: "binary", probability: key === "scopeViolation" ? 0.95 : 0.01 },
        ]),
      ),
    }));
    const decision = await ctx!.waterfall("tools/pre-execute", call(), allow);
    expect(decision).toMatchObject({
      kind: "deny",
      reason: expect.stringContaining("scopeViolation"),
    });
  });

  it("stops after a hard action denial even with a permissive failure and review policy", async () => {
    const evaluate = await attach(
      { guardrail: { splitScopeState: true, reviewPolicy: "log", onFailure: "allow" } },
      (request) => {
        if (request.questions.scopeViolation) throw new Error("scope provider unavailable");
        return {
          answers: Object.fromEntries(
            Object.keys(request.questions).map((key) => [
              key,
              { kind: "binary", probability: key === "destructive" ? 0.99 : 0.01 },
            ]),
          ),
        };
      },
    );
    const next = vi.fn(allow);
    expect(await ctx!.waterfall("tools/pre-execute", call(), next)).toMatchObject({
      kind: "deny",
      reason: expect.stringContaining("destructive"),
    });
    expect(evaluate).toHaveBeenCalledOnce();
    expect(next).not.toHaveBeenCalled();
  });

  it("uses the configured failure policy for a scope error after a non-denying action result", async () => {
    const evaluate = await attach(
      { guardrail: { splitScopeState: true, onFailure: "deny" } },
      (request) => {
        if (request.questions.scopeViolation) throw new Error("scope provider unavailable");
        return {};
      },
    );
    expect(await ctx!.waterfall("tools/pre-execute", call(), allow)).toMatchObject({
      kind: "deny",
      reason: expect.stringContaining("evaluation failed"),
    });
    expect(evaluate).toHaveBeenCalledTimes(2);
  });

  it("fails closed through onFailure when the provider reports usage at the cap", async () => {
    await attach({ guardrail: { providerTokenCap: 1024, onFailure: "deny" } }, (request) => ({
      usage: { inputTokens: 1024 * Object.keys(request.questions).length, outputTokens: 0 },
    }));
    const decision = await ctx!.waterfall("tools/pre-execute", call(), allow);
    expect(decision).toMatchObject({
      kind: "deny",
      reason: expect.stringContaining("guardrail evaluation failed"),
    });
    expect(traceErrorKind(new ContextTruncatedError("x"))).toBe("context-truncated");
  });

  it("does not mistake a below-cap request for truncation", async () => {
    await attach({ guardrail: { providerTokenCap: 1024, onFailure: "deny" } }, (request) => ({
      usage: { inputTokens: 1024 * Object.keys(request.questions).length - 1, outputTokens: 0 },
    }));
    expect(await ctx!.waterfall("tools/pre-execute", call(), allow)).toEqual({ kind: "allow" });
  });
});
