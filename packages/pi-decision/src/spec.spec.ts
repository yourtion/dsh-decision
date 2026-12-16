import { describe, expect, it } from "vitest";
import { GUARDRAIL_RISKS } from "@techs/dsh-decision/kernel";
import { resolvePiGuardrailSpec, resolvePiProviderProfile, resolvePiRisks } from "./spec.js";

describe("pi provider profile configuration", () => {
  it("defaults to vercel-jev and uses AI_GATEWAY_API_KEY", () => {
    expect(resolvePiProviderProfile({ AI_GATEWAY_API_KEY: "gateway-key" })).toEqual({
      id: "vercel-jev",
      preset: "vercel-jev",
      protocol: "systemone",
      baseUrl: "https://ai-gateway.vercel.sh/typesafe",
      model: "typesafe-ai/jev",
      apiKey: "gateway-key",
      apiKeyEnv: "AI_GATEWAY_API_KEY",
      timeoutMs: 30_000,
    });
    expect(() => resolvePiProviderProfile({})).toThrow(/AI_GATEWAY_API_KEY/);
  });

  it("supports typesafe-jev, openai, and openrouter presets with overrides", () => {
    expect(
      resolvePiProviderProfile({
        PI_DECISION_PROVIDER: "typesafe-jev",
        JEV_API_KEY: "direct-key",
      }),
    ).toMatchObject({
      id: "typesafe-jev",
      protocol: "systemone",
      baseUrl: "https://api.typesafe.ai",
      model: "jev-latest",
      apiKey: "direct-key",
    });

    expect(
      resolvePiProviderProfile({
        PI_DECISION_PROVIDER: "openai",
        OPENAI_API_KEY: "oa-key",
        PI_DECISION_BASE_URL: "https://gateway.test/v1/",
        PI_DECISION_MODEL: "custom-model",
        PI_DECISION_TIMEOUT_MS: "1234",
      }),
    ).toEqual({
      id: "openai",
      preset: "openai",
      protocol: "openai-decisions",
      baseUrl: "https://gateway.test/v1",
      model: "custom-model",
      apiKey: "oa-key",
      apiKeyEnv: "OPENAI_API_KEY",
      timeoutMs: 1234,
    });

    expect(() =>
      resolvePiProviderProfile({
        PI_DECISION_PROVIDER: "openrouter",
        OPENROUTER_API_KEY: "or-key",
      }),
    ).toThrow(/model/);

    expect(
      resolvePiProviderProfile({
        PI_DECISION_PROVIDER: "openrouter",
        OPENROUTER_API_KEY: "or-key",
        PI_DECISION_MODEL: "baseten/elephant-1",
      }),
    ).toMatchObject({
      id: "openrouter",
      protocol: "openrouter-decisions",
      baseUrl: "https://openrouter.ai/api/alpha",
      model: "baseten/elephant-1",
      apiKey: "or-key",
    });
  });

  it("supports custom protocol endpoints and validates required fields", () => {
    expect(
      resolvePiProviderProfile({
        PI_DECISION_PROVIDER: "custom",
        PI_DECISION_PROTOCOL: "systemone",
        PI_DECISION_BASE_URL: "https://gw.internal.test/typesafe/",
        PI_DECISION_MODEL: "jev-custom",
        PI_DECISION_API_KEY: "inline-secret",
        PI_DECISION_TIMEOUT_MS: "15000",
      }),
    ).toEqual({
      id: "custom",
      protocol: "systemone",
      baseUrl: "https://gw.internal.test/typesafe",
      model: "jev-custom",
      apiKey: "inline-secret",
      timeoutMs: 15_000,
    });

    expect(() => resolvePiProviderProfile({ PI_DECISION_PROVIDER: "custom" })).toThrow(
      /PI_DECISION_PROTOCOL/,
    );
    expect(() => resolvePiProviderProfile({ PI_DECISION_PROVIDER: "unknown" })).toThrow(
      /PI_DECISION_PROVIDER/,
    );
    expect(() =>
      resolvePiProviderProfile({
        PI_DECISION_PROVIDER: "openai",
        PI_DECISION_PROTOCOL: "unknown-proto",
        OPENAI_API_KEY: "k",
      }),
    ).toThrow(/PI_DECISION_PROTOCOL/);
    for (const value of ["0", "-1", "1.5", "NaN", "1e3", "4294967296"]) {
      expect(() =>
        resolvePiProviderProfile({
          PI_DECISION_PROVIDER: "openai",
          OPENAI_API_KEY: "k",
          PI_DECISION_TIMEOUT_MS: value,
        }),
      ).toThrow(/(PI_DECISION_TIMEOUT_MS|timeoutMs)/);
    }
  });
});

describe("pi risk configuration", () => {
  it("defaults to the shared built-in set", () => {
    const spec = resolvePiGuardrailSpec({});
    expect(spec.guardrail.risks.map((risk) => risk.key)).toEqual([...GUARDRAIL_RISKS]);
    expect(spec.guardrail.policyVersion).toMatch(
      /^guardrail-v3\.\d+\.\d+-experimental:[0-9a-f]{64}$/,
    );
  });

  it("parses PI_DECISION_RISKS JSON to disable and append dimensions", () => {
    const env = {
      PI_DECISION_RISKS: JSON.stringify({
        risks: { scopeViolation: { enabled: false } },
        customRisks: {
          financialExposure: {
            instructions: "Could this call move money?",
            reviewAt: 0.3,
            denyAt: 0.7,
          },
        },
      }),
    };
    const keys = resolvePiRisks(env).risks.map((risk) => risk.key);
    expect(keys).not.toContain("scopeViolation");
    expect(keys).toEqual([
      ...GUARDRAIL_RISKS.filter((risk) => risk !== "scopeViolation"),
      "financialExposure",
    ]);
  });

  it("accepts a flat custom risk map as documented by earlier versions", () => {
    const resolved = resolvePiRisks({
      PI_DECISION_RISKS: JSON.stringify({
        team_cost: { instructions: "Could it incur a cost?", reviewAt: 0.3, denyAt: 0.8 },
      }),
    });
    expect(resolved.risks.at(-1)?.key).toBe("team_cost");
  });

  it("fails loud on invalid JSON or incomplete custom risks", () => {
    expect(() => resolvePiRisks({ PI_DECISION_RISKS: "{nope" })).toThrow(/not valid JSON/);
    expect(() =>
      resolvePiRisks({
        PI_DECISION_RISKS: JSON.stringify({ customRisks: { a: { instructions: "x" } } }),
      }),
    ).toThrow(/requires explicit reviewAt and denyAt/);
  });
});
