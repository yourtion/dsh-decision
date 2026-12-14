/// <reference lib="dom" />
import { useCallback, useEffect, useState } from "react";
import type { PanelData, PanelConfig } from "./panel.js";
import type { PanelConnection } from "./provider-panel.js";
import type { Context } from "@deepseek-ai/cordis";

const endpoint = () => new URL("api/dsh-decision", document.baseURI);
const styles = `
.dsh-decision{container-type:inline-size;display:grid;gap:16px;font-size:14px;line-height:1.6}
.dsh-decision .dd-grid{display:grid;grid-template-columns:minmax(0,1fr);gap:14px}
@container (min-width:440px){.dsh-decision .dd-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.dsh-decision .dd-grid label:first-child{grid-column:span 2}}
@container (min-width:680px){.dsh-decision .dd-grid{grid-template-columns:repeat(3,minmax(0,1fr))}}
.dsh-decision label{display:grid;gap:5px;min-width:0}
.dsh-decision :is(input:not([type=checkbox]),select,button){font:inherit;color:inherit;background:transparent;border:1px solid color-mix(in srgb,currentColor 22%, transparent);border-radius:9px;padding:8px 11px;min-width:0;max-width:100%}
.dsh-decision select option{background:Canvas;color:CanvasText}
.dsh-decision button{cursor:pointer}.dsh-decision button.dd-save{background:#05776a;color:white;font-weight:600}
.dsh-decision button:disabled{opacity:.55;cursor:default}
.dsh-decision .dd-flex{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.dsh-decision small{font-size:12px;opacity:.78;overflow-wrap:anywhere}
.dsh-decision .dd-note{padding:10px 14px;border-radius:9px;background:color-mix(in srgb,#f7ae23 16%,transparent)}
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

function ConnectionFields({
  connection,
  revision,
  refresh,
  status,
  setStatus,
}: {
  connection: PanelConnection;
  revision: string;
  refresh: () => Promise<void>;
  status: string;
  setStatus: (value: string) => void;
}) {
  const [baseUrl, setBaseUrl] = useState(connection.baseUrl);
  const [model, setModel] = useState(connection.model);
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const dirty = baseUrl !== connection.baseUrl || model !== connection.model || apiKey !== "";
  const { key } = connection;
  const source =
    key.source === "inline"
      ? "内联配置"
      : key.source === "env"
        ? "环境变量"
        : key.source === "file"
          ? "宿主凭证库"
          : key.source;
  async function submit(kind: "save" | "unset") {
    const change =
      kind === "save"
        ? {
            kind,
            baseUrl: baseUrl.trim(),
            model: model.trim(),
            ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
          }
        : { kind };
    setBusy(true);
    setStatus("");
    setApiKey("");
    try {
      const response = await fetch(endpoint(), {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Decision-Revision": revision },
        body: JSON.stringify({
          connection: { id: connection.id, revision: connection.revision, ...change },
        }),
      });
      const result = await response.json();
      if (!response.ok) {
        setStatus(result.error ?? "无法更新连接。");
        await refresh();
        return;
      }
      await refresh();
      setStatus(result.message ?? (kind === "unset" ? "已删除存储的密钥。" : "连接已保存。"));
    } catch {
      setStatus("无法确认连接保存结果，请刷新后核对。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="dd-grid">
      <label>
        API 地址
        <input
          type="url"
          value={baseUrl}
          disabled={!connection.writable || busy}
          maxLength={2048}
          onChange={(event) => setBaseUrl(event.target.value)}
        />
      </label>
      <label>
        模型
        <input
          value={model}
          disabled={!connection.writable || busy}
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
          disabled={!key.writable || busy}
          maxLength={8192}
          onChange={(event) => setApiKey(event.target.value)}
        />
        <small>
          {key.configured ? "已配置" : "未配置"}
          {source ? ` · ${source}` : ""}
          {key.masked ? ` · ${key.masked}` : ""}
          {connection.reference ? ` · ${connection.reference}` : ""}
          {!key.available ? " · 密钥管理不可用" : ""}
        </small>
      </label>
      <div className="dd-flex">
        <button
          type="button"
          disabled={busy || !connection.writable || !dirty || !baseUrl.trim() || !model.trim()}
          onClick={() => void submit("save")}
        >
          保存连接
        </button>
        {key.removable && (
          <button
            type="button"
            disabled={busy || !key.writable}
            onClick={() => void submit("unset")}
          >
            删除已存密钥
          </button>
        )}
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
  const eligible = data.providers.some((p) => p.id === draft.provider && p.binary);
  const connection = data.connections?.find((item) => item.id === draft.provider);
  const unregistered = (data.connections ?? []).filter(
    (item) => !data.providers.some((provider) => provider.binary && provider.id === item.id),
  );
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
      <div className="dd-grid">
        <label>
          判断服务 · Provider
          <select
            value={draft.provider}
            onChange={(e) => {
              setConnectionStatus("");
              change({ provider: e.target.value });
            }}
          >
            {!eligible && !connection && (
              <option disabled value={draft.provider}>
                {draft.provider} · 不可用
              </option>
            )}
            {data.providers
              .filter((p) => p.binary)
              .map((p) => (
                <option key={p.id} value={p.id}>
                  {p.id}
                  {p.model ? " · " + p.model : ""}
                </option>
              ))}
            {unregistered.map((item) => (
              <option key={item.id} value={item.id}>
                {item.id} · 待配置
              </option>
            ))}
          </select>
        </label>
      </div>
      {connection && (
        <ConnectionFields
          key={`${connection.id}:${connection.revision}`}
          connection={connection}
          revision={data.revision}
          refresh={refresh}
          status={connectionStatus}
          setStatus={setConnectionStatus}
        />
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
      </div>
      <label className="dd-flex">
        <input
          type="checkbox"
          checked={draft.includeToolContext}
          onChange={(e) => change({ includeToolContext: e.target.checked })}
        />
        向判断服务附带工具 Schema 和近期成功调用参数
      </label>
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
