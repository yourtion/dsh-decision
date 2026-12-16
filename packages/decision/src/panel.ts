import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Context } from "@deepseek-ai/cordis";
import { resolveConfig, type Config, type ResolvedConfig } from "./config.js";
import {
  credentialService,
  defaultCredentialRef,
  describeProfileCredential,
  isApiKey,
  isCredentialRef,
  type ProfileCredentialStatus,
} from "./dsh-credentials.js";
import {
  PROVIDER_PRESETS,
  getProviderPreset,
  normalizeBaseUrl,
  resolveProviderProfile,
  validateTimeoutMs,
  type ProviderPreset,
  type ProviderProfileConfig,
} from "./protocols/index.js";
import type { DecisionRuntime, ProtocolSummary } from "./service.js";
import type { DecisionTraceRecord } from "./trace/trace.js";

type Sample = Pick<DecisionTraceRecord, "action" | "durationMs">;
const rate = (n: number, total: number) => (total ? Math.round((1000 * n) / total) / 10 : null);

const counts = (records: Sample[], action: string) =>
  records.filter((r) => r.action === action).length;
const times = (records: Sample[]) =>
  records
    .flatMap((r) => (r.durationMs === undefined ? [] : [r.durationMs]))
    .toSorted((a, b) => a - b);
const average = (ms: number[]) =>
  ms.length ? Math.round(ms.reduce((a, b) => a + b, 0) / ms.length) : null;

/** Bound memory and exclude user/session identifiers and tool data from the Web response. */
export class ReviewStats {
  readonly #samples: Sample[] = [];
  readonly #approvals: Sample[] = [];
  add(record: DecisionTraceRecord) {
    const target =
      record.seam === "guardrail"
        ? this.#samples
        : record.seam === "approval" && record.permission === "auto"
          ? this.#approvals
          : undefined;
    if (!target) return;
    target.push({ action: record.action, durationMs: record.durationMs });
    if (target.length > 1000) target.shift();
  }
  snapshot() {
    const samples = this.#samples,
      ms = times(samples),
      approvals = this.#approvals;
    const allowed = counts(samples, "allow"),
      yes = counts(approvals, "allowed-once"),
      no = counts(approvals, "rejected");
    return {
      total: samples.length,
      allowed,
      rate: rate(allowed, samples.length),
      review: counts(samples, "review"),
      denied: counts(samples, "deny"),
      errors: counts(samples, "error"),
      avg: average(ms),
      p95: ms[Math.ceil(ms.length * 0.95) - 1] ?? null,
      approved: yes,
      rejected: no,
      approvalRate: rate(yes, yes + no),
      approvalAvg: average(times(approvals)),
      cancelled: counts(approvals, "cancelled"),
      unavailable: counts(approvals, "unavailable"),
    };
  }
}

const reviewStats = new ReviewStats();

export function sharedReviewStats(): ReviewStats {
  return reviewStats;
}

type Entry = { options: { config?: Config; id: string; name?: string } };
type Editor = { edit(entry: Entry, change: (current: Config) => Config): Promise<void> };
type Connection = {
  fetch: {
    register(route: {
      path: string;
      methods: string[];
      requestBody: "buffered";
      fetch: (request: Request) => Promise<Response>;
    }): () => Promise<void>;
  };
};

export interface PanelProviderEntry {
  readonly id: string;
  readonly source: "builtin" | "plugin";
  readonly model?: string;
  readonly preset?: string;
  readonly protocol?: string;
  readonly baseUrl?: string;
  readonly timeoutMs?: number;
  readonly binary: boolean;
  readonly categorical: boolean;
  readonly ordinal: boolean;
  readonly registered: boolean;
  readonly key?: ProfileCredentialStatus;
}

