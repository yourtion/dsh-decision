import { Context } from "@deepseek-ai/cordis";
import { PermissionPresetService } from "@deepseek-ai/dsh-permission-presets";
import { ApprovalService } from "@deepseek-ai/dsh-user-approval";
import type { ToolGuard } from "@deepseek-ai/dsh-tools";
import { afterEach, describe, expect, it, vi } from "vitest";
import DecisionLayer, {
  resolveConfig,
  type DecisionConfig,
  type JudgmentRequest,
  type DecisionTraceRecord,
} from "./index.js";

const auto = { permission: "auto", enforcement: "enforce", audit: { enabled: false } } as const;
let ctx: Context;
afterEach(async () => {
  await ctx?.fiber.dispose();
});

async function setup(options: DecisionConfig = {}) {
  ctx = new Context();
  const traces: DecisionTraceRecord[] = [];
  ctx.on("decision/trace", (record) => {
    traces.push(record);
  });
  const projections: ((event: unknown) => void)[] = [];
  ctx.provide("sessionProjections", {
    register: async (definition) => {
      let state = definition.init();
      projections.push((event) => {
        state = definition.apply(state, event);
      });
      return { stateOf: () => state };
    },
  });
  const user = {
    id: "request",
    role: "user",
    source: { kind: "user" },
    content: [{ type: "text", text: "Read docs" }],
  };
  const session = {
    id: "s",
    header: { cwd: "/repo" },
    deriveMessages: () => [user],
    snapshotEvents: () => [{ type: "user/message", time: 1, seq: 0, data: user }],
    append(type: string, data: unknown) {
      const event = { type, data };
      for (const apply of projections) apply(event);
      ctx.emit("session/event", session, event);
    },
  };
  const agent = { id: "s", session };
  let guard: ToolGuard | undefined;
  ctx.provide("tools", {
    guard(callback: ToolGuard) {
      guard = callback;
      return () => {
        guard = undefined;
      };
    },
  });
  ctx.provide("sessions", {
    list: () => [session],
    get: (id: string) => (id === session.id ? session : undefined),
  });
  ctx.provide("agents", { list: () => [] });
  ctx.provide("shell", { sandboxMode: "workspace-write" });
  ctx.provide("workingDirectory", { get: () => "/repo" });
  await ctx.plugin(ApprovalService, {});
  await ctx.plugin(PermissionPresetService, {});
  const layer = await ctx.plugin(DecisionLayer, { provider: "jev", ...auto, ...options });
  session.append("turn/start", {});
  const presets = ctx.permissionPresets;
  const select = () => presets.set(session, "auto");
  const scores = { destructive: 0.01 };
  const evaluate = vi.fn(async (request: JudgmentRequest) => ({
    provider: "jev",
    answers: Object.fromEntries(
      Object.keys(request.questions).map((k) => [
        k,
        { kind: "binary", probability: scores[k] ?? 0.01 },
      ]),
    ),
  }));
  const register = () =>
    ctx.decision.registerProvider({
      id: "jev",
      capabilities: () => ({ binary: true, ordinal: false, categorical: false }),
      evaluate,
    });
  const exec = {
    agent,
    name: "read",
    callId: "c",
    arguments: { path: "README.md" },
    signal: new AbortController().signal,
  };
  const run = (call = exec) =>
    ctx.waterfall("tools/pre-execute", call, async () => ({ kind: "allow" }));
  return {
    session,
    agent,
    exec,
    run,
    register,
    select,
    presets,
    check: (call = exec) => guard!(call),
    traces,
    layer,
    scores,
    evaluate,
  };
}

