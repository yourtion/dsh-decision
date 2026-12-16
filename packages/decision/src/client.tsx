/// <reference lib="dom" />
import { useCallback, useEffect, useState } from "react";
import type { Context } from "@deepseek-ai/cordis";
import type { PanelConfig, PanelData, PanelProviderEntry } from "./panel.js";

const endpoint = () => new URL("api/dsh-decision", document.baseURI);
const styles = `
.dsh-decision{container-type:inline-size;display:grid;gap:16px;font-size:14px;line-height:1.6}
.dsh-decision .dd-grid{display:grid;grid-template-columns:minmax(0,1fr);gap:14px}
@container (min-width:440px){.dsh-decision .dd-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.dsh-decision .dd-grid label.dd-span{grid-column:span 2}}
@container (min-width:680px){.dsh-decision .dd-grid{grid-template-columns:repeat(3,minmax(0,1fr))}}
.dsh-decision label{display:grid;gap:5px;min-width:0}
.dsh-decision :is(input:not([type=checkbox]),select,button){font:inherit;color:inherit;background:transparent;border:1px solid color-mix(in srgb,currentColor 22%, transparent);border-radius:9px;padding:8px 11px;min-width:0;max-width:100%}
.dsh-decision select option{background:Canvas;color:CanvasText}
.dsh-decision button{cursor:pointer}.dsh-decision button.dd-save{background:#05776a;color:white;font-weight:600}
.dsh-decision button:disabled{opacity:.55;cursor:default}
.dsh-decision .dd-flex{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.dsh-decision small{font-size:12px;opacity:.78;overflow-wrap:anywhere}
.dsh-decision .dd-note{padding:10px 14px;border-radius:9px;background:color-mix(in srgb,#f7ae23 16%,transparent)}
.dsh-decision .dd-box{padding:14px;border-radius:10px;border:1px solid color-mix(in srgb,currentColor 16%,transparent);display:grid;gap:12px}
.dsh-decision .dd-cards{display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(min(125px,100%),1fr))}
.dsh-decision .dd-cards>div{padding:12px 14px;border-radius:10px;background:color-mix(in srgb,currentColor 5%, transparent)}
.dsh-decision b{font-size:21px;display:block;font-variant-numeric:tabular-nums}
.dsh-decision .dd-bar{display:flex;height:8px;border-radius:5px;overflow:hidden}
.dsh-decision .dd-legend{display:inline-block;border-radius:100%;width:8px;height:8px;margin-right:5px}
`;
const percent = (n: number | null) => (n === null ? "—" : n + "%");
const ms = (n: number | null) => (n === null ? "—" : n + " ms");

function Stats({ data }: { data: PanelData }) {
  const s = data.stats;
  const groups = [
    { label: "放行", n: s.allowed, color: "#139881" },
    { label: "复核", n: s.review, color: "#da982e" },
    { label: "拒绝", n: s.denied, color: "#d36158" },
    { label: "错误", n: s.errors, color: "#818997" },
  ];
  return (
    <>
      <strong>
        审查统计 · {data.config.provider} / {data.config.enforcement}
      </strong>
      <div className="dd-cards">
        {[
          ["审查次数", s.total],
          [data.config.enforcement === "shadow" ? "预计放行率" : "策略放行率", percent(s.rate)],
          ["平均耗时", ms(s.avg)],
          ["P95 耗时", ms(s.p95)],
        ].map(([label, value]) => (
          <div key={label}>
            <small>{label}</small>
            <b>{value}</b>
          </div>
        ))}
      </div>
      {s.total > 0 && (
        <div className="dd-bar">
          {groups.map((g) => (
            <span
              key={g.label}
              style={{ background: g.color, width: (100 * g.n) / s.total + "%" }}
            />
          ))}
        </div>
      )}
      <div className="dd-flex">
        {groups.map((g) => (
          <span key={g.label}>
            <i className="dd-legend" style={{ background: g.color }} />
            {g.label} {g.n}
          </span>
        ))}
      </div>
      {data.config.permission === "auto" && (
        <div>
          宿主审批通过率 <strong>{percent(s.approvalRate)}</strong> · 批准 {s.approved} · 拒绝{" "}
          {s.rejected} · 取消 {s.cancelled} · 无应答 {s.unavailable} · 平均等待 {ms(s.approvalAvg)}
        </div>
      )}
      <small>
        每 10 秒更新。统计最近 1,000 次工具审查和 1,000
        次宿主审批，保存配置后保留。策略放行率包含全部审查，审批通过率只计批准和拒绝。
      </small>
    </>
  );
}