function fields(spec: ResolvedConfig) {
  return {
    provider: spec.provider,
    timeoutMs: spec.timeoutMs,
    permission: spec.permission,
    enforcement: spec.enforcement,
    onFailure: spec.guardrail.onFailure,
    reviewPolicy: spec.guardrail.reviewPolicy,
    includeToolContext: spec.guardrail.includeToolContext ?? false,
  };
}
export type PanelConfig = ReturnType<typeof fields>;
export type PanelData = {
  revision: string;
  writable: boolean;
  credentialsAvailable: boolean;
  credentialsWritable: boolean;
  config: PanelConfig;
  providers: PanelProviderEntry[];
  protocols: readonly ProtocolSummary[];
  presets: readonly ProviderPreset[];
  stats: ReturnType<ReviewStats["snapshot"]>;
  autoAvailable: boolean;
};

type SaveProviderInput = {
  action: "save-provider" | "create-provider";
  id: string;
  preset?: string;
  protocol: string;
  baseUrl: string;
  model: string;
  timeoutMs?: number;
  apiKey?: string;
  activate?: boolean;
};

function parseSaveProvider(
  body: Record<string, unknown>,
  protocols: readonly ProtocolSummary[],
): SaveProviderInput | undefined {
  const { action, id, preset, protocol, baseUrl, model, timeoutMs, apiKey, activate } = body;
  if (action !== "save-provider" && action !== "create-provider") return;
  if (typeof id !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(id.trim())) return;
  const trimmedId = id.trim();
  if (typeof protocol !== "string" || !protocols.some((p) => p.id === protocol)) return;
  let normalizedUrl: string;
  try {
    if (typeof baseUrl !== "string") return;
    normalizedUrl = normalizeBaseUrl(baseUrl.trim(), trimmedId);
  } catch {
    return;
  }
  if (typeof model !== "string" || !model.trim() || model.length > 256) return;
  let validPreset: string | undefined;
  if (preset !== undefined && preset !== "") {
    if (typeof preset !== "string" || !getProviderPreset(preset)) return;
    validPreset = preset;
  }
  let validTimeout: number | undefined;
  if (timeoutMs !== undefined) {
    if (typeof timeoutMs !== "number") return;
    try {
      validTimeout = validateTimeoutMs(timeoutMs, trimmedId);
    } catch {
      return;
    }
  }
  if (
    apiKey !== undefined &&
    (typeof apiKey !== "string" || apiKey.length > 8192 || !isApiKey(apiKey))
  ) {
    return;
  }
  if (activate !== undefined && typeof activate !== "boolean") return;
  return {
    action,
    id: trimmedId,
    ...(validPreset ? { preset: validPreset } : {}),
    protocol,
    baseUrl: normalizedUrl,
    model: model.trim(),
    ...(validTimeout !== undefined ? { timeoutMs: validTimeout } : {}),
    ...(apiKey !== undefined ? { apiKey } : {}),
    ...(activate !== undefined ? { activate } : {}),
  };
}

function update(current: Config, values: PanelConfig): Config {
  const next: Config = {
    ...current,
    provider: values.provider,
    timeoutMs: values.timeoutMs,
    permission: values.permission,
    enforcement: values.enforcement,
    guardrail: {
      ...current.guardrail,
      includeToolContext: values.includeToolContext,
      onFailure: values.onFailure,
      reviewPolicy: values.reviewPolicy,
    },
  };
  // The legacy mode is an alias. Explicit machine approval must follow mode changes.
  const { mode: _mode, ...rest } = next;
  const result = {
    ...rest,
    ...(values.permission !== current.permission
      ? { approval: { ...current.approval, enabled: values.permission === "machine" } }
      : {}),
  };
  resolveConfig(result);
  return result;
}

const json = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: { "Cache-Control": "no-store" } });

