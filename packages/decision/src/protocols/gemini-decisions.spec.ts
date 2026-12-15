import type { Context } from "@deepseek-ai/cordis";
import { describe, expect, it, vi } from "vitest";
import { createDshCredentialFetch } from "../dsh-credentials.js";
import * as entry from "../index.js";
import type { JudgmentRequest } from "../judgment.js";
import * as kernel from "../kernel.js";
import { DecisionError, ProviderValidationError } from "../types.js";
import { createGeminiDecisionsProvider, geminiDecisionsProtocol } from "./gemini-decisions.js";
import { resolveProviderProfile } from "./presets.js";
import { createDefaultProtocolRegistry } from "./registry.js";

const profile = resolveProviderProfile("gemini", {});
const request: JudgmentRequest = {
  state: { ticket: "Export fails in Safari." },
  questions: {
    defect: {
      kind: "binary",
      instructions: "Does the ticket report a defect?",
      criteria: { true: "Reports a feature failure.", false: "Only requests a new feature." },
    },
    team: {
      kind: "categorical",
      instructions: "Who should handle it?",
      options: { billing: null, technical: "Feature failures." },
    },
    urgency: {
      kind: "ordinal",
      instructions: "Rate the urgency.",
      levels: ["Routine", "Soon", "Immediate"],
    },
  },
};
const wireAnswers = {
  defect: { type: "noul", noul: 0.9, confidence: 0.9 },
  team: {
    type: "choice",
    choice: "technical",
    probabilities: { billing: 0.1, technical: 0.9 },
    confidence: 0.9,
  },
  urgency: {
    type: "score",
    score: 1.1,
    legend: { "0": "Routine", "1": "Soon", "2": "Immediate" },
    probabilities: { "0": 0.1, "1": 0.7, "2": 0.2 },
    confidence: 0.7,
  },
};

describe("Gemini Decisions protocol", () => {
  it("exposes the same Gemini factory and protocol from both public entry points", () => {
    expect(entry.createGeminiDecisionsProvider).toBe(createGeminiDecisionsProvider);
    expect(entry.geminiDecisionsProtocol).toBe(geminiDecisionsProtocol);
    expect(kernel.createGeminiDecisionsProvider).toBe(createGeminiDecisionsProvider);
    expect(kernel.geminiDecisionsProtocol).toBe(geminiDecisionsProtocol);
  });

  it("sends all three question types and reads usage without a response model field", async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      Response.json({
        answers: wireAnswers,
        usage: { total_input_tokens: 241, total_output_tokens: 0, total_tokens: 241 },
      }),
    );
    const provider = createDefaultProtocolRegistry().createProvider(
      resolveProviderProfile(
        "gemini",
        {},
        { env: { GEMINI_API_KEY: "test-key" }, requireApiKey: true },
      ),
      fetchImpl,
    );
    const result = await provider.evaluate(request);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/decisions");
    expect(init).toMatchObject({
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": "test-key" },
      redirect: "error",
    });
    expect(new Headers(init?.headers).has("authorization")).toBe(false);
    expect(JSON.parse(init?.body as string)).toEqual({
      model: "gemini-decision-1",
      input: JSON.stringify(request.state),
      questions: {
        defect: {
          type: "noul",
          instructions: "Does the ticket report a defect?",
          criteria: {
            true_description: "Reports a feature failure.",
            false_description: "Only requests a new feature.",
          },
        },
        team: {
          type: "choice",
          instructions: "Who should handle it?",
          criteria: { billing: "", technical: "Feature failures." },
        },
        urgency: {
          type: "score",
          instructions: "Rate the urgency.",
          criteria: ["Routine", "Soon", "Immediate"],
        },
      },
    });
    expect(result).toEqual({
      provider: "gemini",
      model: "gemini-decision-1",
      requestedModel: "gemini-decision-1",
      usage: { inputTokens: 241, outputTokens: 0 },
      answers: {
        defect: { kind: "binary", probability: 0.9 },
        team: {
          kind: "categorical",
          choice: "technical",
          probabilities: { billing: 0.1, technical: 0.9 },
          confidence: 0.9,
        },
        urgency: {
          kind: "ordinal",
          score: 1.1,
          probabilities: { "0": 0.1, "1": 0.7, "2": 0.2 },
          confidence: 0.7,
        },
      },
    });
  });

  it("uses the current dsh credential on each request", async () => {
    const resolve = vi
      .fn()
      .mockResolvedValueOnce({ value: "first-key" })
      .mockResolvedValueOnce({ value: "rotated-key" });
    const ctx = { get: () => ({ resolve }) } as unknown as Context;
    const baseFetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      Response.json({ answers: { q: { type: "noul", noul: 0.2 } } }),
    );
    const credentialFetch = createDshCredentialFetch(
      ctx,
      profile,
      geminiDecisionsProtocol.authMode,
      baseFetch,
    );
    const provider = createGeminiDecisionsProvider(profile, credentialFetch);
    const binary: JudgmentRequest = {
      state: "Export fails in Safari.",
      questions: { q: { kind: "binary", instructions: "Does export fail?" } },
    };
    await provider.evaluate(binary);
    await provider.evaluate(binary);
    expect(resolve.mock.calls).toEqual([["GEMINI_API_KEY"], ["GEMINI_API_KEY"]]);
    expect(
      baseFetch.mock.calls.map(([, init]) => new Headers(init?.headers).get("x-goog-api-key")),
    ).toEqual(["first-key", "rotated-key"]);
    const init = baseFetch.mock.calls[0]![1];
    expect(new Headers(init?.headers).has("authorization")).toBe(false);
    expect(JSON.parse(init?.body as string)).toMatchObject({
      input: binary.state,
      questions: { q: { type: "noul", instructions: "Does export fail?" } },
    });
  });

  it("rejects unsupported question shapes and reserved headers before HTTP", async () => {
    const fetchImpl = vi.fn();
    const provider = createGeminiDecisionsProvider(profile, fetchImpl);
    await expect(
      provider.evaluate({
        state: "",
        questions: { "invalid.id": { kind: "binary", instructions: "Is this valid?" } },
      }),
    ).rejects.toThrow(/invalid Gemini question ID/);
    await expect(
      provider.evaluate({
        state: "",
        questions: { rate: { kind: "ordinal", instructions: "Rate it.", levels: ["Low"] } },
      }),
    ).rejects.toThrow(/2 to 255/);
    expect(() =>
      resolveProviderProfile("gemini", {
        headers: { "X-Goog-Api-Key": "unexpected" },
      }),
    ).toThrow(/managed by the protocol/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("preserves shared distribution validation and omits HTTP error bodies", async () => {
    const incorrectScore = {
      ...wireAnswers,
      urgency: { ...wireAnswers.urgency, probabilities: { "0": 0.03, "1": 0.83, "2": 0.15 } },
    };
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ answers: incorrectScore }))
      .mockResolvedValueOnce(new Response("sensitive request details", { status: 429 }));
    const provider = createGeminiDecisionsProvider(profile, fetchImpl);
    await expect(provider.evaluate(request)).rejects.toThrow(ProviderValidationError);
    await expect(provider.evaluate(request)).rejects.toEqual(
      new DecisionError("gemini: HTTP 429.", 429),
    );
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});
