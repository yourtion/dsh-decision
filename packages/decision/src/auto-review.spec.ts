import { Context } from "@deepseek-ai/cordis";
import * as autoReview from "@deepseek-ai/dsh-experimental-auto-review";
import { PermissionPresetService } from "@deepseek-ai/dsh-permission-presets";
import { afterEach, describe, expect, it, vi } from "vitest";
import DecisionLayer, { type DecisionConfig, type JudgmentRequest } from "./index.js";

const allow = async () => ({ kind: "allow" as const });
const signal = new AbortController().signal;
const newAgent = () => ({
  id: "agent",
  session: {
    header: { cwd: "/original" },
    deriveMessages: () => [
      { role: "user", source: { kind: "user" }, content: [{ type: "text", text: "Read docs" }] },
    ],
  },
});
function call() {
  return { agent: newAgent(), name: "read", arguments: { path: "docs" }, signal, callId: "one" };
}

let ctx: Context;
afterEach(async () => {
  await ctx.fiber.dispose();
});

async function install(config: DecisionConfig, risk = 0.5) {
  ctx = new Context();
  return attach(config, risk);
}

async function attach(config: DecisionConfig, risk: number) {
  await ctx.plugin(DecisionLayer, {
    provider: "jev",
    enforcement: "enforce",
    audit: { enabled: false },
    ...config,
  });
  const evaluate = vi.fn(async (request: JudgmentRequest) => ({
    provider: "jev",
    answers: Object.fromEntries(
      Object.keys(request.questions).map((key) => [
        key,
        { kind: "binary", probability: key === "destructive" ? risk : 0.01 },
      ]),
    ),
  }));
  ctx.decision.registerProvider({
    id: "jev",
    capabilities: () => ({ binary: true, categorical: false, ordinal: false }),
    evaluate,
  });
  return evaluate;
}