async function buildProviderEntries(
  host: Context,
  runtime: DecisionRuntime,
  spec: ResolvedConfig,
  writable: boolean,
): Promise<PanelProviderEntry[]> {
  const activeProviders = runtime.availableProviders();
  const byId = new Map(activeProviders.map((item) => [item.id, item]));
  const builtinEntries = await Promise.all(
    Object.values(spec.providers).map(async (profile) => {
      const live = byId.get(profile.id);
      const key = await describeProfileCredential(host, profile, writable);
      const kinds = profile.questionKinds;
      return {
        id: profile.id,
        source: "builtin" as const,
        model: profile.model,
        ...(profile.preset ? { preset: profile.preset } : {}),
        protocol: profile.protocol,
        baseUrl: profile.baseUrl,
        timeoutMs: profile.timeoutMs,
        binary: live ? live.binary : !kinds || kinds.includes("binary"),
        categorical: live ? live.categorical : !kinds || kinds.includes("categorical"),
        ordinal: live ? live.ordinal : !kinds || kinds.includes("ordinal"),
        registered: !!live,
        key,
      } satisfies PanelProviderEntry;
    }),
  );
  const pluginEntries: PanelProviderEntry[] = activeProviders
    .filter((item) => item.source === "plugin")
    .map((item) => ({
      id: item.id,
      source: "plugin",
      ...(item.model === undefined ? {} : { model: item.model }),
      binary: item.binary,
      categorical: item.categorical,
      ordinal: item.ordinal,
      registered: true,
    }));
  return [...builtinEntries, ...pluginEntries];
}

