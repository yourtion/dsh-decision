import { Context } from "@deepseek-ai/cordis";
import DecisionLayer from "@techs/dsh-decision";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as openai from "./index.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("dsh OpenAI plugin lifecycle", () => {
  it("uses inline, stored and environment keys in order and stops sending a deleted key", async () => {
    let stored: string | undefined = "host-stored";
    const resolve = vi.fn(async () => (stored ? { value: stored, source: "file" } : undefined));
    const credentials = { resolve };
    const sent: (string | null)[] = [];
    vi.stubEnv("DECISION_TEST_KEY", undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input, init) => {
        sent.push(new Headers(init.headers).get("authorization"));
        return Response.json({
          model: "gpt-6-luna",
          answers: [{ type: "predicate", name: "risk", probability: 0.1 }],
        });
      }),
    );
    const ctx = new Context();
    ctx.provide("credentials", credentials);
    try {
      await ctx.plugin(DecisionLayer, { provider: "openai", audit: { enabled: false } });
      const evaluate = () =>
        ctx.decision.decision.evaluate({
          state: "evidence",
          questions: { risk: { kind: "binary", instructions: "Risk?" } },
        });
      const inline = ctx.plugin(openai, {
        apiKeyEnv: "DECISION_TEST_KEY",
        apiKey: "configured-inline",
      });
      await inline;
      await evaluate();
      expect(resolve).not.toHaveBeenCalled();
      await inline.dispose();

      const referenced = ctx.plugin(openai, { apiKeyEnv: "DECISION_TEST_KEY" });
      await referenced;
      await evaluate();
      stored = "rotated";
      await evaluate();
      stored = undefined;
      vi.stubEnv("DECISION_TEST_KEY", "from-env");
      await evaluate();
      vi.stubEnv("DECISION_TEST_KEY", undefined);
      await expect(evaluate()).rejects.toThrow(/decision request failed/);
      expect(sent).toEqual([
        "Bearer configured-inline",
        "Bearer host-stored",
        "Bearer rotated",
        "Bearer from-env",
      ]);
      await referenced.dispose();
      const failed = ctx.plugin(openai, { apiKeyEnv: "DECISION_TEST_KEY" });
      await expect(failed.await()).rejects.toThrow(/configure a credential/);
      stored = "configured-from-panel";
      await failed.update({ apiKeyEnv: "DECISION_TEST_KEY" }, true);
      await evaluate();
      expect(sent.at(-1)).toBe("Bearer configured-from-panel");
    } finally {
      await ctx.fiber.dispose();
    }
  });

  it("registers a usable provider and unregisters it when unloaded", async () => {
    const fetchImpl = vi.fn(async () =>
      Response.json({
        model: "gpt-6-luna",
        answers: [{ type: "predicate", name: "risk", probability: 0.1 }],
      }),
    );
    vi.stubGlobal("fetch", fetchImpl);
    const ctx = new Context();
    try {
      await ctx.plugin(DecisionLayer, { provider: "openai", audit: { enabled: false } });
      const fork = ctx.plugin(openai, { apiKey: "test-key" });
      await fork;
      const result = await ctx.decision.decision.evaluate({
        state: "evidence",
        questions: { risk: { kind: "binary", instructions: "Risk?" } },
      });
      expect(result.answers.risk).toEqual({ kind: "binary", probability: 0.1 });
      expect(result.provider).toBe("openai");
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      await fork.dispose();
      expect(() => ctx.decision.decision.provider()).toThrow(/not registered/);
    } finally {
      await ctx.fiber.dispose();
    }
  });
});