function BuiltinProviderEditor({
  entry,
  data,
  isActive,
  onChanged,
  status,
  setStatus,
}: {
  entry: PanelProviderEntry;
  data: PanelData;
  isActive: boolean;
  onChanged: (message: string) => Promise<void>;
  status: string;
  setStatus: (value: string) => void;
}) {
  const [protocol, setProtocol] = useState(entry.protocol ?? data.protocols[0]?.id ?? "systemone");
  const [baseUrl, setBaseUrl] = useState(entry.baseUrl ?? "");
  const [model, setModel] = useState(entry.model ?? "");
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);

  const dirty =
    protocol !== (entry.protocol ?? "") ||
    baseUrl !== (entry.baseUrl ?? "") ||
    model !== (entry.model ?? "") ||
    apiKey !== "";
  const key = entry.key;
  const source =
    key?.source === "inline"
      ? "内联配置"
      : key?.source === "env"
        ? "环境变量"
        : key?.source === "file"
          ? "宿主凭证库"
          : key?.source;

  async function postAction(payload: Record<string, unknown>, successText: string) {
    setBusy(true);
    setStatus("");
    setApiKey("");
    try {
      const response = await fetch(endpoint(), {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Decision-Revision": data.revision },
        body: JSON.stringify(payload),
      });
      const result = await response.json();
      if (!response.ok) {
        setStatus(result.error ?? "操作失败。");
        return;
      }
      await onChanged(result.message ?? successText);
    } catch {
      setStatus("无法确认保存结果，请刷新后核对。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="dd-box">
      <div className="dd-grid">
        <label>
          协议 · Protocol
          <select
            value={protocol}
            disabled={!data.writable || busy}
            onChange={(event) => setProtocol(event.target.value)}
          >
            {data.protocols.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label} ({p.id})
              </option>
            ))}
          </select>
        </label>
        <label>
          API 地址
          <input
            type="url"
            value={baseUrl}
            disabled={!data.writable || busy}
            maxLength={2048}
            onChange={(event) => setBaseUrl(event.target.value)}
          />
        </label>
        <label>
          模型
          <input
            value={model}
            disabled={!data.writable || busy}
            maxLength={256}
            onChange={(event) => setModel(event.target.value)}
          />
        </label>
        <label>
          API 密钥
          <input
            type="password"
            autoComplete="new-password"
            value={apiKey}
            disabled={!key?.writable || busy}
            maxLength={8192}
            onChange={(event) => setApiKey(event.target.value)}
          />
          <small>
            {key?.configured ? "已配置" : "未配置"}
            {source ? ` · ${source}` : ""}
            {key?.masked ? ` · ${key.masked}` : ""}
            {key?.reference ? ` · ${key.reference}` : ""}
            {!key?.available ? " · 密钥管理不可用" : ""}
          </small>
        </label>
      </div>
      <div className="dd-flex">
        <button
          type="button"
          disabled={busy || !data.writable || !dirty || !baseUrl.trim() || !model.trim()}
          onClick={() =>
            void postAction(
              {
                action: "save-provider",
                id: entry.id,
                ...(entry.preset ? { preset: entry.preset } : {}),
                protocol,
                baseUrl: baseUrl.trim(),
                model: model.trim(),
                ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
              },
              "连接已保存。",
            )
          }
        >
          保存连接
        </button>
        {key?.removable && (
          <button
            type="button"
            disabled={busy || !key.writable}
            onClick={() =>
              void postAction({ action: "unset-key", id: entry.id }, "已删除存储的密钥。")
            }
          >
            删除已存密钥
          </button>
        )}
        {!isActive && (
          <button
            type="button"
            disabled={busy || !data.writable}
            onClick={() =>
              void postAction({ action: "delete-provider", id: entry.id }, "已删除 Provider。")
            }
          >
            删除 Provider
          </button>
        )}
        <span role="status">{status}</span>
      </div>
    </div>
  );
}

