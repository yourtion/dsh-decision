import { describe, expect, it } from "vitest";
import { PROVIDER_PRESETS, getProviderPreset, resolveProviderProfile } from "./presets.js";
import { createDefaultProtocolRegistry, ProtocolRegistry } from "./registry.js";
import type { JudgmentProtocol } from "./types.js";

describe("provider presets and protocol registry", () => {
  it("resolves built-in presets by id or explicit preset field and allows field overrides", () => {
    expect(getProviderPreset("vercel-jev")).toBeDefined();
    expect(PROVIDER_PRESETS.map((p) => p.id)).toEqual([
      "vercel-jev",
      "typesafe-jev",
      "openai",
      "openrouter",
      "gemini",
    ]);

    const vercel = resolveProviderProfile(
      "vercel-jev",
      {},
      { env: { AI_GATEWAY_API_KEY: "gw-key" }, requireApiKey: true },
    );
    expect(vercel).toEqual({
      id: "vercel-jev",
      preset: "vercel-jev",
      protocol: "systemone",
      baseUrl: "https://ai-gateway.vercel.sh/typesafe",
      model: "typesafe-ai/jev",
      apiKey: "gw-key",
      apiKeyEnv: "AI_GATEWAY_API_KEY",
      timeoutMs: 30_000,
    });

    const customNamed = resolveProviderProfile(
      "team-openai",
      {
        preset: "openai",
        baseUrl: "https://proxy.example.com/v1/",
        model: "gpt-6-luna-fast",
        timeoutMs: 5_000,
        headers: { "X-Team": "alpha" },
      },
      { env: { OPENAI_API_KEY: "oa-key" }, requireApiKey: true },
    );
    expect(customNamed).toEqual({
      id: "team-openai",
      preset: "openai",
      protocol: "openai-decisions",
      baseUrl: "https://proxy.example.com/v1",
      model: "gpt-6-luna-fast",
      apiKey: "oa-key",
      apiKeyEnv: "OPENAI_API_KEY",
      timeoutMs: 5_000,
      headers: { "X-Team": "alpha" },
    });
  });

  it("supports custom protocol profiles without a preset and validates all fields", () => {
    const custom = resolveProviderProfile(
      "internal-gw",
      {
        protocol: "systemone",
        baseUrl: "https://gw.internal.test/typesafe/",
        model: "jev-custom",
        apiKey: "inline-key",
      },
      { requireApiKey: true },
    );
    expect(custom).toEqual({
      id: "internal-gw",
      protocol: "systemone",
      baseUrl: "https://gw.internal.test/typesafe",
      model: "jev-custom",
      apiKey: "inline-key",
      timeoutMs: 30_000,
    });

    expect(() =>
      resolveProviderProfile("openrouter", {}, { env: { OPENROUTER_API_KEY: "k" } }),
    ).toThrow(/model/);
    expect(() => resolveProviderProfile("openai", {}, { env: {}, requireApiKey: true })).toThrow(
      /OPENAI_API_KEY/,
    );
    expect(() =>
      resolveProviderProfile("bad", {
        protocol: "systemone",
        baseUrl: "ftp://bad.example.com",
        model: "m",
      }),
    ).toThrow(/baseUrl/);
    expect(() =>
      resolveProviderProfile("bad", {
        protocol: "systemone",
        baseUrl: "https://user:pass@bad.example.com",
        model: "m",
      }),
    ).toThrow(/baseUrl/);
    expect(() =>
      resolveProviderProfile("bad", {
        protocol: "systemone",
        baseUrl: "https://ok.example.com",
        model: "m",
        headers: { Authorization: "Bearer hijack" },
      }),
    ).toThrow(/managed by the protocol/);
  });

  it("registers and disposes custom protocols and creates providers from profiles", async () => {
    const registry = createDefaultProtocolRegistry();
    expect(registry.list().map((p) => p.id)).toEqual([
      "systemone",
      "openai-decisions",
      "openrouter-decisions",
      "gemini-decisions",
    ]);

    const profile = resolveProviderProfile("openai", { apiKey: "k" });
    const provider = registry.createProvider(profile);
    expect(provider.id).toBe("openai");
    expect(provider.model).toBe("gpt-6-luna");

    const customProtocol: JudgmentProtocol = {
      id: "custom-proto",
      label: "Custom Proto",
      probabilitySource: "native",
      authMode: "optional",
      defaultTimeoutMs: 4_000,
      createProvider: (conn) => ({
        id: conn.id,
        model: conn.model,
        capabilities: () => ({ binary: true, categorical: false, ordinal: false }),
        evaluate: async () => ({
          provider: conn.id,
          model: conn.model,
          answers: { q: { kind: "binary", probability: 0.4 } },
        }),
      }),
    };
    const dispose = registry.register(customProtocol);
    expect(() => registry.register(customProtocol)).toThrow(/duplicate/);

    const customProvider = registry.createProvider(
      resolveProviderProfile("local", {
        protocol: "custom-proto",
        baseUrl: "http://127.0.0.1:8080",
        model: "local-1",
      }),
    );
    expect((await customProvider.evaluate({ state: "x", questions: {} })).provider).toBe("local");

    dispose();
    expect(registry.get("custom-proto")).toBeUndefined();
    expect(new ProtocolRegistry([]).list()).toEqual([]);
  });
});
