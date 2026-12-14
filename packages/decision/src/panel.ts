import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Context } from "@deepseek-ai/cordis";
import { resolveConfig, type Config, type ResolvedConfig } from "./config.js";
import type { DecisionRuntime } from "./service.js";
import type { DecisionTraceRecord } from "./trace/trace.js";
import { createProviderPanel, type PanelConnection } from "./provider-panel.js";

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

function fields(spec: ResolvedConfig) {
  return {
    provider: spec.provider,
    timeoutMs: spec.timeoutMs,
    permission: spec.permission,
    enforcement: spec.enforcement,
    onFailure: spec.guardrail.onFailure,
    includeToolContext: spec.guardrail.includeToolContext ?? false,
  };
}
export type PanelConfig = ReturnType<typeof fields>;
export type PanelData = {
  revision: string;
  writable: boolean;
  config: PanelConfig;
  providers: ReturnType<DecisionRuntime["availableProviders"]>;
  connections: PanelConnection[];
  stats: ReturnType<ReviewStats["snapshot"]>;
  autoAvailable: boolean;
};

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
  const connections = createProviderPanel();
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
            const providers = runtime.availableProviders();
            const presets = host.get("permissionPresets");
            const autoAvailable =
              spec.permission === "auto"
                ? (ownsAuto?.() ?? false)
                : !!presets &&
                  !presets.names.includes("auto") &&
                  ["sessions", "tools", "approval", "workingDirectory"].every(
                    (key) => !!host.get(key),
                  );
            if (request.method === "GET")
              return json({
                revision,
                writable: !!editor && !!entry,
                config: fields(spec),
                providers,
                connections: await connections.read(host),
                stats: stats.snapshot(),
                autoAvailable,
              } satisfies PanelData);
            if (!editor || !entry) return json({ error: "当前 Profile 只读。" }, 403);
            if (
              request.headers.get("content-type") !== "application/json" ||
              request.headers.get("x-decision-revision") !== revision
            )
              return json({ error: "配置已更新，请刷新后重试。" }, 409);
            const body = await request.json().catch(() => null);
            if (body && typeof body === "object" && Object.hasOwn(body, "connection")) {
              if (saving) return json({ error: "正在保存，请稍后重试。" }, 409);
              saving = true;
              try {
                return await connections.write(host, body.connection, (id) =>
                  runtime.availableProviders().some((provider) => provider.id === id),
                );
              } catch {
                return json({ error: "无法更新宿主连接或密钥。请刷新后核对状态。" }, 409);
              } finally {
                saving = false;
              }
            }
            const v = body as PanelConfig | null;
            if (
              !v ||
              !providers.some((p) => p.binary && p.id === v.provider) ||
              !["auto", "native", "machine"].includes(v.permission) ||
              !["enforce", "shadow"].includes(v.enforcement) ||
              !["ask", "deny", "allow"].includes(v.onFailure) ||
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