function AddProviderForm({
  data,
  onCreated,
  onCancel,
}: {
  data: PanelData;
  onCreated: (id: string) => void;
  onCancel: () => void;
}) {
  const firstPreset = data.presets[0];
  const [presetId, setPresetId] = useState(firstPreset?.id ?? "custom");
  const [id, setId] = useState(firstPreset?.id ?? "custom-provider");
  const [protocol, setProtocol] = useState<string>(
    firstPreset?.protocol ?? data.protocols[0]?.id ?? "systemone",
  );
  const [baseUrl, setBaseUrl] = useState(firstPreset?.baseUrl ?? "");
  const [model, setModel] = useState(firstPreset?.model ?? "");
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");

  function applyPreset(nextId: string) {
    setPresetId(nextId);
    setStatus("");
    const preset = data.presets.find((item) => item.id === nextId);
    if (preset) {
      setId(preset.id);
      setProtocol(preset.protocol);
      setBaseUrl(preset.baseUrl);
      setModel(preset.model);
    } else {
      setId("");
      setBaseUrl("");
      setModel("");
    }
  }

  async function submit() {
    setBusy(true);
    setStatus("");
    try {
      const response = await fetch(endpoint(), {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Decision-Revision": data.revision },
        body: JSON.stringify({
          action: "create-provider",
          id: id.trim(),
          ...(presetId !== "custom" ? { preset: presetId } : {}),
          protocol,
          baseUrl: baseUrl.trim(),
          model: model.trim(),
          ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
          activate: true,
        }),
      });
      const result = await response.json();
      if (!response.ok) {
        setStatus(result.error ?? "新增 Provider 失败。");
        return;
      }
      onCreated(id.trim());
    } catch {
      setStatus("无法确认保存结果，请刷新后核对。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="dd-box">
      <strong>新增 Provider</strong>
      <div className="dd-grid">
        <label>
          预设模板
          <select
            value={presetId}
            disabled={busy}
            onChange={(event) => applyPreset(event.target.value)}
          >
            {data.presets.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
            <option value="custom">自定义协议接入</option>
          </select>
        </label>
        <label>
          Provider ID
          <input
            value={id}
            disabled={busy}
            maxLength={64}
            placeholder="如 my-openai"
            onChange={(event) => setId(event.target.value)}
          />
        </label>
        <label>
          协议 · Protocol
          <select
            value={protocol}
            disabled={busy}
            onChange={(event) => setProtocol(event.target.value)}
          >
            {data.protocols.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label} ({p.id})
              </option>
            ))}
          </select>
        </label>
        <label>
          API 地址
          <input
            type="url"
            value={baseUrl}
            disabled={busy}
            maxLength={2048}
            placeholder="https://..."
            onChange={(event) => setBaseUrl(event.target.value)}
          />
        </label>
        <label>
          模型
          <input
            value={model}
            disabled={busy}
            maxLength={256}
            onChange={(event) => setModel(event.target.value)}
          />
        </label>
        <label>
          API 密钥
          <input
            type="password"
            autoComplete="new-password"
            value={apiKey}
            disabled={!data.credentialsWritable || busy}
            maxLength={8192}
            placeholder={data.credentialsWritable ? "可选，支持环境变量" : "密钥管理不可用"}
            onChange={(event) => setApiKey(event.target.value)}
          />
        </label>
      </div>
      <div className="dd-flex">
        <button
          type="button"
          className="dd-save"
          disabled={busy || !data.writable || !id.trim() || !baseUrl.trim() || !model.trim()}
          onClick={() => void submit()}
        >
          {busy ? "正在保存…" : "保存并启用"}
        </button>
        <button type="button" disabled={busy} onClick={onCancel}>
          取消
        </button>
        <span role="status">{status}</span>
      </div>
    </div>
  );
}

