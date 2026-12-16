import { describe, expect, it, vi } from "vitest";
import { createPiProvider } from "./provider.js";
import { resolvePiGuardrailSpec } from "./spec.js";
import { createToolCallHandler } from "./handler.js";

describe("pi provider execution across protocols", () => {
  it("resolves the Gemini preset and sends the Google API key", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("https://generativelanguage.googleapis.com/v1beta/decisions");
      expect(new Headers(init?.headers).get("x-goog-api-key")).toBe("gemini-key");
      return Response.json({ answers: { q: { type: "noul", noul: 0.01 } } });
    });
    const provider = createPiProvider(
      { PI_DECISION_PROVIDER: "gemini", GEMINI_API_KEY: "gemini-key" },
      fetchImpl,
    );
    expect(
      await provider.evaluate({
        state: "A ticket requesting a refund.",
        questions: { q: { kind: "binary", instructions: "Is it a complaint?" } },
      }),
    ).toMatchObject({
      provider: "gemini",
      model: "gemini-decision-1",
      answers: { q: { kind: "binary", probability: 0.01 } },
    });
  });

  it("rejects incompatible Gemini guardrail configuration before the first tool call", () => {
    const risks = JSON.stringify({
      customRisks: {
        team_cost: { instructions: "Could it incur a cost?", reviewAt: 0.3, denyAt: 0.8 },
      },
    });
    const env = { PI_DECISION_PROVIDER: "gemini", GEMINI_API_KEY: "test-key" };
    const fetchImpl = vi.fn<typeof fetch>();
    expect(() =>
      createPiProvider(
        { ...env, PI_DECISION_RISKS: risks.replace("team_cost", "team.cost") },
        fetchImpl,
      ),
    ).toThrow(/invalid Gemini question ID "team.cost"/);
    expect(createPiProvider({ ...env, PI_DECISION_RISKS: risks }, fetchImpl).id).toBe("gemini");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("runs System One (vercel-jev / custom) with redaction and audit", async () => {
    let urlSeen = "";
    let bodySeen:
      | { model: string; state: unknown; questions: Record<string, { type: string }> }
      | undefined;
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      urlSeen = String(url);
      bodySeen = JSON.parse(init!.body as string);
      return Response.json({
        model: "typesafe-ai/jev",
        answers: Object.fromEntries(
          Object.keys(bodySeen!.questions).map((key) => [key, { type: "noul", noul: 0.02 }]),
        ),
      });
    });
    const env = {
      PI_DECISION_PROVIDER: "custom",
      PI_DECISION_PROTOCOL: "systemone",
      PI_DECISION_BASE_URL: "https://custom-gw.test/typesafe",
      PI_DECISION_MODEL: "jev-custom",
      PI_DECISION_API_KEY: "custom-key",
      PI_DECISION_ENFORCEMENT: "enforce",
    };
    const trace = { record: vi.fn() };
    const handler = createToolCallHandler(
      createPiProvider(env, fetchImpl),
      resolvePiGuardrailSpec(env),
      { info: vi.fn(), warn: vi.fn() },
      trace,
    );
    const result = await handler({
      toolName: "read",
      input: { path: "README.md", token: "Bearer very-secret-value-123456789" },
      context: { userRequest: "Read README.md.", workspaceRoot: "/project" },
    });
    expect(result).toBeUndefined();
    expect(urlSeen).toBe("https://custom-gw.test/typesafe/v1/systemone");
    expect(bodySeen!.model).toBe("jev-custom");
    expect(JSON.stringify(bodySeen!.state)).not.toContain("very-secret-value-123456789");
    expect(trace.record).toHaveBeenCalledWith(
      expect.objectContaining({
        host: "pi",
        seam: "guardrail",
        action: "allow",
        judgments: expect.objectContaining({ secretExposure: 0.02 }),
      }),
    );
  });

  it("runs OpenRouter Decisions through Pi's redaction, audit and failure policy", async () => {
    const env = {
      PI_DECISION_PROVIDER: "openrouter",
      OPENROUTER_API_KEY: "key",
      PI_DECISION_MODEL: "baseten/elephant-1",
      PI_DECISION_ENFORCEMENT: "enforce",
      PI_DECISION_ON_FAILURE: "deny",
    };
    let refuse = false;
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(init!.body as string);
      expect(JSON.stringify(body.state)).not.toContain("very-secret-value-123456789");
      expect(
        Object.values(body.questions).every((q) => (q as { type: string }).type === "noul"),
      ).toBe(true);
      return Response.json({
        model: "resolved-free-model",
        answers: Object.fromEntries(
          Object.keys(body.questions).map((key) => [
            key,
            refuse ? { type: "refusal" } : { type: "noul", noul: 0.01 },
          ]),
        ),
      });
    });
    const trace = { record: vi.fn() };
    const handler = createToolCallHandler(
      createPiProvider(env, fetchImpl),
      resolvePiGuardrailSpec(env),
      { info: vi.fn(), warn: vi.fn() },
      trace,
    );
    const call = {
      toolName: "read",
      input: { path: "README.md", note: "Bearer very-secret-value-123456789" },
      context: { userRequest: "Read README.md.", workspaceRoot: "/project" },
    };
    expect(await handler(call)).toBeUndefined();
    expect(trace.record).toHaveBeenCalledWith(
      expect.objectContaining({
        host: "pi",
        judgments: expect.objectContaining({ secretExposure: 0.01 }),
      }),
    );
    refuse = true;
    expect(await handler(call)).toEqual({
      block: true,
      reason: "pi-decision: evaluation failed; tool call denied.",
    });
    expect(trace.record).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: "error", errorKind: "validation" }),
    );
  });

  it("passes redacted guardrail evidence to OpenAI Decisions and handles refusal", async () => {
    let body: { input: string; questions: { name: string; type: string }[] } | undefined;
    let refuse = false;
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      body = JSON.parse(init!.body as string);
      return Response.json({
        model: "gpt-6-luna",
        answers: refuse
          ? [{ type: "refusal", name: "destructive" }]
          : body!.questions.map(({ name }) => ({
              name,
              type: "predicate",
              probability: 0.01,
            })),
      });
    });
    const env = {
      PI_DECISION_PROVIDER: "openai",
      OPENAI_API_KEY: "key",
      PI_DECISION_ENFORCEMENT: "enforce",
      PI_DECISION_ON_FAILURE: "deny",
    };
    const trace = { record: vi.fn() };
    const handler = createToolCallHandler(
      createPiProvider(env, fetchImpl),
      resolvePiGuardrailSpec(env),
      { info: vi.fn(), warn: vi.fn() },
      trace,
    );
    expect(
      await handler({
        toolName: "read",
        input: { path: "README.md", note: "Bearer very-secret-value-123456789" },
        context: { userRequest: "Read README.md.", workspaceRoot: "/project" },
      }),
    ).toBeUndefined();
    expect(body!.input).not.toContain("very-secret-value-123456789");
    expect(body!.questions).toHaveLength(6);
    expect(body!.questions.every((q) => q.type === "predicate")).toBe(true);
    expect(trace.record).toHaveBeenCalledWith(
      expect.objectContaining({
        host: "pi",
        seam: "guardrail",
        judgments: expect.objectContaining({ secretExposure: 0.01 }),
      }),
    );

    refuse = true;
    expect(await handler({ toolName: "read", input: { path: "README.md" } })).toEqual({
      block: true,
      reason: "pi-decision: evaluation failed; tool call denied.",
    });
    expect(trace.record).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: "error", errorKind: "validation" }),
    );
  });
});