describe("pre-execute composition", () => {
  it.each([
    { kind: "deny", reason: "downstream denial" },
    { kind: "cancel" },
    { kind: "ask", reason: "native", displayReason: { en: "Confirm", zh: "确认" } },
  ])("preserves downstream $kind on both review and provider failure", async (decision) => {
    const evaluate = await install({ guardrail: { onFailure: "ask" } });
    const next = vi.fn(async () => decision);
    expect(await ctx.waterfall("tools/pre-execute", call(), next)).toEqual(decision);
    evaluate.mockRejectedValueOnce(new Error("unavailable"));
    expect(await ctx.waterfall("tools/pre-execute", call(), next)).toEqual(decision);
    expect(next).toHaveBeenCalledTimes(2);
  });

  it("keeps overlapping asks human-only even when the downstream reason wins", async () => {
    const evaluate = await install({ permission: "machine" });
    const exec = call();
    const ask = await ctx.waterfall("tools/pre-execute", exec, async () => ({
      kind: "ask",
      reason: "native",
    }));
    const answer = await ctx.waterfall(
      "approval/request",
      {
        agent: exec.agent,
        callId: exec.callId,
        toolName: exec.name,
        reason: ask.reason,
        signal,
      },
      async () => "rejected",
    );
    expect(answer).toBe("rejected");
    expect(evaluate).toHaveBeenCalledTimes(1);
  });

  it("propagates downstream errors once without applying provider failure policy", async () => {
    await install({ guardrail: { onFailure: "allow" } });
    const next = vi.fn(async () => {
      throw new Error("native failure");
    });
    await expect(ctx.waterfall("tools/pre-execute", call(), next)).rejects.toThrow(
      "native failure",
    );
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("cancels a review aborted during downstream evaluation", async () => {
    await install({});
    const controller = new AbortController();
    expect(
      await ctx.waterfall(
        "tools/pre-execute",
        { ...call(), signal: controller.signal },
        async () => {
          controller.abort();
          return allow();
        },
      ),
    ).toEqual({ kind: "cancel" });
  });

  it("skips Auto-only calls when no preset service exists", async () => {
    const evaluate = await install({ guardrail: { autoOnly: true } });
    expect(await ctx.waterfall("tools/pre-execute", call(), allow)).toEqual({ kind: "allow" });
    expect(evaluate).not.toHaveBeenCalled();
  });

  it("keeps native behavior on shadow context failures and never sends schema by default", async () => {
    const evaluate = await install({ enforcement: "shadow" });
    const exec = {
      ...call(),
      definition: { name: "read", description: "not for export", parameters: {} },
    };
    await ctx.waterfall("tools/pre-execute", exec, allow);
    expect(JSON.stringify(evaluate.mock.calls[0][0].state)).not.toContain("not for export");
    ctx.provide("workingDirectory", {
      get: () => {
        throw new Error("missing projection");
      },
    });
    expect(await ctx.waterfall("tools/pre-execute", call(), allow)).toEqual({ kind: "allow" });
    expect(evaluate).toHaveBeenCalledTimes(1);
  });

  it("keeps a hard denial final", async () => {
    await install({}, 0.98);
    const next = vi.fn(allow);
    expect((await ctx.waterfall("tools/pre-execute", call(), next)).kind).toBe("deny");
    expect(next).not.toHaveBeenCalled();
  });

  it("includes a bounded, redacted tool summary in policy and failure reasons", async () => {
    const evaluate = await install(
      { privacy: { outbound: "raw" }, guardrail: { onFailure: "ask" } },
      0.98,
    );
    const secret = "ghp_" + "a".repeat(36);
    const exec = {
      ...call(),
      arguments: { path: `release/${secret}.md`, token: "abc", content: "private contents" },
    };
    const deny = await ctx.waterfall("tools/pre-execute", exec, allow);
    expect(deny).toMatchObject({
      kind: "deny",
      reason: expect.stringContaining("tool=read · args="),
    });
    expect(deny.reason).toContain("release/[REDACTED:github-token].md");
    expect(deny.reason).not.toMatch(/abc|private contents|ghp_/);
    evaluate.mockRejectedValueOnce(new Error(secret));
    const ask = await ctx.waterfall("tools/pre-execute", exec, allow);
    expect(ask).toMatchObject({
      kind: "ask",
      reason: expect.stringContaining("tool=read · args="),
    });
    expect(ask.reason).toMatch(/^\[dsh-decision:decision-escalation\]/);
    expect(ask.reason).not.toContain(secret);
  });
});

describe("native Auto preset", () => {
  it.each(["official-first", "decision-first"])(
    "composes with the official plugin (%s)",
    async (order) => {
      ctx = new Context();
      const config = {
        permission: "machine",
        machine: { uncertain: "deny" },
        guardrail: { autoOnly: true },
      } as const;
      const exec = { ...call(), rootCallId: "one" };
      const check = () => ctx.waterfall("tools/pre-execute", exec, allow);
      const step = { turn: 1, step: 1 };
      const block = {
        type: "tool-call",
        id: "one",
        name: "read",
        arguments: JSON.stringify(exec.arguments),
      };
      Object.assign(exec.agent.session, {
        id: "session",
        surface: { nodes: [1] },
        requestHeader: () => ({
          config: { provider: "fixture", model: "review" },
          tools: [{ name: "read", description: "read docs", parameters: { type: "object" } }],
        }),
        snapshotEvents: () => [
          { seq: 0, type: "step/start", data: step },
          { seq: 1, type: "assistant/message", data: { ...step, message: { content: [block] } } },
          {
            seq: 2,
            type: "tool/call",
            data: { ...step, callId: block.id, name: block.name, arguments: block.arguments },
          },
        ],
      });
      const state = { preset: "auto", sandbox: "danger-full-access", approval: "ask" };
      let response = JSON.stringify({ risk: "medium", decision: "deny", reason: "check target" });
      ctx.provide("agents", { list: () => [] });
      ctx.provide("sessions", { list: () => [] });
      ctx.provide("tools", {});
      ctx.provide("workingDirectory", { get: () => "/current", ensure: async () => "/current" });
      ctx.provide("llm", {
        async *stream() {
          yield { type: "text-delta", index: 0, text: response };
          yield { type: "finish", reason: { kind: "stop" } };
        },
      });
      ctx.provide("shell", { sandboxMode: "workspace-write" });
      ctx.provide("approval", { config: { policy: "ask" }, overrideOf: () => state.approval });
      ctx.provide("sessionProjections", { register: async () => ({ stateOf: () => state }) });
      await ctx.plugin(PermissionPresetService, {});
      const first = order === "official-first" ? await ctx.plugin(autoReview) : undefined;
      const evaluate = await attach(config, 0.01);
      const official = first ?? (await ctx.plugin(autoReview));
      expect(ctx.permissionPresets.current(exec.agent.session)).toBe("auto");
      const ask = await check();
      expect(ask).toMatchObject({ kind: "ask", reason: expect.stringContaining("check target") });
      const answer = await ctx.waterfall(
        "approval/request",
        {
          agent: exec.agent,
          toolName: exec.name,
          callId: exec.callId,
          reason: ask.reason,
          signal,
        },
        async () => "allowed-once",
      );
      expect(answer).toBe("allowed-once");
      expect(evaluate).toHaveBeenCalledTimes(1);
      state.approval = "never";
      expect(await check()).toMatchObject({ kind: "deny", info: { code: "AUTO_REVIEW_DENIED" } });
      response = "invalid";
      expect(await check()).toMatchObject({ kind: "deny", info: { code: "AUTO_REVIEW_FAILED" } });
      response = JSON.stringify({ risk: "low", decision: "allow" });
      expect(await check()).toEqual({ kind: "allow" });
      evaluate.mockClear();
      state.preset = "danger-full-access";
      await check();
      await official.dispose();
      expect(ctx.permissionPresets.names).not.toContain("auto");
      await check();
      expect(evaluate).not.toHaveBeenCalled();
    },
  );

  it("uses current cwd and bounded, redacted facts for native and PTC calls", async () => {
    const evaluate = await install({ guardrail: { includeToolContext: true } }, 0.01);
    ctx.provide("workingDirectory", { get: () => "/current" });
    const first = {
      ...call(),
      arguments: { token: "sensitive-argument" },
      definition: { name: "read", description: "Native", parameters: {} },
    };
    await ctx.waterfall("tools/pre-execute", first, allow);
    expect(evaluate.mock.calls[0][0].state).toMatchObject({
      workspaceRoot: "/current",
      reviewContext: { mode: "native", toolSchema: { description: "Native" } },
    });
    ctx.emit("tools/result", first, {
      isError: false,
      content: [{ type: "text", text: "private result" }],
    });
    const inner = {
      ...first,
      callId: "two",
      arguments: {},
      parent: {},
      schema: { name: "read", description: "Nested", parameters: { token: "sensitive-schema" } },
    };
    await ctx.waterfall("tools/pre-execute", inner, allow);
    const state = evaluate.mock.calls[1][0].state;
    expect(state.reviewContext).toMatchObject({
      mode: "ptc-inner",
      toolSchema: { description: "Nested" },
      successfulCalls: [{ tool: "read", role: "fact", mode: "native" }],
    });
    expect(JSON.stringify(state)).not.toMatch(/sensitive-|private result/);
    ctx.emit("tools/result", inner, { isError: true });
    await ctx.waterfall("tools/pre-execute", { ...inner, host: { id: "remote" } }, allow);
    expect(evaluate.mock.calls[2][0].state).not.toHaveProperty("workspaceRoot");
    expect(evaluate.mock.calls[2][0].state.reviewContext).not.toHaveProperty("successfulCalls");
    await ctx.waterfall(
      "tools/pre-execute",
      { ...inner, host: { id: "remote", cwd: "/current" } },
      allow,
    );
    expect(evaluate.mock.calls[3][0].state.reviewContext).not.toHaveProperty("successfulCalls");
    await ctx.waterfall("tools/pre-execute", first, allow);
    expect(evaluate.mock.calls[4][0].state.reviewContext).toMatchObject({
      successfulCalls: [{ tool: "read" }],
    });
    ctx.emit("agent/disposed", { agent: first.agent });
    await ctx.waterfall("tools/pre-execute", first, allow);
    expect(evaluate.mock.calls[5][0].state.reviewContext).not.toHaveProperty("successfulCalls");
  });
});
