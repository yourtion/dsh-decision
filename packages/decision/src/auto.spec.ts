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
  const session = {
    id: "s",
    header: { cwd: "/repo" },
    deriveMessages: () => [
      { role: "user", source: { kind: "user" }, content: [{ type: "text", text: "Read docs" }] },
    ],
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
  ctx.provide("sessions", { list: () => [session] });
  ctx.provide("agents", { list: () => [] });
  ctx.provide("shell", { sandboxMode: "workspace-write" });
  ctx.provide("workingDirectory", { get: () => "/repo" });
  await ctx.plugin(ApprovalService, {});
  await ctx.plugin(PermissionPresetService, {});
  const layer = await ctx.plugin(DecisionLayer, { ...auto, ...options });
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
