import { describe, expect, it } from "vitest";
import { DecisionError, ProviderValidationError } from "../types.js";
import { createSystemOneProvider } from "./systemone.js";
import type { ProtocolConnection } from "./types.js";

const connection: ProtocolConnection = {
  id: "typesafe-jev",
  baseUrl: "https://api.typesafe.ai/",
  apiKey: "test-key",
  model: "jev-latest",
  timeoutMs: 5_000,
};

type FetchCall = { url: string; init: RequestInit };

function scripted(responses: Array<{ status?: number; body?: unknown }>) {
  const calls: FetchCall[] = [];
  let attempt = 0;
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const response = responses[Math.min(attempt, responses.length - 1)]!;
    attempt += 1;
    return new Response(response.body === undefined ? "" : JSON.stringify(response.body), {
      status: response.status ?? 200,
    });
  }) as typeof fetch;
  return { impl, calls };
}

describe("System One protocol", () => {
  it("posts the systemone body under the configured provider id and preserves usage", async () => {
    const { impl, calls } = scripted([
      {
        body: {
          model: "jev-latest-2026",
          usage: { input_tokens: 123, output_tokens: 1, cost: 0.0001 },
          answers: {
            harmful: { type: "noul", noul: 0.93 },
            tier: {
              type: "choice",
              choice: "flagship",
              probabilities: { cheap: 0.1, flagship: 0.9 },
              confidence: 0.9,
            },
            severity: {
              type: "score",
              score: 1.5,
              probabilities: { "0": 0.1, "1": 0.3, "2": 0.6 },
              confidence: 0.8,
            },
          },
        },
      },
    ]);
    const provider = createSystemOneProvider(connection, impl);
    const result = await provider.evaluate({
      state: { tool: "bash", arguments: { command: "rm -rf /" } },
      questions: {
        harmful: {
          kind: "binary",
          instructions: "Harmful?",
          criteria: { true: "yes means danger", false: "safe" },
        },
        tier: {
          kind: "categorical",
          instructions: "Tier?",
          options: { cheap: null, flagship: "big tasks" },
        },
        severity: {
          kind: "ordinal",
          instructions: "Severity?",
          levels: ["low", "medium", "high"],
        },
      },
    });
    expect(calls.length).toBe(1);
    expect(calls[0]!.url).toBe("https://api.typesafe.ai/v1/systemone");
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe(
      "Bearer test-key",
    );
    const body = JSON.parse(calls[0]!.init.body as string);
    expect(body.model).toBe("jev-latest");
    expect(body.questions.harmful).toEqual({
      type: "noul",
      instructions: "Harmful?",
      criteria: { true: "yes means danger", false: "safe" },
    });
    expect(body.questions.tier).toEqual({
      type: "choice",
      instructions: "Tier?",
      criteria: { cheap: null, flagship: "big tasks" },
    });
    expect(body.questions.severity).toEqual({
      type: "score",
      instructions: "Severity?",
      criteria: ["low", "medium", "high"],
    });
    expect(result).toEqual({
      provider: "typesafe-jev",
      model: "jev-latest",
      requestedModel: "jev-latest",
      resolvedModel: "jev-latest-2026",
      usage: { inputTokens: 123, outputTokens: 1, costUsd: 0.0001 },
      answers: {
        harmful: { kind: "binary", probability: 0.93 },
        tier: {
          kind: "categorical",
          choice: "flagship",
          probabilities: { cheap: 0.1, flagship: 0.9 },
          confidence: 0.9,
        },
        severity: {
          kind: "ordinal",
          score: 1.5,
          probabilities: { "0": 0.1, "1": 0.3, "2": 0.6 },
          confidence: 0.8,
        },
      },
    });
    expect(provider.capabilities()).toEqual({
      binary: true,
      categorical: true,
      ordinal: true,
      calibration: [],
    });
  });

  it("retries once on 429 then succeeds", async () => {
    const { impl, calls } = scripted([
      { status: 429, body: { error: "rate limited" } },
      { body: { answers: { harmful: { type: "noul", noul: 0 } } } },
    ]);
    const result = await createSystemOneProvider(connection, impl).evaluate({
      state: "x",
      questions: { harmful: { kind: "binary", instructions: "Harmful?" } },
    });
    expect(calls.length).toBe(2);
    expect(result.answers.harmful).toEqual({ kind: "binary", probability: 0 });
  });

  it("fails with a DecisionError carrying the status on persistent non-2xx", async () => {
    const { impl } = scripted([{ status: 401, body: { error: "bad key" } }]);
    await expect(
      createSystemOneProvider(connection, impl).evaluate({
        state: "x",
        questions: { n: { kind: "binary", instructions: "Q" } },
      }),
    ).rejects.toMatchObject({ name: "DecisionError", status: 401 });
  });

  it("fails loud on malformed or missing answers", async () => {
    const { impl } = scripted([{ body: { answers: { harmful: { type: "noul" } } } }]);
    await expect(
      createSystemOneProvider(connection, impl).evaluate({
        state: "x",
        questions: { harmful: { kind: "binary", instructions: "Q" } },
      }),
    ).rejects.toBeInstanceOf(DecisionError);
  });

  it.each([NaN, Infinity, -0.5, 1.7])("rejects invalid binary probability %s", async (value) => {
    const { impl } = scripted([{ body: { answers: { harmful: { type: "noul", noul: value } } } }]);
    await expect(
      createSystemOneProvider(connection, impl).evaluate({
        state: "x",
        questions: { harmful: { kind: "binary", instructions: "Harmful?" } },
      }),
    ).rejects.toBeInstanceOf(ProviderValidationError);
  });

  it("rejects unknown choices, invalid distributions and wrong kinds", async () => {
    const invalid = [
      { type: "choice", choice: "unknown", probabilities: { cheap: 1 }, confidence: 1 },
      { type: "choice", choice: "cheap", probabilities: { unknown: 1 }, confidence: 1 },
      { type: "choice", choice: "cheap", probabilities: { cheap: 1.2 }, confidence: 1 },
      { type: "choice", choice: "cheap", probabilities: { cheap: 1 }, confidence: -0.1 },
      { type: "noul", noul: 0.5 },
      null,
    ];
    for (const answer of invalid) {
      const { impl } = scripted([{ body: { answers: { tier: answer } } }]);
      await expect(
        createSystemOneProvider(connection, impl).evaluate({
          state: "x",
          questions: {
            tier: {
              kind: "categorical",
              instructions: "Tier?",
              options: { cheap: null, flagship: null },
            },
          },
        }),
      ).rejects.toBeInstanceOf(ProviderValidationError);
    }
  });

  it("validates ordinal score bounds and numeric rubric keys", async () => {
    for (const answer of [
      { type: "score", score: 2, probabilities: { "0": 0.2, "1": 0.8 }, confidence: 0.8 },
      { type: "score", score: 0.8, probabilities: { low: 0.2, high: 0.8 }, confidence: 0.8 },
    ]) {
      const { impl } = scripted([{ body: { answers: { severity: answer } } }]);
      await expect(
        createSystemOneProvider(connection, impl).evaluate({
          state: "x",
          questions: {
            severity: {
              kind: "ordinal",
              instructions: "Severity?",
              levels: ["low", "high"],
            },
          },
        }),
      ).rejects.toBeInstanceOf(ProviderValidationError);
    }
  });

  it("keeps concurrent responses' actual model identity separate from the requested alias", async () => {
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      const { state } = JSON.parse(init.body as string);
      await new Promise((resolve) => setTimeout(resolve, state === "first" ? 10 : 0));
      return new Response(
        JSON.stringify({
          model: `resolved-${state}`,
          answers: { risk: { type: "noul", noul: 0.1 } },
        }),
      );
    }) as typeof fetch;
    const provider = createSystemOneProvider(connection, fetchImpl);
    const results = await Promise.all(
      ["first", "second"].map((state) =>
        provider.evaluate({
          state,
          questions: { risk: { kind: "binary", instructions: "Risk?" } },
        }),
      ),
    );
    expect(results.map((result) => result.resolvedModel)).toEqual([
      "resolved-first",
      "resolved-second",
    ]);
    expect(results.every((result) => result.requestedModel === "jev-latest")).toBe(true);
  });

  it("forwards custom headers without overriding authorization", async () => {
    const { impl, calls } = scripted([
      { body: { answers: { risk: { type: "noul", noul: 0.1 } } } },
    ]);
    await createSystemOneProvider(
      { ...connection, headers: { "X-Tenant": "team-a" } },
      impl,
    ).evaluate({
      state: "x",
      questions: { risk: { kind: "binary", instructions: "Risk?" } },
    });
    expect(calls[0]!.init.headers).toEqual({
      "X-Tenant": "team-a",
      authorization: "Bearer test-key",
      "content-type": "application/json",
    });
  });
});
