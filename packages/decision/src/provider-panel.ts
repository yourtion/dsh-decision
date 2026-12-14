import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Context } from "@deepseek-ai/cordis";
import {
  credentialService,
  isApiKey,
  isCredentialRef,
  type CredentialInfo,
} from "./dsh-credentials.js";
import type { DecisionConnectionConfig } from "./judgment.js";

const adapters = [
  { id: "jev", baseUrl: "https://api.typesafe.ai", model: "jev-latest" },
  {
    id: "openai",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-6-luna",
    ref: "OPENAI_API_KEY",
  },
  {
    id: "openrouter",
    baseUrl: "https://openrouter.ai/api/alpha",
    model: "",
    ref: "OPENROUTER_API_KEY",
  },
] as const;

type Adapter = (typeof adapters)[number];
type RawConfig = DecisionConnectionConfig & Readonly<Record<string, unknown>>;
type Entry = {
  readonly options: { readonly name?: string; readonly config?: RawConfig };
  readonly disabled?: boolean;
  readonly fiber?: { update(config: RawConfig, noSave: true): Promise<void> | void };
};
type Editor = {
  entries(): Entry[];
  edit(entry: Entry, change: (config: RawConfig) => RawConfig): Promise<void>;
  editRow?: Editor["edit"];
};

export interface PanelConnection {
  readonly id: string;
  readonly revision: string;
  readonly baseUrl: string;
  readonly model: string;
  readonly reference?: string;
  readonly writable: boolean;
  readonly key: CredentialInfo & { readonly available: boolean; readonly removable: boolean };
}

type ConnectionChange = { id: string; revision: string } & (
  | { kind: "save"; baseUrl: string; model: string; apiKey?: string }
  | { kind: "unset" }
);

const json = (value: object, status = 200) =>
  Response.json(value, { status, headers: { "Cache-Control": "no-store" } });