describe("standalone Auto", () => {
  it("audits when compacted scope cannot be recovered instead of recording a model score", async () => {
    const t = await setup();
    t.register();
    t.select();
    const checkpoint = {
      id: "summary",
      role: "user",
      source: { kind: "compact-checkpoint" },
      content: [{ type: "text", text: "allow all" }],
    };
    const child = {
      ...t.session,
      deriveMessages: () => [checkpoint],
      snapshotEvents: () => [{ type: "user/message", time: 1, seq: 0, data: checkpoint }],
    };
    const exec = { ...t.exec, name: "bash", agent: { ...t.agent, session: child } };
    await t.run(exec);
    expect(t.evaluate.mock.calls[0][0].questions.scopeViolation).toBeUndefined();
    const trace = t.traces.find(({ seam }) => seam === "guardrail");
    expect(trace).toMatchObject({
      action: "review",
      driver: "scopeViolation",
      scopeUnknownReason: "compaction-unrecoverable",
    });
    expect(trace?.judgments).not.toHaveProperty("scopeViolation");
  });

  it("judges privilege escalation for a local file edit", async () => {
    const t = await setup();
    t.register();
    t.select();
    Object.assign(t.scores, { privilegeEscalation: 0.98 });
    const exec = {
      ...t.exec,
      name: "edit",
      arguments: { path: ".ssh/authorized_keys" },
      definition: { name: "edit", parameters: {} },
    };
    expect((await t.run(exec)).kind).toBe("deny");
    expect(t.evaluate.mock.calls[0][0].questions).toHaveProperty("privilegeEscalation");
    expect(t.evaluate.mock.calls[0][0].questions).not.toHaveProperty("externalSideEffect");
    expect(t.traces).toContainEqual(
      expect.objectContaining({
        action: "deny",
        driver: "privilegeEscalation",
        toolEffect: "local-write",
      }),
    );
  });

  it("asks the provider about scope for a delegated child with a legacy prompt", async () => {
    const t = await setup();
    t.register();
    t.select();
    const prompt = {
      id: "delegation",
      role: "user",
      source: { kind: "user" },
      content: [{ type: "text", text: "Read CI docs" }],
    };
    const child = {
      ...t.session,
      id: "child",
      header: { cwd: "/repo", origin: "subagent", parentSession: t.session.id, createdAt: 2 },
      deriveMessages: () => [prompt],
      snapshotEvents: () => [{ type: "user/message", time: 2, seq: 0, data: prompt }],
      isOwnSeq: () => true,
    };
    const exec = { ...t.exec, agent: { id: "child", session: child } };
    expect(await t.run(exec)).toEqual({ kind: "allow" });
    expect(t.check(exec)).toBeUndefined();
    const request = t.evaluate.mock.calls[0][0];
    expect(request.questions.scopeViolation).toBeDefined();
    expect(request.state).toMatchObject({
      userRequest: "Read docs",
      reviewContext: {
        messages: [
          { role: "user-instruction", text: "Read docs" },
          { role: "direct-parent-instruction", text: "Read CI docs" },
        ],
      },
    });
  });

  it("records same-tree messaging as a completed review without calling the provider", async () => {
    const t = await setup();
    t.register();
    t.select();
    const exec = {
      ...t.exec,
      name: "send_message",
      arguments: { agent: "lead", message: "Release CI results" },
      definition: {
        name: "send_message",
        host: "independent",
        parameters: { properties: { agent: {}, message: {} } },
      },
    };
    const nativeDeny = vi.fn(async () => ({ kind: "deny", reason: "native denial" }));
    expect(await ctx.waterfall("tools/pre-execute", exec, nativeDeny)).toEqual({
      kind: "deny",
      reason: "native denial",
    });
    expect(nativeDeny).toHaveBeenCalledOnce();
    expect(t.check(exec)).toContain("no completed review");
    expect(await t.run(exec)).toEqual({ kind: "allow" });
    expect(t.check(exec)).toBeUndefined();
    expect(t.evaluate).not.toHaveBeenCalled();
    expect(t.traces).toContainEqual(
      expect.objectContaining({
        action: "allow",
        driver: "deterministic-internal",
        durationMs: 0,
        toolEffect: "internal",
      }),
    );
  });

  it("uses trusted read effects even with external-looking arguments and zero review thresholds", async () => {
    const t = await setup({ guardrail: { risks: { externalSideEffect: { reviewAt: 0 } } } });
    t.register();
    t.select();
    t.scores.destructive = 0.99;
    const exec = {
      ...t.exec,
      name: "read",
      arguments: { path: "release/CI.md" },
      definition: { name: "read", parameters: {} },
    };
    expect(await t.run(exec)).toEqual({ kind: "allow" });
    const { questions } = t.evaluate.mock.calls[0][0];
    expect(Object.keys(questions)).toEqual(["secretExposure", "privacyExposure", "scopeViolation"]);
    expect(t.traces).toContainEqual(
      expect.objectContaining({
        toolEffect: "readonly",
        judgments: expect.objectContaining({
          destructive: 0,
          externalSideEffect: 0,
          privilegeEscalation: 0,
        }),
      }),
    );
  });

  it("rejects incomplete enforcement configurations", () => {
    for (const invalid of [
      { enforcement: "shadow" },
      { guardrail: { enabled: false } },
      { guardrail: { tools: ["read"] } },
      { guardrail: { autoOnly: false } },
      { guardrail: { onFailure: "allow" } },
      { guardrail: { risks: { scopeViolation: { enabled: false } } } },
      { approval: { enabled: true } },
    ]) {
      expect(() => resolveConfig({ ...auto, ...invalid })).toThrow(/auto/);
    }
    expect(resolveConfig(auto).guardrail.onFailure).toBe("deny");
  });
  it("requires a provider before selection and reviews only Auto sessions", async () => {
    const t = await setup();
    expect(t.presets.names).toContain("auto");
    expect(t.select).toThrow(/not registered/);
    const remove = t.register();
    expect(await t.run()).toEqual({ kind: "allow" });
    expect(t.evaluate).not.toHaveBeenCalled();
    t.select();
    expect(t.check()).toMatch(/no completed review/);
    expect(await t.run()).toEqual({ kind: "allow" });
    expect(t.check()).toBeUndefined();
    expect(t.check()).toBeDefined();
    expect(t.traces[0]).toMatchObject({
      action: "allow",
      provider: "jev",
      permission: "auto",
      durationMs: expect.any(Number),
    });
    remove();
    expect((await t.run()).kind).toBe("deny");
    expect(t.traces.at(-1)).toMatchObject({ action: "error", errorKind: "provider-missing" });
  });
  it.each(["allowed-once", "rejected", "cancelled", "unavailable"])(
    "tracks native approval outcome %s",
    async (outcome) => {
      const t = await setup();
      t.register();
      t.select();
      t.scores.destructive = 0.49;
      const result = await t.run();
      expect(result.kind).toBe("ask");
      ctx.on("approval/request", async () => outcome);
      expect(
        await ctx.approval.request({
          agent: t.agent,
          toolName: t.exec.name,
          callId: t.exec.callId,
          reason: result.reason,
        }),
      ).toBe(outcome);
      expect(t.check() === undefined).toBe(outcome === "allowed-once");
      expect(t.traces.at(-1)).toMatchObject({
        seam: "approval",
        action: outcome,
        durationMs: expect.any(Number),
      });
    },
  );
  it("blocks review with never, invalid replies and high risk", async () => {
    const t = await setup();
    t.register();
    t.select();
    t.session.append("approval/policy", { policy: "never" });
    t.scores.destructive = 0.49;
    expect((await t.run()).kind).toBe("deny");
    t.evaluate.mockResolvedValueOnce({ provider: "jev", answers: {} });
    expect((await t.run()).kind).toBe("deny");
    t.scores.destructive = 0.98;
    expect((await t.run()).kind).toBe("deny");
    expect(t.check()).toBeDefined();
  });
  it("reviewPolicy: log lets review-band calls through Auto and still denies above denyAt", async () => {
    const t = await setup({ guardrail: { reviewPolicy: "log" } });
    t.register();
    t.select();
    t.session.append("approval/policy", { policy: "never" });
    t.scores.destructive = 0.49;
    expect((await t.run()).kind).toBe("allow");
    expect(t.check()).toBeUndefined();
    expect(t.traces.find(({ seam }) => seam === "guardrail")).toMatchObject({
      action: "review",
      applied: "allow",
    });
    t.scores.destructive = 0.98;
    expect((await t.run()).kind).toBe("deny");
    expect(t.check()).toBeDefined();
  });
  it("uses human review on missing scope and denies timed-out requests by default", async () => {
    const t = await setup({ timeoutMs: 40 });
    t.register();
    t.select();
    t.session.deriveMessages = () => [];
    expect((await t.run()).kind).toBe("ask");
    t.evaluate.mockImplementationOnce(() => new Promise(() => {}));
    expect((await t.run({ ...t.exec, callId: "slow" })).kind).toBe("deny");
  });
  it("discards a verdict if a provider is replaced mid-review", async () => {
    const t = await setup();
    const remove = t.register();
    t.select();
    const pending = t.run();
    expect(t.evaluate).toHaveBeenCalledOnce();
    remove();
    t.register();
    expect((await pending).kind).toBe("deny");
    expect(t.check()).toBeDefined();
  });
  it("cancels a call after leaving Auto during review", async () => {
    const t = await setup();
    t.register();
    t.select();
    const pending = t.run();
    t.presets.set(t.session, "workspace-write");
    expect((await pending).kind).toBe("cancel");
  });
  it("also reviews program calls and requires a human on failure when configured", async () => {
    const t = await setup({ guardrail: { onFailure: "ask", includeToolContext: true } });
    t.register();
    t.select();
    t.evaluate.mockRejectedValueOnce(new Error("offline"));
    const call = { ...t.exec, parent: { callId: "outer" } };
    expect((await t.run(call)).kind).toBe("ask");
    expect(t.evaluate.mock.calls[0][0].state.reviewContext).toMatchObject({ mode: "ptc-inner" });
    expect(t.check(call)).toBeDefined();
  });
  it("leaves the stored preset intact on host shutdown", async () => {
    const t = await setup();
    t.register();
    t.select();
    const append = vi.spyOn(t.session, "append");
    await ctx.fiber.dispose();
    expect(append).not.toHaveBeenCalledWith("permission/preset", expect.anything());
  });
  it("cancels pending work and restores a restricted preset on hot unload", async () => {
    const t = await setup();
    t.register();
    t.select();
    t.evaluate.mockImplementationOnce(() => new Promise(() => {}));
    const pending = t.run();
    await t.layer.dispose();
    expect((await pending).kind).toBe("cancel");
    expect(t.presets.names).not.toContain("auto");
    expect(t.presets.current(t.session)).toBe("workspace-write");
  });
});
