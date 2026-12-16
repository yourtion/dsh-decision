import { Context } from "@deepseek-ai/cordis";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveConfig, type Config } from "./config.js";
import { DecisionRuntime } from "./service.js";
import { installPanel, ReviewStats, type PanelData } from "./panel.js";
import DecisionLayer from "./index.js";

describe("review statistics", () => {
  it("keeps policy and host approvals separate and omits identifiers", () => {
    const stats = new ReviewStats();
    expect(stats.snapshot()).toMatchObject({
      rate: null,
      avg: null,
      p95: null,
      approvalRate: null,
    });
    const base = {
      time: "",
      host: "dsh",
      permission: "auto",
      mode: "enforce",
      sessionId: "private",
    } as const;
    ["allow", "deny", "review", "error"].forEach((action, i) =>
      stats.add({ ...base, seam: "guardrail", action, durationMs: i * 100 }),
    );
    for (const action of ["allowed-once", "rejected", "cancelled", "unavailable"])
      stats.add({ ...base, seam: "approval", action, durationMs: 40 });
    stats.add({ ...base, seam: "approval", permission: "machine", action: "rejected" });
    stats.add({ ...base, seam: "routing", action: "allow" });
    expect(stats.snapshot()).toEqual({
      total: 4,
      allowed: 1,
      denied: 1,
      review: 1,
      errors: 1,
      rate: 25,
      avg: 150,
      p95: 300,
      approved: 1,
      rejected: 1,
      cancelled: 1,
      unavailable: 1,
      approvalRate: 50,
      approvalAvg: 40,
    });
    for (let i = 1; i <= 1000; i++)
      stats.add({ ...base, seam: "guardrail", action: "allow", durationMs: i });
    expect(stats.snapshot()).toMatchObject({ total: 1000, rate: 100, p95: 950, approved: 1 });
  });
});

let ctx: Context;
afterEach(async () => {
  await ctx?.fiber.dispose();
});

async function setup({
  initialConfig,
  readOnly = false,
  conflict = false,
  withCredentials = false,
  rejectEdit = false,
  withPluginProvider = false,
}: {
  initialConfig?: Config;
  readOnly?: boolean;
  conflict?: boolean;
  withCredentials?: boolean;
  rejectEdit?: boolean;
  withPluginProvider?: boolean;
} = {}) {
  ctx = new Context();
  let current: Config = initialConfig ?? {
    provider: "vercel-jev",
    mode: "shadow",
    audit: { path: "/private" },
    guardrail: { allowBelow: 0.2 },
    providers: {
      "vercel-jev": { preset: "vercel-jev" },
    },
  };
  const spec = resolveConfig(current);
  const runtime = new DecisionRuntime(spec);
  for (const profile of Object.values(spec.providers)) {
    runtime.bindConfiguredProfile(profile, () => fetch);
  }
  if (withPluginProvider) {
    runtime.registerProvider({
      id: "plugin-local",
      model: "local-guard",
      capabilities: () => ({ binary: true, categorical: false, ordinal: false }),
      evaluate: async () => {
        throw new Error("unused");
      },
    });
  }

  let handler: (request: Request) => Promise<Response>;
  const keys = new Map<string, string>();
  const credentials = {
    resolve: vi.fn(async (ref: string) => (keys.has(ref) ? { value: keys.get(ref)! } : undefined)),
    describe: vi.fn(async (ref: string) => ({
      configured: keys.has(ref),
      writable: true,
      ...(keys.has(ref) ? { source: "file", masked: "••••1234" } : {}),
    })),
    set: vi.fn(async (ref: string, key: string) => {
      keys.set(ref, key);
    }),
    unset: vi.fn(async (ref: string) => {
      keys.delete(ref);
    }),
  };
  if (withCredentials) ctx.provide("credentials", credentials);
  ctx.provide("connection", {
    fetch: {
      register(route) {
        handler = route.fetch;
        return async () => {};
      },
    },
  });
  if (!readOnly)
    ctx.provide("configEditor", {
      async edit(_entry, change) {
        const next = change(current);
        if (rejectEdit) throw new Error("editor rejected write");
        current = next;
      },
    });
  ctx.provide("permissionPresets", { names: conflict ? ["auto"] : [] });
  for (const key of ["sessions", "tools", "approval", "workingDirectory"]) ctx.provide(key, {});
  await ctx.plugin(function panel(host: Context) {
    Object.defineProperty(host.fiber, "entry", {
      value: { options: { id: "decision", config: current } },
    });
    installPanel(host, runtime, spec, new ReviewStats(), () => false);
  });
  const url = "http://localhost/api/dsh-decision";
  const read = async (): Promise<PanelData> => (await handler!(new Request(url))).json();
  const data = await read();
  const post = (values: object, revision = data.revision) =>
    handler!(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-decision-revision": revision },
        body: JSON.stringify(values),
      }),
    );
  const saveSettings = (values: object, revision = data.revision) =>
    post({ ...data.config, ...values }, revision);
  return { data, post, saveSettings, read, current: () => current, credentials, keys };
}

