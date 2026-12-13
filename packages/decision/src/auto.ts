import { Context } from "@deepseek-ai/cordis";
import type { Session } from "@deepseek-ai/dsh-session";
import type { PreToolDecision, ToolExecution } from "@deepseek-ai/dsh-tools";
import type { ApprovalOutcome } from "@deepseek-ai/dsh-user-approval";
import type { DecisionRuntime } from "./service.js";

type Review = (
  exec: ToolExecution,
  next: () => Promise<PreToolDecision>,
  signal: AbortSignal,
) => Promise<PreToolDecision>;
type Approval = (exec: ToolExecution, action: ApprovalOutcome, durationMs: number) => void;

/** Contribute the preset and its enforcement together, only while the host services are live. */
export function installAuto(
  ctx: Context,
  runtime: DecisionRuntime,
  review: Review,
  audit: Approval,
): () => boolean {
  let registered = false;
  ctx.inject(["permissionPresets", "sessions", "tools", "approval", "workingDirectory"], (host) => {
    const { permissionPresets: presets, sessions, tools, approval } = host;
    if (presets.names.includes("auto")) {
      throw new Error(
        "dsh-decision: auto already registered. Disable the other Auto plugin before enabling Decision Auto.",
      );
    }
    // Never remove the reviewer leaving a live session on Full Access.
    const fallback = presets.names.find((name) => {
      const spec = presets.resolve(name);
      return spec.sandbox !== "danger-full-access" && spec.approval === "ask";
    });
    if (!fallback)
      throw new Error(
        "dsh-decision: Auto needs a restricted sandbox preset with interactive approval for hot unload.",
      );

    const root = host[Context.root].fiber;
    const running = root.state;
    const lifecycle = new AbortController();
    const active = new Set<Promise<PreToolDecision>>();
    const permitted = new WeakSet<ToolExecution>();
    const waiting = new WeakMap<Session, Map<string, ToolExecution>>();
    const asked = new WeakMap<Session, Map<string, { exec: ToolExecution; start: number }>>();
    const inAuto = (exec: ToolExecution) =>
      !!exec.agent && presets.current(exec.agent.session) === "auto";

    host.effect(function* () {
      // DSH checks this after resolving asks. An earlier listener returning allow
      // without calling next() must not bypass an Auto review.
      yield tools.guard((exec) => {
        if (!inAuto(exec)) return;
        if (lifecycle.signal.aborted || !permitted.delete(exec)) {
          return "Decision Auto: no completed review for this call.";
        }
      });
      yield host.on("session/event", (session, event) => {
        if (event.type === "approval/asked" && event.data.callId !== undefined) {
          const exec = waiting.get(session)?.get(event.data.callId);
          if (!exec || exec.name !== event.data.toolName) return;
          waiting.get(session)?.delete(event.data.callId);
          const requests = asked.get(session) ?? new Map();
          requests.set(event.data.id, { exec, start: performance.now() });
          asked.set(session, requests);
        } else if (event.type === "approval/decided") {
          const entry = asked.get(session)?.get(event.data.id);
          if (!entry) return;
          asked.get(session)?.delete(event.data.id);
          if (event.data.outcome === "allowed-once" && !entry.exec.signal.aborted)
            permitted.add(entry.exec);
          audit(entry.exec, event.data.outcome, Math.round(performance.now() - entry.start));
        }
      });
      yield host.on("tools/result", (exec) => {
        permitted.delete(exec);
        const calls = exec.agent && waiting.get(exec.agent.session);
        if (calls?.get(exec.callId) === exec) calls.delete(exec.callId);
      });
      yield host.on(
        "tools/pre-execute",
        async (exec, next): Promise<PreToolDecision> => {
          if (!exec.agent || !inAuto(exec)) return next();
          const signal = AbortSignal.any([exec.signal, lifecycle.signal]);
          if (signal.aborted) return { kind: "cancel" };
          const work = review(exec, next, signal);
          active.add(work);
          try {
            const result = await work;
            if (signal.aborted || !inAuto(exec)) return { kind: "cancel" };
            if (result.kind === "allow") permitted.add(exec);
            if (result.kind === "ask") {
              const session = exec.agent.session;
              if (approval.overrideOf(session) === "never")
                return {
                  kind: "deny",
                  reason: result.reason ?? "Decision Auto: approval unavailable.",
                };
              const calls = waiting.get(session) ?? new Map();
              if (calls.has(exec.callId))
                return { kind: "deny", reason: "Decision Auto: ambiguous pending call." };
              calls.set(exec.callId, exec);
              waiting.set(session, calls);
            }
            return result;
          } finally {
            active.delete(work);
          }
        },
        { prepend: true },
      );
      yield presets.registerAuto(() => {
        if (lifecycle.signal.aborted || !runtime.provider().capabilities().binary) {
          throw new Error("dsh-decision: Auto requires an active binary judgment provider.");
        }
      });
      registered = true;
      yield async () => {
        registered = false;
        lifecycle.abort();
        if (root.state === running) {
          for (const session of sessions.list()) {
            if (presets.current(session) === "auto") presets.set(session, fallback);
          }
        }
        await Promise.allSettled(active);
      };
    }, "Decision Auto");
  });
  return () => registered;
}