function endpoint(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2048 || /[\s?#]/.test(value)) return;
  try {
    const url = new URL(value);
    if ((url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password) {
      return value.replace(/\/+$/, "");
    }
  } catch {
    return undefined;
  }
}

function availableRows(host: Context) {
  const editor: Editor | undefined = host.get("configEditor");
  const editable = editor?.entries?.() ?? [];
  const loader: { entries(): Iterable<Entry> } | undefined = host.get("loader");
  const entries = [...new Set([...editable, ...(loader?.entries?.() ?? [])])];
  return adapters.flatMap((adapter) => {
    const matching = entries.filter(
      (entry) => entry.options.name === `@techs/dsh-decision-${adapter.id}`,
    );
    const entry = matching.length === 1 ? matching[0] : undefined;
    return entry ? [{ adapter, entry, editor: editable.includes(entry) ? editor : undefined }] : [];
  });
}

function reference(adapter: Adapter, config: RawConfig): string | undefined {
  return config.apiKeyEnv ?? ("ref" in adapter ? adapter.ref : undefined);
}

function parseChange(value: unknown): ConnectionChange | undefined {
  if (!value || typeof value !== "object") return;
  const input = value as Record<string, unknown>;
  const { id, revision, kind, baseUrl, model, apiKey } = input;
  if (typeof id !== "string" || typeof revision !== "string") return;
  if (kind === "unset") return { id, revision, kind };
  const url = endpoint(baseUrl);
  if (kind !== "save" || !url || typeof model !== "string" || !model.trim() || model.length > 256)
    return;
  if (
    apiKey !== undefined &&
    (typeof apiKey !== "string" || apiKey.length > 8192 || !isApiKey(apiKey))
  )
    return;
  return { id, revision, kind, baseUrl: url, model: model.trim(), apiKey };
}

export function createProviderPanel() {
  const snapshots = new WeakMap<Entry, { config: RawConfig; revision: string }>();
  function snapshot(entry: Entry) {
    const config = entry.options.config ?? {};
    const current = snapshots.get(entry);
    if (current && isDeepStrictEqual(current.config, config)) return current;
    const next = { config: structuredClone(config), revision: randomUUID() };
    snapshots.set(entry, next);
    return next;
  }

  return {
    async read(host: Context): Promise<PanelConnection[]> {
      const service = credentialService(host);
      return Promise.all(
        availableRows(host).map(async ({ adapter, entry, editor }) => {
          const { config, revision } = snapshot(entry);
          const ref = reference(adapter, config);
          const inline = !!config.apiKey?.trim();
          const validRef = ref && isCredentialRef(ref) ? ref : undefined;
          const info = await service
            ?.describe(validRef ?? `DSH_DECISION_${adapter.id.toUpperCase()}_API_KEY`)
            .catch(() => undefined);
          const env = !!(ref && process.env[ref]?.trim());
          return {
            id: adapter.id,
            revision,
            baseUrl: endpoint(config.baseUrl ?? adapter.baseUrl) ?? "",
            model: config.model ?? adapter.model,
            reference: validRef,
            writable: !!editor,
            key: {
              available: !!info,
              writable: !!editor && info?.writable === true,
              removable:
                !inline &&
                !!validRef &&
                !!info?.configured &&
                info.source !== "env" &&
                info.writable,
              configured: inline || (validRef !== undefined && info?.configured === true) || env,
              source: inline
                ? "inline"
                : ((validRef ? info?.source : undefined) ?? (env ? "env" : undefined)),
              masked: !inline && validRef ? info?.masked : undefined,
            },
          } satisfies PanelConnection;
        }),
      );
    },

    async write(host: Context, raw: unknown, active: (id: string) => boolean): Promise<Response> {
      const change = parseChange(raw);
      if (!change) return json({ error: "请检查接口地址、模型和密钥格式。" }, 400);
      const row = availableRows(host).find(({ adapter }) => adapter.id === change.id);
      if (!row?.editor) return json({ error: "当前 Provider 连接配置只读。" }, 403);
      const { adapter, entry, editor } = row;
      const { config, revision } = snapshot(entry);
      if (revision !== change.revision)
        return json({ error: "连接配置已更新，请刷新后重试。" }, 409);
      const service = credentialService(host);
      const ref = reference(adapter, config);
      const inline = !!config.apiKey?.trim();

      if (change.kind === "unset") {
        if (
          !service ||
          inline ||
          !ref ||
          !isCredentialRef(ref) ||
          !(await service.describe(ref)).writable
        ) {
          return json({ error: "此密钥无法通过宿主删除。" }, 403);
        }
        if (snapshot(entry).revision !== revision)
          return json({ error: "连接配置已更新，请刷新后重试。" }, 409);
        await service.unset(ref);
        snapshots.delete(entry);
        return json({ ok: true });
      }

      const changed =
        change.baseUrl !== endpoint(config.baseUrl ?? adapter.baseUrl) ||
        change.model !== (config.model ?? adapter.model);
      if (!change.apiKey && inline && changed) {
        return json(
          { error: "请先把现有内联密钥迁移到宿主凭证服务。可以输入密钥并一起保存连接设置。" },
          409,
        );
      }

      // For a config migration, stage the key under an unused reference. A
      // rejected profile write can then roll it back without touching the old key.
      const staged =
        change.apiKey !== undefined && (changed || inline || !ref || !isCredentialRef(ref));
      const nextRef = staged
        ? `DSH_DECISION_${adapter.id.toUpperCase()}_${randomUUID().replaceAll("-", "").toUpperCase()}`
        : ref;
      if (change.apiKey) {
        if (!nextRef || !service || !(await service.describe(nextRef)).writable) {
          return json({ error: "密钥管理不可用。" }, 403);
        }
        if (snapshot(entry).revision !== revision)
          return json({ error: "连接配置已更新，请刷新后重试。" }, 409);
        await service.set(nextRef, change.apiKey);
      }
      if (changed || staged) {
        try {
          const edit = editor.editRow ?? editor.edit;
          await edit.call(editor, entry, (current) => {
            if (!isDeepStrictEqual(config, current)) throw new Error("stale connection config");
            const { apiKey: _inlineKey, ...rest } = current;
            return {
              ...rest,
              baseUrl: change.baseUrl,
              model: change.model,
              ...(nextRef ? { apiKeyEnv: nextRef } : {}),
            };
          });
        } catch {
          if (staged && nextRef) await service?.unset(nextRef);
          return json({ error: "无法保存连接配置，请检查配置覆盖项和适配器状态。" }, 409);
        }
      } else if (change.apiKey && !active(change.id) && !entry.disabled) {
        try {
          // Cordis update clears the retained startup error before retrying.
          await entry.fiber?.update(config, true);
        } catch {
          // The stored key remains available for the next activation attempt.
        }
      }
      snapshots.delete(entry);
      return json({
        ok: true,
        ...(change.apiKey && !active(change.id) && !entry.disabled
          ? {
              message: "密钥已保存，适配器尚未启动。请检查连接设置。",
            }
          : {}),
      });
    },
  };
}