const auto = { permission: "auto", enforcement: "enforce", onFailure: "deny" };

describe("native Decision settings", () => {
  it("exposes protocols, presets, built-in and plugin providers without leaking secrets", async () => {
    const t = await setup({
      initialConfig: {
        provider: "openai-inline",
        mode: "shadow",
        providers: {
          "openai-inline": {
            preset: "openai",
            apiKey: "old-inline-secret",
          },
        },
      },
      withCredentials: true,
      withPluginProvider: true,
    });
    expect(t.data.protocols.map((p) => p.id)).toEqual([
      "systemone",
      "openai-decisions",
      "openrouter-decisions",
      "gemini-decisions",
    ]);
    expect(t.data.presets.map((p) => p.id)).toEqual([
      "vercel-jev",
      "typesafe-jev",
      "openai",
      "openrouter",
      "gemini",
    ]);
    expect(t.data.providers).toHaveLength(2);
    expect(t.data.providers[0]).toMatchObject({
      id: "openai-inline",
      source: "builtin",
      protocol: "openai-decisions",
      key: { configured: true, source: "inline", writable: true },
    });
    expect(t.data.providers[1]).toMatchObject({
      id: "plugin-local",
      source: "plugin",
      model: "local-guard",
      binary: true,
    });
    expect(JSON.stringify(t.data)).not.toContain("old-inline-secret");
    expect(t.credentials.resolve).not.toHaveBeenCalled();
  });

  it("creates, updates, migrates keys, unsets keys, and deletes inactive providers", async () => {
    const t = await setup({
      initialConfig: {
        provider: "openai-inline",
        mode: "shadow",
        providers: {
          "openai-inline": {
            preset: "openai",
            apiKey: "old-inline-secret",
            timeoutMs: 4_000,
          },
        },
      },
      withCredentials: true,
      withPluginProvider: true,
    });

    // Rejects modifying inline provider connection without migrating secret to credentials service
    expect(
      (
        await t.post({
          action: "save-provider",
          id: "openai-inline",
          preset: "openai",
          protocol: "openai-decisions",
          baseUrl: "https://decisions.example/v1/",
          model: "decisions-model",
        })
      ).status,
    ).toBe(409);

    // Rejects overwriting an external plugin provider id
    expect(
      (
        await t.post({
          action: "save-provider",
          id: "plugin-local",
          protocol: "systemone",
          baseUrl: "https://example.test",
          model: "m",
        })
      ).status,
    ).toBe(409);

    // Migrates inline secret and strips plaintext apiKey from saved config
    expect(
      (
        await t.post({
          action: "save-provider",
          id: "openai-inline",
          preset: "openai",
          protocol: "openai-decisions",
          baseUrl: "https://decisions.example/v1/",
          model: "decisions-model",
          apiKey: "stored-secret-1234",
        })
      ).status,
    ).toBe(200);
    const updated = t.current().providers!["openai-inline"]!;
    expect(updated).toEqual({
      preset: "openai",
      protocol: "openai-decisions",
      baseUrl: "https://decisions.example/v1",
      model: "decisions-model",
      timeoutMs: 4_000,
      apiKeyEnv: expect.stringMatching(/^DSH_DECISION_OPENAI_INLINE_/),
    });
    expect(t.keys.get(updated.apiKeyEnv!)).toBe("stored-secret-1234");
    // Second write before plugin reload is rejected as stale
    expect(
      (
        await t.post({
          action: "delete-provider",
          id: "openai-inline",
        })
      ).status,
    ).toBe(409);
  });

  it("creates, activates, and deletes inactive providers", async () => {
    const t1 = await setup({ withCredentials: true });
    expect(
      (
        await t1.post({
          action: "save-provider",
          id: "my-openrouter",
          preset: "openrouter",
          protocol: "openrouter-decisions",
          baseUrl: "https://openrouter.ai/api/alpha",
          model: "baseten/elephant-1",
          apiKey: "or-secret",
          activate: true,
        })
      ).status,
    ).toBe(200);
    expect(t1.current().provider).toBe("my-openrouter");
    expect(t1.current().providers!["my-openrouter"]).toMatchObject({
      preset: "openrouter",
      protocol: "openrouter-decisions",
      model: "baseten/elephant-1",
      apiKeyEnv: expect.stringMatching(/^DSH_DECISION_MY_OPENROUTER_/),
    });
    expect(t1.keys.get(t1.current().providers!["my-openrouter"]!.apiKeyEnv!)).toBe("or-secret");

    await ctx.fiber.dispose();
    const t2 = await setup({
      initialConfig: {
        provider: "vercel-jev",
        providers: {
          "vercel-jev": { preset: "vercel-jev" },
          "my-openrouter": { preset: "openrouter", model: "baseten/elephant-1" },
        },
      },
    });
    expect((await t2.post({ action: "delete-provider", id: "vercel-jev" })).status).toBe(409);
    expect((await t2.post({ action: "delete-provider", id: "my-openrouter" })).status).toBe(200);
    expect(t2.current().providers!["my-openrouter"]).toBeUndefined();
  });

  it.each([{ baseUrl: "https://new-service.invalid/v1" }, { protocol: "gemini-decisions" }])(
    "requires a new key when the credential destination changes (%o)",
    async (change) => {
      const t = await setup({
        initialConfig: {
          provider: "openai",
          providers: { openai: { preset: "openai", apiKeyEnv: "PREVIOUS_KEY" } },
        },
        withCredentials: true,
      });
      t.keys.set("PREVIOUS_KEY", "existing-key");
      const payload = {
        action: "save-provider",
        id: "openai",
        preset: "openai",
        protocol: "openai-decisions",
        baseUrl: "https://api.openai.com/v1",
        model: "gpt-6-luna",
        ...change,
      };
      expect((await t.post(payload)).status).toBe(409);
      expect(t.current().providers!.openai!.apiKeyEnv).toBe("PREVIOUS_KEY");
      expect(t.credentials.set).not.toHaveBeenCalled();

      expect((await t.post({ ...payload, apiKey: "replacement-key" })).status).toBe(200);
      const ref = t.current().providers!.openai!.apiKeyEnv!;
      expect(ref).not.toBe("PREVIOUS_KEY");
      expect(t.keys.get(ref)).toBe("replacement-key");
      expect(t.keys.get("PREVIOUS_KEY")).toBe("existing-key");
    },
  );

  it("does not inherit a preset key on a different origin and rejects duplicate creates", async () => {
    const t = await setup({
      initialConfig: {
        provider: "openai",
        providers: { openai: { preset: "openai", apiKey: "original-inline-key" } },
      },
    });
    const payload = {
      action: "create-provider",
      id: "openai",
      preset: "openai",
      protocol: "openai-decisions",
      baseUrl: "https://api.openai.com/v1",
      model: "gpt-6-luna",
      activate: true,
    };
    expect((await t.post(payload)).status).toBe(409);
    expect(t.current().providers!.openai!.apiKey).toBe("original-inline-key");
    expect(
      (
        await t.post({
          ...payload,
          id: "custom",
          baseUrl: "https://custom.invalid/v1",
        })
      ).status,
    ).toBe(200);
    expect(resolveConfig(t.current()).providers.custom!.apiKeyEnv).toBeUndefined();
  });

  it("retains an inline key when a legacy save only activates an existing provider", async () => {
    const t = await setup({
      initialConfig: {
        provider: "vercel-jev",
        providers: { openai: { preset: "openai", apiKey: "original-inline-key" } },
      },
    });
    expect(
      (
        await t.post({
          action: "save-provider",
          id: "openai",
          preset: "openai",
          protocol: "openai-decisions",
          baseUrl: "https://api.openai.com/v1",
          model: "gpt-6-luna",
          activate: true,
        })
      ).status,
    ).toBe(200);
    expect(t.current().provider).toBe("openai");
    expect(t.current().providers!.openai!.apiKey).toBe("original-inline-key");
  });

  it("unsets stored keys and rolls back staged keys when config persistence fails", async () => {
    const t1 = await setup({
      initialConfig: {
        provider: "openai",
        providers: {
          openai: { preset: "openai", apiKeyEnv: "DECISION_TEST_KEY" },
        },
      },
      withCredentials: true,
    });
    t1.keys.set("DECISION_TEST_KEY", "existing-key");
    expect((await t1.post({ action: "unset-key", id: "openai" })).status).toBe(200);
    expect(t1.keys.size).toBe(0);

    const t2 = await setup({
      initialConfig: {
        provider: "openai",
        providers: {
          openai: { preset: "openai", apiKeyEnv: "DECISION_TEST_KEY" },
        },
      },
      withCredentials: true,
      rejectEdit: true,
    });
    t2.keys.set("DECISION_TEST_KEY", "existing-key");
    expect(
      (
        await t2.post({
          action: "save-provider",
          id: "openai",
          preset: "openai",
          protocol: "openai-decisions",
          baseUrl: "https://example.invalid/new",
          model: "gpt-6-luna",
          apiKey: "new-key",
        })
      ).status,
    ).toBe(409);
    expect(t2.keys).toEqual(new Map([["DECISION_TEST_KEY", "existing-key"]]));
  });

  it("keeps key management read-only without a host credentials service", async () => {
    const t = await setup({
      initialConfig: {
        provider: "openai",
        providers: {
          openai: { preset: "openai", apiKeyEnv: "DECISION_TEST_KEY" },
        },
      },
    });
    expect(t.data.credentialsAvailable).toBe(false);
    expect(t.data.providers[0]!.key).toMatchObject({ available: false, writable: false });
    expect(
      (
        await t.post({
          action: "save-provider",
          id: "openai",
          preset: "openai",
          protocol: "openai-decisions",
          baseUrl: "https://api.openai.com/v1",
          model: "new-model",
          apiKey: "ignored-secret",
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await t.post({
          action: "save-provider",
          id: "openai",
          preset: "openai",
          protocol: "openai-decisions",
          baseUrl: "https://api.openai.com/v1",
          model: "new-model",
        })
      ).status,
    ).toBe(200);
    expect(t.current().providers!.openai).toMatchObject({ model: "new-model" });
  });

  it("serves the same accumulated statistics after the plugin fiber is recreated", async () => {
    ctx = new Context();
    let fetchHandler: (request: Request) => Promise<Response>;
    ctx.provide("connection", {
      fetch: {
        register(route) {
          fetchHandler = route.fetch;
          return async () => {};
        },
      },
    });
    const config = {
      enforcement: "enforce",
      audit: { enabled: false },
      guardrail: { effectOverrides: { fixture: "internal" } },
    } as const;
    const get = async (): Promise<PanelData> =>
      (await fetchHandler!(new Request("http://localhost/api/dsh-decision"))).json();
    const first = await ctx.plugin(DecisionLayer, config);
    const before = await get();
    await ctx.waterfall(
      "tools/pre-execute",
      {
        name: "fixture",
        definition: { name: "fixture" },
        arguments: {},
        signal: new AbortController().signal,
      },
      async () => ({ kind: "allow" }),
    );
    await first.dispose();
    await ctx.plugin(DecisionLayer, { ...config, timeoutMs: 9_000 });
    const after = await get();
    expect(after.revision).not.toBe(before.revision);
    expect(after.config.timeoutMs).toBe(9_000);
    expect(after.stats.total).toBe(before.stats.total + 1);
    expect(after.stats.allowed).toBe(before.stats.allowed + 1);
  });

  it("uses the host editor and preserves unrelated fields without exposing them", async () => {
    const t = await setup();
    expect(t.data.providers.map((p) => p.id)).toEqual(["vercel-jev"]);
    expect(JSON.stringify(t.data)).not.toContain("/private");
    expect((await t.saveSettings({ ...auto, apiKey: "ignored" })).status).toBe(200);
    expect(t.current()).toMatchObject({
      permission: "auto",
      enforcement: "enforce",
      audit: { path: "/private" },
      guardrail: { allowBelow: 0.2, onFailure: "deny" },
      providers: { "vercel-jev": { preset: "vercel-jev" } },
    });
    expect(t.current()).not.toHaveProperty("apiKey");
    expect(t.current()).not.toHaveProperty("mode");
    expect((await t.saveSettings(auto)).status).toBe(409);
  });

  it("rejects stale saves, missing providers, invalid values and unsafe Auto", async () => {
    const t = await setup();
    expect((await t.saveSettings(auto, "stale")).status).toBe(409);
    for (const value of [{ provider: "unknown" }, { timeoutMs: 0 }, { includeToolContext: "true" }])
      expect((await t.saveSettings(value)).status).toBe(400);
    expect((await t.saveSettings({ ...auto, onFailure: "allow" })).status).toBe(409);
    expect(t.current().mode).toBe("shadow");
  });

  it("respects a competing Auto registration", async () => {
    const t = await setup({ conflict: true });
    expect(t.data.autoAvailable).toBe(false);
    expect((await t.saveSettings(auto)).status).toBe(409);
  });

  it("allows inspection on read-only profiles", async () => {
    const t = await setup({ readOnly: true });
    expect(t.data.writable).toBe(false);
    expect((await t.saveSettings(auto)).status).toBe(403);
  });
});