export function installPanel(
  ctx: Context,
  runtime: DecisionRuntime,
  spec: ResolvedConfig,
  stats: ReviewStats,
  ownsAuto?: () => boolean,
) {
  const entry: Entry | undefined = Reflect.get(ctx.fiber, "entry");
  const original = structuredClone(entry?.options.config ?? {});
  const revision = randomUUID();
  let saving = false;
  ctx.inject(["connection"], (host) => {
    const connection: Connection = host.get("connection");
    // Exact connection routes are authenticated and owner-only in dsh 0.3.
    host.effect(
      () =>
        connection.fetch.register({
          path: "/api/dsh-decision",
          methods: ["GET", "POST"],
          requestBody: "buffered",
          async fetch(request) {
            const editor: Editor | undefined = host.get("configEditor");
            const writable = !!editor && !!entry;
            const service = credentialService(host);
            const protocols = runtime.availableProtocols();
            const presets = host.get("permissionPresets");
            const autoAvailable =
              spec.permission === "auto"
                ? (ownsAuto?.() ?? false)
                : !!presets &&
                  !presets.names.includes("auto") &&
                  ["sessions", "tools", "approval", "workingDirectory"].every(
                    (key) => !!host.get(key),
                  );

            if (request.method === "GET") {
              const probe = await service
                ?.describe(defaultCredentialRef(spec.provider))
                .catch(() => undefined);
              return json({
                revision,
                writable,
                credentialsAvailable: !!service,
                credentialsWritable: writable && probe?.writable === true,
                config: fields(spec),
                providers: await buildProviderEntries(host, runtime, spec, writable),
                protocols,
                presets: PROVIDER_PRESETS,
                stats: stats.snapshot(),
                autoAvailable,
              } satisfies PanelData);
            }

            if (!editor || !entry) return json({ error: "当前 Profile 只读。" }, 403);
            if (
              request.headers.get("content-type") !== "application/json" ||
              request.headers.get("x-decision-revision") !== revision
            )
              return json({ error: "配置已更新，请刷新后重试。" }, 409);

            const body = await request.json().catch(() => null);
            if (!body || typeof body !== "object") {
              return json({ error: "请求体格式无效。" }, 400);
            }
            const record = body as Record<string, unknown>;

            if (record.action === "save-provider" || record.action === "create-provider") {
              const change = parseSaveProvider(record, protocols);
              if (!change) {
                return json(
                  { error: "请检查 Provider 名称、协议、接口地址、模型或密钥格式。" },
                  400,
                );
              }
              if (
                runtime
                  .availableProviders()
                  .some((item) => item.id === change.id && item.source === "plugin")
              ) {
                return json({ error: "此 Provider ID 由外部扩展包提供，不能覆盖。" }, 409);
              }
              if (saving) return json({ error: "正在保存，请稍后重试。" }, 409);
              const rawExisting =
                original.providers && Object.hasOwn(original.providers, change.id)
                  ? original.providers[change.id]
                  : undefined;
              if (change.action === "create-provider" && rawExisting) {
                return json({ error: "此 Provider ID 已存在，请使用其他名称。" }, 409);
              }
              const existingResolved = rawExisting ? spec.providers[change.id] : undefined;
              const inline = !!rawExisting?.apiKey?.trim();
              const preset = change.preset ? getProviderPreset(change.preset) : undefined;
              const origin = new URL(change.baseUrl).origin;
              const destinationChanged =
                existingResolved !== undefined &&
                (change.protocol !== existingResolved.protocol ||
                  origin !== new URL(existingResolved.baseUrl).origin);
              const presetMatches =
                preset?.protocol === change.protocol && new URL(preset.baseUrl).origin === origin;
              const existingRef = rawExisting
                ? (rawExisting.apiKeyEnv ?? existingResolved?.apiKeyEnv)
                : presetMatches
                  ? preset?.apiKeyEnv
                  : undefined;
              const changed =
                !existingResolved ||
                change.protocol !== existingResolved.protocol ||
                change.baseUrl !== existingResolved.baseUrl ||
                change.model !== existingResolved.model ||
                change.preset !== existingResolved.preset ||
                (change.timeoutMs !== undefined && change.timeoutMs !== existingResolved.timeoutMs);

              if (
                !change.apiKey &&
                destinationChanged &&
                (inline || existingRef || rawExisting?.headers)
              ) {
                return json({ error: "连接的协议或服务来源已变更，请为新连接输入密钥。" }, 409);
              }
              if (!change.apiKey && inline && changed) {
                return json(
                  {
                    error: "请先把现有内联密钥迁移到宿主凭证服务。可以输入密钥并一起保存连接设置。",
                  },
                  409,
                );
              }

              const staged =
                change.apiKey !== undefined &&
                (!rawExisting ||
                  changed ||
                  inline ||
                  !existingRef ||
                  !isCredentialRef(existingRef));
              const nextRef = staged
                ? `DSH_DECISION_${
                    change.id
                      .replace(/[^A-Za-z0-9]+/g, "_")
                      .replace(/^_+|_+$/g, "")
                      .toUpperCase() || "PROVIDER"
                  }_${randomUUID().replaceAll("-", "").toUpperCase()}`
                : existingRef;

              saving = true;
              try {
                if (change.apiKey) {
                  if (!nextRef || !service || !(await service.describe(nextRef)).writable) {
                    return json({ error: "密钥管理不可用。" }, 403);
                  }
                  await service.set(nextRef, change.apiKey);
                }
                if (!rawExisting || changed || staged || change.activate) {
                  try {
                    await editor.edit(entry, (current) => {
                      if (!isDeepStrictEqual(current, original)) throw new Error("stale config");
                      const prevProfile = current.providers?.[change.id] ?? {};
                      const {
                        apiKey: previousInlineKey,
                        apiKeyEnv: _previousRef,
                        headers: previousHeaders,
                        preset: _prevPreset,
                        timeoutMs: _prevTimeout,
                        ...restProfile
                      } = prevProfile;
                      const nextProfile: ProviderProfileConfig = {
                        ...restProfile,
                        ...(change.preset ? { preset: change.preset } : {}),
                        protocol: change.protocol,
                        baseUrl: change.baseUrl,
                        model: change.model,
                        ...(change.timeoutMs !== undefined
                          ? { timeoutMs: change.timeoutMs }
                          : _prevTimeout !== undefined
                            ? { timeoutMs: _prevTimeout }
                            : {}),
                        ...(!change.apiKey && previousInlineKey
                          ? { apiKey: previousInlineKey }
                          : {}),
                        ...(!destinationChanged && previousHeaders
                          ? { headers: previousHeaders }
                          : {}),
                        // An empty reference disables the preset's implicit environment key.
                        ...(nextRef !== undefined || change.preset
                          ? { apiKeyEnv: nextRef ?? "" }
                          : {}),
                      };
                      // Ensure the profile itself resolves cleanly before writing.
                      resolveProviderProfile(change.id, nextProfile, {
                        requireApiKey: false,
                        requireModel: true,
                      });
                      const nextConfig: Config = {
                        ...current,
                        ...(change.activate ? { provider: change.id } : {}),
                        providers: {
                          ...current.providers,
                          [change.id]: nextProfile,
                        },
                      };
                      resolveConfig(nextConfig);
                      return nextConfig;
                    });
                  } catch {
                    if (staged && nextRef) await service?.unset(nextRef);
                    return json({ error: "保存 Provider 配置失败，请刷新后重试。" }, 409);
                  }
                }
                return json({ ok: true });
              } finally {
                saving = false;
              }
            }

            if (record.action === "delete-provider") {
              const id = typeof record.id === "string" ? record.id.trim() : "";
              if (!id || !original.providers || !Object.hasOwn(original.providers, id)) {
                return json({ error: "未找到指定的 Provider 配置。" }, 404);
              }
              if (id === spec.provider) {
                return json({ error: "不能删除当前正在使用的 Provider。" }, 409);
              }
              if (saving) return json({ error: "正在保存，请稍后重试。" }, 409);
              saving = true;
              try {
                await editor.edit(entry, (current) => {
                  if (!isDeepStrictEqual(current, original)) throw new Error("stale config");
                  const nextProviders = { ...current.providers };
                  delete nextProviders[id];
                  const nextConfig: Config = { ...current, providers: nextProviders };
                  resolveConfig(nextConfig);
                  return nextConfig;
                });
                return json({ ok: true });
              } catch {
                return json({ error: "删除 Provider 失败，请刷新后重试。" }, 409);
              } finally {
                saving = false;
              }
            }

            if (record.action === "unset-key") {
              const id = typeof record.id === "string" ? record.id.trim() : "";
              const rawProfile = id ? original.providers?.[id] : undefined;
              const resolvedProfile = id ? spec.providers[id] : undefined;
              const ref = rawProfile?.apiKeyEnv ?? resolvedProfile?.apiKeyEnv;
              const inline = !!rawProfile?.apiKey?.trim();
              if (
                !service ||
                inline ||
                !ref ||
                !isCredentialRef(ref) ||
                !(await service.describe(ref)).writable
              ) {
                return json({ error: "此密钥无法通过宿主删除。" }, 403);
              }
              if (saving) return json({ error: "正在保存，请稍后重试。" }, 409);
              saving = true;
              try {
                await service.unset(ref);
                return json({ ok: true });
              } finally {
                saving = false;
              }
            }

            const v = body as PanelConfig | null;
            const liveProviders = runtime.availableProviders();
            if (
              !v ||
              !liveProviders.some((p) => p.binary && p.id === v.provider) ||
              !["auto", "native", "machine"].includes(v.permission) ||
              !["enforce", "shadow"].includes(v.enforcement) ||
              !["ask", "deny", "allow"].includes(v.onFailure) ||
              !["block", "log"].includes(v.reviewPolicy ?? "block") ||
              !Number.isSafeInteger(v.timeoutMs) ||
              v.timeoutMs < 1 ||
              v.timeoutMs > 2147483647 ||
              typeof v.includeToolContext !== "boolean"
            )
              return json({ error: "请检查 Provider、权限与超时设置。" }, 400);
            if (v.permission === "auto" && !autoAvailable)
              return json(
                { error: "Auto 不可用，请确认权限服务已加载并关闭其他 Auto 插件。" },
                409,
              );
            if (saving) return json({ error: "正在保存，请稍后重试。" }, 409);
            saving = true;
            try {
              await editor.edit(entry, (current) => {
                if (!isDeepStrictEqual(current, original)) throw new Error("stale config");
                return update(current, v);
              });
              return json({ ok: true });
            } catch {
              return json(
                { error: "保存失败，请刷新并检查 Profile 覆盖项、工具过滤及风险配置。" },
                409,
              );
            } finally {
              saving = false;
            }
          },
        }),
      "Decision plugin settings",
    );
  });
}