function DecisionPanel() {
  const [data, setData] = useState<PanelData>(),
    [draft, setDraft] = useState<PanelConfig>();
  const [revision, setRevision] = useState<string>();
  const [status, setStatus] = useState(""),
    [busy, setBusy] = useState(false);
  const [connectionStatus, setConnectionStatus] = useState("");
  const [adding, setAdding] = useState(false);

  const refresh = useCallback(async (signal?: AbortSignal) => {
    const res = await fetch(endpoint(), { cache: "no-store", signal });
    if (!res.ok) throw new Error("无法读取插件设置，请检查连接及所有者权限。");
    const current: PanelData = await res.json();
    if (signal?.aborted) return;
    setData(current);
    setRevision((previous) => previous ?? current.revision);
    setDraft((previous) => previous ?? current.config);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const load = () =>
      refresh(controller.signal).catch(() => {
        if (!controller.signal.aborted) setStatus("读取失败，请检查连接或重新进入插件页。");
      });
    void load();
    const timer = setInterval(load, 10000);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [refresh]);

  if (!data || !draft) return <div role="status">{status || "正在读取 Decision 配置…"}</div>;
  const stale = revision !== data.revision;
  const auto = draft.permission === "auto";
  const change = (values: Partial<PanelConfig>) => {
    setStatus("");
    setDraft({ ...draft, ...values });
  };
  const selectedEntry = data.providers.find((item) => item.id === draft.provider);
  const eligible = !!selectedEntry && selectedEntry.binary && selectedEntry.registered;

  async function save() {
    if (!data || !draft) return;
    setBusy(true);
    try {
      const res = await fetch(endpoint(), {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Decision-Revision": data.revision },
        body: JSON.stringify(draft),
      });
      const answer = await res.json();
      if (!res.ok) {
        setStatus(answer.error ?? "保存失败。");
        return;
      }
      setRevision(undefined);
      setData(undefined);
      setDraft(undefined);
      await refresh();
      setStatus("配置已保存。");
    } catch {
      setStatus("未能确认保存结果，请重新进入插件页核对。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="dsh-decision">
      <style>{styles}</style>
      <strong>Decision · 审查配置</strong>
      <div className="dd-flex">
        <label style={{ flex: "1 1 260px" }}>
          判断服务 · Provider
          <select
            value={draft.provider}
            onChange={(e) => {
              setConnectionStatus("");
              change({ provider: e.target.value });
            }}
          >
            {!selectedEntry && (
              <option disabled value={draft.provider}>
                {draft.provider} · 未配置
              </option>
            )}
            {data.providers.map((p) => (
              <option key={p.id} value={p.id}>
                {p.id}
                {p.model ? " · " + p.model : ""}
                {p.source === "plugin"
                  ? " · 扩展包"
                  : p.key && !p.key.configured
                    ? " · 未配密钥"
                    : ""}
              </option>
            ))}
          </select>
        </label>
        {data.writable && !adding && (
          <button type="button" onClick={() => setAdding(true)}>
            + 新增 Provider
          </button>
        )}
      </div>

      {adding && (
        <AddProviderForm
          data={data}
          onCancel={() => setAdding(false)}
          onCreated={async (id) => {
            setAdding(false);
            setRevision(undefined);
            setData(undefined);
            setDraft(undefined);
            await refresh();
            setStatus(`已添加并启用 ${id}。`);
          }}
        />
      )}

      {selectedEntry?.source === "builtin" && !adding && (
        <BuiltinProviderEditor
          key={`${selectedEntry.id}:${data.revision}`}
          entry={selectedEntry}
          data={data}
          isActive={selectedEntry.id === data.config.provider}
          onChanged={async (message) => {
            setRevision(undefined);
            setData(undefined);
            setDraft(undefined);
            await refresh();
            setConnectionStatus(message);
          }}
          status={connectionStatus}
          setStatus={setConnectionStatus}
        />
      )}

      {selectedEntry?.source === "plugin" && !adding && (
        <div className="dd-note">
          此 Provider 由外部扩展插件注册（只读），其连接和凭据由对应扩展包管理。
        </div>
      )}

      <div className="dd-grid">
        <label>
          请求超时（毫秒）
          <input
            type="number"
            min={1}
            max={2147483647}
            value={draft.timeoutMs || ""}
            onChange={(e) => change({ timeoutMs: Number(e.target.value) })}
          />
        </label>
        <label>
          权限模式
          <select
            value={draft.permission}
            onChange={(e) => {
              const permission = e.target.value as PanelConfig["permission"];
              change({
                permission,
                ...(permission === "auto" ? { enforcement: "enforce", onFailure: "deny" } : {}),
              });
            }}
          >
            <option value="native">Native · 宿主权限</option>
            <option value="auto" disabled={!data.autoAvailable}>
              Auto · 独立审查
            </option>
            <option value="machine">Machine · 机器审批</option>
          </select>
        </label>
        <label>
          执行策略
          <select
            disabled={auto}
            value={draft.enforcement}
            onChange={(e) => change({ enforcement: e.target.value as PanelConfig["enforcement"] })}
          >
            <option value="shadow">Shadow · 仅观察</option>
            <option value="enforce">Enforce · 执行决策</option>
          </select>
        </label>
        <label>
          审查失败时
          <select
            disabled={draft.enforcement === "shadow"}
            value={draft.onFailure}
            onChange={(e) => change({ onFailure: e.target.value as PanelConfig["onFailure"] })}
          >
            <option value="deny">阻止执行</option>
            <option value="ask">交给宿主审批</option>
            {!auto && <option value="allow">继续后续检查</option>}
          </select>
        </label>
        <label>
          复核带处理
          <select
            disabled={draft.enforcement === "shadow"}
            value={draft.reviewPolicy}
            onChange={(e) =>
              change({ reviewPolicy: e.target.value as PanelConfig["reviewPolicy"] })
            }
          >
            <option value="block">阻断 · 交人工审批（Auto 下拒绝）</option>
            <option value="log">仅记录 · 照常执行</option>
          </select>
        </label>
      </div>
      <label className="dd-flex">
        <input
          type="checkbox"
          checked={draft.includeToolContext}
          onChange={(e) => change({ includeToolContext: e.target.checked })}
        />
        向判断服务附带工具 Schema 和近期成功调用参数
      </label>
      {draft.reviewPolicy === "log" && draft.enforcement === "enforce" && (
        <div className="dd-note">
          复核带只写入审计（action: review, applied: allow），不再阻断；只有各维度的拒绝线会拦截。
          适用于无人值守但保留硬底线的场景，请先用 Shadow 验证拒绝线的精度。
        </div>
      )}
      {!data.autoAvailable && (
        <div className="dd-note">Auto 不可用。请关闭官方 Auto Review 并确认权限服务已加载。</div>
      )}
      {auto && (
        <div className="dd-note">
          独立 Auto 使用 Full Access，请先在 Shadow 模式验证判断效果。保存后在会话中选择 /permission
          auto。配置重载会将当前 Auto 会话切回受限预设。无人值守时需要复核的调用会被拒绝。
        </div>
      )}
      <div className="dd-flex">
        <button
          type="button"
          className="dd-save"
          disabled={
            busy ||
            stale ||
            !eligible ||
            !data.writable ||
            !Number.isSafeInteger(draft.timeoutMs) ||
            draft.timeoutMs < 1 ||
            draft.timeoutMs > 2147483647 ||
            (auto && !data.autoAvailable)
          }
          onClick={save}
        >
          {busy ? "正在保存…" : "保存配置"}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            setRevision(data.revision);
            setDraft(data.config);
            setStatus("");
          }}
        >
          放弃更改
        </button>
        <span role="status">
          {stale
            ? "设置已在其他地方更新。请放弃更改后重新编辑。"
            : data.writable
              ? status
              : "当前 Profile 只读"}
        </span>
      </div>
      <Stats data={data} />
    </div>
  );
}
export const inject = ["slots"];
export function apply(ctx: Context) {
  ctx.effect(
    () =>
      ctx.get("slots").inject("plugins.bundle.config", () =>
        ctx.get("slots").register(
          {
            name: "plugins.bundle.config",
            key: "@techs/dsh-decision",
          },
          DecisionPanel,
        ),
      ),
    "Decision settings and statistics",
  );
}
