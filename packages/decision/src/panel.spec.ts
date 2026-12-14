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
  readOnly = false,
  conflict = false,
  connectionConfig,
  withCredentials = false,
  rejectConnectionEdit = false,
}: {
  readOnly?: boolean;
  conflict?: boolean;
  connectionConfig?: Record<string, unknown>;
  withCredentials?: boolean;
  rejectConnectionEdit?: boolean;
} = {}) {
  ctx = new Context();
  let current: Config = {
    mode: "shadow",
    audit: { path: "/private" },
    guardrail: { allowBelow: 0.2 },
  };
  const spec = resolveConfig(current);
  const runtime = new DecisionRuntime(spec);
  runtime.registerProvider({
    id: "jev",
    model: "test",
    capabilities: () => ({ binary: true, categorical: false, ordinal: false }),
    evaluate: async () => {
      throw new Error("unused");
    },
  });
  let handler: (request: Request) => Promise<Response>;
  const providerEntry = connectionConfig && {
    options: { name: "@techs/dsh-decision-openai", config: connectionConfig },
    fiber: { update: vi.fn(async () => {}) },
  };
  const keys = new Map<string, string>();
  const credentials = {
    resolve: vi.fn(async (ref: string) => (keys.has(ref) ? { value: keys.get(ref) } : undefined)),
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
      entries: () => (providerEntry ? [providerEntry] : []),
      async edit(_entry, change) {
        current = change(current);
      },
      async editRow(entry, change) {
        expect(entry).toBe(providerEntry);
        const next = change(providerEntry!.options.config);
        if (rejectConnectionEdit) throw new Error("adapter failed to reload");
        providerEntry!.options.config = next;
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
    handler(
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-decision-revision": revision },
        body: JSON.stringify({ ...data.config, ...values }),
      }),
    );
  return { data, post, read, current: () => current, providerEntry, credentials, keys };
}
const auto = { permission: "auto", enforcement: "enforce", onFailure: "deny" };
describe("native Decision settings", () => {
  it("configures a provider that failed to register and never persists or returns key values", async () => {
    const t = await setup({
      connectionConfig: { apiKey: "old-inline-secret", timeoutMs: 35 },
      withCredentials: true,
    });
    const [connection] = t.data.connections;
    expect(t.data.providers.map((provider) => provider.id)).toEqual(["jev"]);
    expect(connection).toMatchObject({
      id: "openai",
      key: { configured: true, source: "inline", writable: true },
    });
    expect(JSON.stringify(t.data)).not.toContain("old-inline-secret");
    const change = {
      id: connection.id,
      revision: connection.revision,
      kind: "save",
      baseUrl: "https://decisions.example/v1/",
      model: "decisions-model",
    };
    expect((await t.post({ connection: change })).status).toBe(409);
    expect((await t.post({ connection: { ...change, apiKey: "stored-secret-1234" } })).status).toBe(
      200,
    );
    const raw = t.providerEntry!.options.config;
    expect(raw).toEqual({
      baseUrl: "https://decisions.example/v1",
      model: "decisions-model",
      apiKeyEnv: expect.stringMatching(/^DSH_DECISION_OPENAI_/),
      timeoutMs: 35,
    });
    expect(t.keys.get(String(raw.apiKeyEnv))).toBe("stored-secret-1234");
    const status = await t.read();
    expect(status.connections[0]?.key).toMatchObject({
      configured: true,
      source: "file",
      masked: "••••1234",
      removable: true,
    });
    expect(JSON.stringify(status)).not.toContain("stored-secret-1234");
    expect(t.credentials.resolve).not.toHaveBeenCalled();
    expect((await t.post({ connection: { ...change, kind: "unset" } })).status).toBe(409);
    expect(
      (
        await t.post({
          connection: { ...change, kind: "unset", revision: status.connections[0]!.revision },
        })
      ).status,
    ).toBe(200);
    expect(t.keys.size).toBe(0);
    expect(t.providerEntry!.options.config).toEqual(raw);
  });

  it("retains a configured reference for key-only saves and retries a failed provider", async () => {
    const t = await setup({
      connectionConfig: { apiKeyEnv: "DECISION_TEST_KEY" },
      withCredentials: true,
    });
    const [connection] = t.data.connections;
    const response = await t.post({
      connection: {
        id: connection.id,
        revision: connection.revision,
        kind: "save",
        baseUrl: connection.baseUrl,
        model: connection.model,
        apiKey: "stored-secret",
      },
    });
    expect(response.status).toBe(200);
    expect(t.credentials.set).toHaveBeenCalledWith("DECISION_TEST_KEY", "stored-secret");
    expect(t.providerEntry!.options.config).toEqual({ apiKeyEnv: "DECISION_TEST_KEY" });
    expect(t.providerEntry!.fiber.update).toHaveBeenCalledWith(
      { apiKeyEnv: "DECISION_TEST_KEY" },
      true,
    );
  });

  it("removes a staged key when connection persistence rejects the write", async () => {
    const t = await setup({
      connectionConfig: { apiKeyEnv: "DECISION_TEST_KEY" },
      withCredentials: true,
      rejectConnectionEdit: true,
    });
    t.keys.set("DECISION_TEST_KEY", "existing-key");
    const [connection] = t.data.connections;
    const response = await t.post({
      connection: {
        id: connection.id,
        revision: connection.revision,
        kind: "save",
        baseUrl: "https://example.invalid/new",
        model: connection.model,
        apiKey: "new-key",
      },
    });
    expect(response.status).toBe(409);
    expect(t.keys).toEqual(new Map([["DECISION_TEST_KEY", "existing-key"]]));
    expect(t.providerEntry!.options.config).toEqual({ apiKeyEnv: "DECISION_TEST_KEY" });
  });

  it("keeps key management read-only without a host credentials service", async () => {
    const t = await setup({ connectionConfig: { apiKeyEnv: "DECISION_TEST_KEY" } });
    const [connection] = t.data.connections;
    expect(connection.key).toMatchObject({ available: false, writable: false });
    const change = {
      id: connection.id,
      revision: connection.revision,
      kind: "save",
      baseUrl: connection.baseUrl,
      model: "new-model",
    };
    expect((await t.post({ connection: { ...change, apiKey: "ignored-secret" } })).status).toBe(
      403,
    );
    expect((await t.post({ connection: change })).status).toBe(200);
    expect(t.providerEntry!.options.config).toMatchObject({ model: "new-model" });
  });
  it("serves the same accumulated statistics after the plugin fiber is recreated", async () => {
    ctx = new Context();
    let fetch: (request: Request) => Promise<Response>;
    ctx.provide("connection", {
      fetch: {
        register(route) {
          fetch = route.fetch;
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
      (await fetch(new Request("http://localhost/api/dsh-decision"))).json();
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
    expect(t.data.providers).toEqual([{ id: "jev", model: "test", binary: true }]);
    expect(JSON.stringify(t.data)).not.toContain("/private");
    expect((await t.post({ ...auto, apiKey: "ignored" })).status).toBe(200);
    expect(t.current()).toMatchObject({
      permission: "auto",
      enforcement: "enforce",
      audit: { path: "/private" },
      guardrail: { allowBelow: 0.2, onFailure: "deny" },
    });
    expect(t.current()).not.toHaveProperty("apiKey");
    expect(t.current()).not.toHaveProperty("mode");
    expect((await t.post(auto)).status).toBe(409);
  });
  it("rejects stale saves, missing providers, invalid values and unsafe Auto", async () => {
    const t = await setup();
    expect((await t.post(auto, "stale")).status).toBe(409);
    for (const value of [{ provider: "unknown" }, { timeoutMs: 0 }, { includeToolContext: "true" }])
      expect((await t.post(value)).status).toBe(400);
    expect((await t.post({ ...auto, onFailure: "allow" })).status).toBe(409);
    expect(t.current().mode).toBe("shadow");
  });
  it("respects a competing Auto registration", async () => {
    const t = await setup({ conflict: true });
    expect(t.data.autoAvailable).toBe(false);
    expect((await t.post(auto)).status).toBe(409);
  });
  it("allows inspection on read-only profiles", async () => {
    const t = await setup({ readOnly: true });
    expect(t.data.writable).toBe(false);
    expect((await t.post(auto)).status).toBe(403);
  });
});
