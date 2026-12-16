/**
 * Decision layer for dsh: provider-agnostic typed judgments behind four
 * waterfall seams (tool guardrail, model routing, result judging, machine
 * approval). Jev (TypeSafe System One) is the first adapter.
 * @module dsh-decision
 */

import { Context, Service } from "@deepseek-ai/cordis";
import z from "@deepseek-ai/schemastery";
import type { PreToolDecision, ToolExecution, ToolExecutionResult } from "@deepseek-ai/dsh-tools";
import type { PermissionPresetService } from "@deepseek-ai/dsh-permission-presets";
import type { WorkingDirectoryService } from "@deepseek-ai/dsh-working-directory";
import type { LlmCallConfig } from "@deepseek-ai/dsh-llm";
import type { ApprovalRequestEvent, ApprovalOutcome } from "@deepseek-ai/dsh-user-approval/types";
import { Config, resolveConfig } from "./config.js";
import type { ResolvedConfig } from "./config.js";
import { installPanel, sharedReviewStats } from "./panel.js";
import { installAuto } from "./auto.js";
import { DecisionRuntime } from "./service.js";
import {
  mergeJudgmentResults,
  prepareGuardrailRequest,
  providerTruncated,
  decideGuardrail,
  splitGuardrailRequest,
  type GuardrailVerdict,
  type PreparedGuardrailRequest,
  type ToolDecisionContext,
} from "./seams/guardrail.js";
import { buildRoutingRequest, decideRouting } from "./seams/routing.js";
import { buildJudgeRequest, decideJudge, judgeFeedback } from "./seams/judge.js";
import { buildMachineApprovalRequest, decideMachineApproval } from "./seams/approval.js";
import { approvalPolicyVersion, trustedForAutoAllow } from "./policy/approval.js";
import { classifyToolEffect, INAPPLICABLE_RISKS, isLocalDelegation } from "./policy/tool-effect.js";
import { reviewMessages, ToolFacts } from "./context/review.js";
import { StepContextStore, taskHint } from "./context/step-context.js";
import { isDecisionEscalation, markDecisionEscalation } from "./context/provenance.js";
import { redactText, redactValue } from "./privacy/sanitizer.js";
import { summarizeToolCall } from "./privacy/tool-summary.js";
import {
  JsonlTraceSink,
  NULL_TRACE_SINK,
  traceErrorKind,
  type DecisionTraceRecord,
  type TraceSeam,
  type TraceSink,
} from "./trace/trace.js";
import type { JudgmentProvider, JudgmentRequest, JudgmentResult } from "./judgment.js";
import { ContextTruncatedError } from "./types.js";
import { createDshCredentialFetch } from "./dsh-credentials.js";
import type { JudgmentProtocol } from "./protocols/index.js";

export { Config, resolveConfig } from "./config.js";
export type {
  Config as DecisionConfig,
  DecisionMode,
  EnforcementMode,
  PermissionMode,
  UncertainPolicy,
  GuardrailFailure,
  ResolvedConfig,
  RouteConfig,
  PrivacyConfig,
  AuditConfig,
  ReviewPolicy,
} from "./config.js";
export { DecisionRuntime } from "./service.js";
export type { ProtocolSummary, ProviderSummary } from "./service.js";
export { ContextTruncatedError, DecisionError, ProviderValidationError } from "./types.js";
export type { DecisionState } from "./types.js";
export { validateJudgmentRequest, validateJudgmentResult } from "./judgment-validation.js";
export {
  BUILTIN_PROTOCOLS,
  PROVIDER_PRESETS,
  ProtocolRegistry,
  createDefaultProtocolRegistry,
  createGeminiDecisionsProvider,
  createOpenAIDecisionsProvider,
  createOpenRouterDecisionsProvider,
  createSystemOneProvider,
  geminiDecisionsProtocol,
  getProviderPreset,
  isApiKey,
  isCredentialRef,
  normalizeBaseUrl,
  openAIDecisionsProtocol,
  openRouterDecisionsProtocol,
  resolveProviderProfile,
  systemOneProtocol,
  validateHeaders,
  validateQuestionKinds,
  validateTimeoutMs,
} from "./protocols/index.js";
export type {
  BuiltinProtocolId,
  JudgmentProtocol,
  ProtocolConnection,
  ProtocolId,
  ProviderPreset,
  ProviderProfileConfig,
  ResolveProviderProfileOptions,
  ResolvedProviderProfile,
} from "./protocols/index.js";
export { redactText, redactValue } from "./privacy/sanitizer.js";
export type { OutboundPrivacy, RedactionResult } from "./privacy/sanitizer.js";
export {
  JsonlTraceSink,
  NULL_TRACE_SINK,
  defaultAuditPath,
  traceErrorKind,
} from "./trace/trace.js";
export type { DecisionTraceRecord, TraceErrorKind, TraceSeam, TraceSink } from "./trace/trace.js";
export {
  GUARDRAIL_RISKS,
  GUARDRAIL_POLICY_VERSION,
  BUILTIN_RISK_INSTRUCTIONS,
  DEFAULT_GUARDRAIL_RISKS,
  defaultRiskDefinitions,
  guardrailPolicyVersion,
  resolveGuardrailRisks,
  evaluateRisk,
  evaluateGuardrailPolicy,
} from "./policy/risk.js";
export {
  APPROVAL_POLICY_VERSION,
  approvalPolicyVersion,
  trustedForAutoAllow,
  evaluateMachineApproval,
} from "./policy/approval.js";
export type { MachineApprovalDecision } from "./policy/approval.js";
export type {
  GuardrailRisk,
  RiskThresholds,
  RiskDefinition,
  RiskEntryInput,
  GuardrailRisksInput,
  ResolvedGuardrailRisks,
  PolicyDecision,
  PolicyEngine,
} from "./policy/risk.js";
export type {
  BinaryQuestion,
  CategoricalQuestion,
  OrdinalQuestion,
  BinaryAnswer,
  CategoricalAnswer,
  OrdinalAnswer,
  JudgmentQuestion,
  JudgmentAnswer,
  JudgmentRequest,
  JudgmentResult,
  JudgmentUsage,
  JudgmentProvider,
  JudgmentCapabilities,
  CalibrationProfile,
  JudgmentDomain,
} from "./judgment.js";
export type { DecisionOrigin } from "./context/provenance.js";
export type { ToolEffect } from "./policy/tool-effect.js";

declare module "@deepseek-ai/cordis" {
  interface Context {
    /** Decision-layer adapter registry; register future decision models here. */
    decision: DecisionLayer;
  }
  interface Events {
    /** Sanitized outcome of one judgment, mirrored from the audit trace. */
    "decision/trace"(this: Context, record: DecisionTraceRecord): void | Promise<void>;
  }
}

/** Binary-answer probabilities by question key, for the audit record. */
function binaryJudgments(result: import("./judgment.js").JudgmentResult): Record<string, number> {
  const judgments: Record<string, number> = {};
  for (const [key, answer] of Object.entries(result.answers)) {
    if (answer.kind === "binary") judgments[key] = answer.probability;
  }
  return judgments;
}

/**
 * The decision-layer service. Loading resolves configuration (fail loud)
 * and installs the enabled seams. Provider plugins register separately. In
 * `shadow` mode every seam calls its decision model and logs the verdict
 * while delegating `next()` unchanged.
 */
export default class DecisionLayer extends Service {
  static Config: z<Config> = Config;

  readonly decision: DecisionRuntime;
  readonly #spec: ResolvedConfig;
  readonly #facts = new ToolFacts();
  readonly #stepContexts = new StepContextStore();
  readonly #pendingActions = new WeakMap<
    NonNullable<ToolExecution["agent"]>,
    Map<string, ToolExecution>
  >();
  readonly #pendingAbortCleanup = new WeakMap<ToolExecution, () => void>();
  readonly #trace: TraceSink;
  readonly #stats = sharedReviewStats();
  readonly #screened = new WeakMap<ToolExecution, string>();
  readonly #humanReview = new WeakSet<ToolExecution>();

  constructor(ctx: Context, config: Config) {
    super(ctx, "decision");
    const spec = (this.#spec = resolveConfig(config));
    this.decision = new DecisionRuntime(spec);
    this.#trace = spec.audit.enabled
      ? new JsonlTraceSink(spec.audit.path, (message) => this.ctx.logger.warn(message))
      : NULL_TRACE_SINK;
    if (spec.enforcement === "enforce") {
      this.ctx.logger.warn(
        "decision: enforce is experimental — current prompts and context have not been calibrated; evaluate them on your workload before trusting verdicts.",
      );
    }
    let ownsAuto: (() => boolean) | undefined;
    this.#bindConfiguredProviders();
    this.#installContext();
    if (spec.permission === "auto") {
      ownsAuto = installAuto(
        ctx,
        this.decision,
        (exec, next, signal) => this.#reviewTool(exec, next, signal),
        (exec, action, durationMs) =>
          this.#audit("approval", {
            tool: exec.name,
            sessionId: exec.agent?.id,
            action,
            durationMs,
          }),
      );
    } else if (spec.guardrail.enabled) {
      ctx.on("tools/pre-execute", (exec, next) => this.#reviewTool(exec, next, exec.signal), {
        prepend: true,
      });
    }
    installPanel(ctx, this.decision, spec, this.#stats, ownsAuto);
    if (spec.routing.enabled) this.#installRouting();
    if (spec.judge.enabled) this.#installJudge();
    if (spec.approval.enabled) this.#installApproval();
  }

  /** External plugins register custom providers through `ctx.decision.registerProvider()`. */
  registerProvider(provider: JudgmentProvider): () => void {
    return this.decision.registerProvider(provider);
  }

  /** External plugins register custom HTTP protocols through `ctx.decision.registerProtocol()`. */
  registerProtocol(protocol: JudgmentProtocol): () => void {
    return this.decision.registerProtocol(protocol);
  }

  #bindConfiguredProviders(): void {
    for (const profile of Object.values(this.#spec.providers)) {
      this.ctx.effect(
        () =>
          this.decision.bindConfiguredProfile(profile, (protocol) =>
            createDshCredentialFetch(this.ctx, profile, protocol.authMode),
          ),
        `Decision provider ${profile.id}`,
      );
    }
  }

  /** Capture accepted input even when routing is disabled. */
  #installContext(): void {
    this.ctx.on("agent/pre-step", async ({ agent, turn, step }, next) => {
      const accepted = await next();
      this.#stepContexts.record(agent, turn, step, accepted);
      return accepted;
    });
    this.ctx.on("agent/disposed", ({ agent }) => {
      this.#stepContexts.clear(agent);
      this.#facts.clear(agent);
      for (const exec of this.#pendingActions.get(agent)?.values() ?? [])
        this.#clearPendingAction(exec);
      this.#pendingActions.delete(agent);
    });
    this.ctx.on(
      "tools/pre-execute",
      async (exec, next) => {
        if (exec.agent !== undefined && exec.callId !== undefined && !exec.signal.aborted) {
          let pending = this.#pendingActions.get(exec.agent);
          if (!pending) this.#pendingActions.set(exec.agent, (pending = new Map()));
          pending.set(exec.callId, exec);
          const clear = () => {
            pending.delete(exec.callId);
            exec.signal.removeEventListener("abort", clear);
            this.#pendingAbortCleanup.delete(exec);
          };
          this.#pendingAbortCleanup.set(exec, clear);
          exec.signal.addEventListener("abort", clear, { once: true });
          // Keep the abort listener and exact call until cancellation or tools/result.
          return next();
        }
        return next();
      },
      { prepend: true },
    );
    this.ctx.on("tools/result", (exec, result) => {
      const pending =
        exec.agent === undefined || exec.callId === undefined
          ? undefined
          : this.#pendingActions.get(exec.agent)?.get(exec.callId);
      this.#clearPendingAction(pending ?? exec);
      const target = this.#screened.get(exec);
      if (target !== undefined && !result.isError) this.#facts.record(exec, target);
      this.#screened.delete(exec);
    });
  }

  #clearPendingAction(exec: ToolExecution): void {
    const cleanup = this.#pendingAbortCleanup.get(exec);
    if (cleanup) cleanup();
    if (exec.agent !== undefined && exec.callId !== undefined) {
      this.#pendingActions.get(exec.agent)?.delete(exec.callId);
    }
  }

  #toolContext(agent: ToolExecution["agent"], exec?: ToolExecution): ToolDecisionContext {
    const session = agent?.session;
    const context =
      agent && session
        ? reviewMessages(session, this.#stepContexts.current(agent)?.messages ?? [], {
            getSession: (id) => this.ctx.get("sessions")?.get?.(id),
            contextOverflow: this.#spec.guardrail.contextOverflow,
            contextBudgetTokens: this.#spec.guardrail.contextBudgetTokens,
          })
        : {};
    const directory: WorkingDirectoryService | undefined = this.ctx.get("workingDirectory");
    const workspaceRoot = exec?.host
      ? exec.host.cwd
      : session
        ? (directory?.get(session) ?? session.header.cwd)
        : undefined;
    return {
      ...context,
      ...(workspaceRoot ? { workspaceRoot } : {}),
      ...(exec?.host ? { environment: `host:${exec.host.id}` } : {}),
    };
  }

  /** Apply the outbound privacy policy to a deep-frozen judgment state value. */
  #redact<T>(value: T): { value: T; count: number } {
    if (this.#spec.privacy.outbound === "raw") return { value, count: 0 };
    return redactValue(value);
  }

  /** Apply the outbound privacy policy to a string (hints, reasons, results). */
  #redactString(value: string): { value: string; count: number } {
    if (this.#spec.privacy.outbound === "raw") return { value, count: 0 };
    return redactText(value);
  }

  /** Persist and publish one sanitized audit record; failures stay contained. */
  #audit(
    seam: TraceSeam,
    fields: Omit<DecisionTraceRecord, "time" | "host" | "seam" | "mode">,
  ): void {
    const record: DecisionTraceRecord = {
      time: new Date().toISOString(),
      host: "dsh",
      seam,
      mode: this.#spec.enforcement,
      provider: this.#spec.provider,
      permission: this.#spec.permission,
      ...fields,
    };
    this.#stats.add(record);
    this.#trace.record(record);
    void this.ctx.parallel("decision/trace", record).catch(() => {
      this.ctx.logger.warn("decision: a trace subscriber failed.");
    });
  }

  // Compatibility with a preset supplied by another plugin in native/machine modes.
  #isAuto(agent: ToolExecution["agent"]): boolean {
    const presets: PermissionPresetService | undefined = this.ctx.get("permissionPresets");
    return !!agent?.session && presets?.current(agent.session) === "auto";
  }

  /**
   * Evaluate one prepared guardrail request. With `splitScopeState`, the action
   * dimensions are asked against the action alone and scopeViolation in a second
   * call that also carries the request. A provider that reports usage at its
   * per-question cap silently truncated the state, so the review fails closed.
   */
  async #judge(
    prepared: PreparedGuardrailRequest,
    signal: AbortSignal,
  ): Promise<{ result: JudgmentResult; verdict: GuardrailVerdict }> {
    const { request } = prepared;
    const guardrail = this.#spec.guardrail;
    const { splitScopeState, providerTokenCap } = guardrail;
    const finish = (result: JudgmentResult) => ({
      result,
      verdict: decideGuardrail(result, guardrail, prepared),
    });
    if (Object.keys(request.questions).length === 0) {
      return finish({ provider: this.#spec.provider, answers: {} });
    }
    const evaluate = async (part: JudgmentRequest): Promise<JudgmentResult> => {
      const result = await this.decision.evaluate(part, signal);
      if (providerTruncated(part, result, providerTokenCap)) {
        throw new ContextTruncatedError(
          `dsh-decision: provider truncated the review context (${result.usage?.inputTokens} input tokens ≥ ${providerTokenCap} × ${Object.keys(part.questions).length} questions); the pending action may not have been seen.`,
        );
      }
      return result;
    };
    const split = splitScopeState ? splitGuardrailRequest(request) : undefined;
    if (!split) return finish(await evaluate(request));
    if (Object.keys(split.action.questions).length === 0)
      return finish(await evaluate(split.scope));

    const action = await evaluate(split.action);
    // Scope can add a denial but cannot overturn one from the action dimensions.
    const actionVerdict = decideGuardrail(action, guardrail, {
      ...prepared,
      unknownRisks: [...prepared.unknownRisks, "scopeViolation"],
    });
    if (actionVerdict.action === "deny") return { result: action, verdict: actionVerdict };
    return finish(mergeJudgmentResults(action, await evaluate(split.scope)));
  }

  async #applyGuardrail(
    exec: ToolExecution,
    action: "allow" | "deny" | "review",
    reason: string | undefined,
    next: () => Promise<PreToolDecision>,
    logReview = false,
  ): Promise<PreToolDecision> {
    if (exec.signal.aborted) return { kind: "cancel" };
    if (action === "deny") {
      return {
        kind: "deny",
        reason: `${reason ?? "decision-layer: denied."} · ${summarizeToolCall(exec)}`,
      };
    }
    // reviewPolicy: log keeps the verdict in the audit trail but lets the host's
    // own policy decide; only denyAt blocks under this stance.
    if (action === "review" && logReview) {
      this.ctx.logger.info(`decision: review verdict for ${exec.name} logged (reviewPolicy: log).`);
      return next();
    }
    // Preserve downstream denials, cancellations and localized asks. Even if a
    // different ask wins, this call must not be answered by our machine seam.
    if (action === "review") this.#humanReview.add(exec);
    const downstream = await next();
    if (exec.signal.aborted) return { kind: "cancel" };
    if (action === "allow" || downstream.kind !== "allow") return downstream;
    return {
      kind: "ask",
      reason: markDecisionEscalation(
        `${reason ?? "Machine decision requires human review."} · ${summarizeToolCall(exec)}`,
      ),
    };
  }

  async #reviewTool(
    exec: ToolExecution,
    next: () => Promise<PreToolDecision>,
    signal: AbortSignal,
  ): Promise<PreToolDecision> {
    const spec = this.#spec;
    const guardrail = spec.guardrail;
    const start = performance.now();
    if (guardrail.tools.size > 0 && !guardrail.tools.has(exec.name)) return next();
    if (exec.signal.aborted) return next();
    const sessionId = exec.agent?.id;
    const base = { tool: exec.name, ...(sessionId === undefined ? {} : { sessionId }) };
    // Classified before any provider work so failure records still name the effect.
    const effect = classifyToolEffect(exec, guardrail.effectOverrides, (call) =>
      isLocalDelegation(this.ctx, call),
    );
    const evaluate = async () => {
      if (spec.permission !== "auto" && guardrail.autoOnly && !this.#isAuto(exec.agent)) return;
      if (effect === "internal") {
        this.#audit("guardrail", {
          ...base,
          action: "allow",
          driver: "deterministic-internal",
          durationMs: 0,
          policyVersion: guardrail.policyVersion,
          toolEffect: effect,
        });
        return { action: "allow" as const, driver: "deterministic-internal", reason: undefined };
      }
      const context = this.#toolContext(exec.agent, exec);
      let reviewContext = context.reviewContext;
      if (guardrail.includeToolContext) {
        const target = context.workspaceRoot
          ? JSON.stringify([context.environment, context.workspaceRoot])
          : undefined;
        if (target !== undefined) this.#screened.set(exec, target);
        reviewContext = { ...reviewContext, ...this.#facts.snapshot(exec, target) };
      }
      const prepared = prepareGuardrailRequest(
        exec.name,
        exec.arguments,
        guardrail.risks,
        { ...context, reviewContext },
        spec.privacy.outbound,
        INAPPLICABLE_RISKS[effect],
      );
      // Capture the context now, then let the native pipeline start before
      // doing provider work in shadow mode.
      if (spec.mode === "shadow") await Promise.resolve();
      const { result, verdict } = await this.#judge(prepared, signal);
      this.#audit("guardrail", {
        ...base,
        action: verdict.action,
        ...(verdict.action === "review" &&
        guardrail.reviewPolicy === "log" &&
        spec.mode === "enforce"
          ? { applied: "allow" }
          : {}),
        durationMs: Math.round(performance.now() - start),
        toolEffect: effect,
        ...(verdict.driver ? { driver: verdict.driver } : {}),
        ...(prepared.scopeUnknownReason ? { scopeUnknownReason: prepared.scopeUnknownReason } : {}),
        policyVersion: guardrail.policyVersion,
        judgments: {
          ...binaryJudgments(result),
          ...Object.fromEntries((prepared.inapplicableRisks ?? []).map((key) => [key, 0])),
        },
        ...(prepared.redactions === 0 ? {} : { redactions: prepared.redactions }),
      });
      return verdict;
    };
    const failed = (error: unknown) => {
      const errorKind = traceErrorKind(error);
      this.#audit("guardrail", {
        ...base,
        action: "error",
        errorKind,
        toolEffect: effect,
        policyVersion: guardrail.policyVersion,
        durationMs: Math.round(performance.now() - start),
      });
      this.ctx.logger.warn(
        `decision: guardrail evaluation failed for ${exec.name} (${errorKind}).`,
      );
    };
    if (spec.mode === "shadow") {
      void evaluate()
        .then((verdict) => {
          if (verdict && verdict.action !== "allow") {
            this.ctx.logger.info(
              `decision shadow: ${exec.name} would ${verdict.action} (${verdict.driver}).`,
            );
          }
        })
        .catch(failed);
      return next();
    }
    // Do not catch failures of downstream listeners or call next twice.
    let verdict;
    try {
      verdict = await evaluate();
    } catch (error) {
      failed(error);
      if (signal.aborted) return { kind: "cancel" };
      return this.#applyGuardrail(
        exec,
        guardrail.onFailure === "ask" ? "review" : guardrail.onFailure,
        "decision-layer: guardrail evaluation failed.",
        next,
      );
    }
    if (signal.aborted) return { kind: "cancel" };
    return verdict
      ? this.#applyGuardrail(
          exec,
          verdict.action,
          verdict.reason,
          next,
          guardrail.reviewPolicy === "log",
        )
      : next();
  }

  #installRouting(): void {
    const spec = this.#spec;
    const routing = spec.routing;
    this.ctx.on("agent/request", async ({ agent, turn, step, signal }, next) => {
      const fallback: LlmCallConfig = await next();
      if (signal.aborted) return fallback;
      const hint = taskHint(this.#stepContexts.take(agent, turn, step)?.messages ?? []);
      if (hint === undefined) return fallback;
      const safeHint = this.#redactString(hint);
      const base = { sessionId: agent.id };
      if (spec.mode === "shadow") {
        void Promise.resolve()
          .then(async () => {
            const result = await this.decision.evaluate(
              buildRoutingRequest(safeHint.value, routing),
              signal,
            );
            const routed = decideRouting(result, routing, fallback);
            if (routed !== fallback) {
              this.ctx.logger.info(
                `decision shadow: would route to ${routed.provider}/${routed.model}.`,
              );
            }
            this.#audit("routing", {
              ...base,
              action: routed === fallback ? "fallback" : `route:${routed.provider}/${routed.model}`,
              ...(safeHint.count === 0 ? {} : { redactions: safeHint.count }),
            });
          })
          .catch((error: unknown) => {
            this.ctx.logger.warn(`decision shadow: routing evaluation failed: ${String(error)}.`);
            this.#audit("routing", { ...base, action: "error", errorKind: traceErrorKind(error) });
          });
        return fallback;
      }
      try {
        const result = await this.decision.evaluate(
          buildRoutingRequest(safeHint.value, routing),
          signal,
        );
        const routed = decideRouting(result, routing, fallback);
        this.#audit("routing", {
          ...base,
          action: routed === fallback ? "fallback" : `route:${routed.provider}/${routed.model}`,
          ...(safeHint.count === 0 ? {} : { redactions: safeHint.count }),
        });
        return routed;
      } catch (error) {
        this.ctx.logger.warn(
          `decision: routing evaluation failed, keeping default: ${String(error)}.`,
        );
        this.#audit("routing", { ...base, action: "error", errorKind: traceErrorKind(error) });
        return fallback;
      }
    });
  }

  #installJudge(): void {
    const spec = this.#spec;
    const judge = spec.judge;
    this.ctx.on(
      "tools/post-execute",
      async (exec: ToolExecution, result: Readonly<ToolExecutionResult>, next) => {
        if (judge.tools.size > 0 && !judge.tools.has(exec.name)) return next();
        if (result.content.length === 0) return next();
        const safeResult = this.#redact(result);
        const sessionId = exec.agent?.id;
        const base = { tool: exec.name, ...(sessionId === undefined ? {} : { sessionId }) };
        if (spec.mode === "enforce" && safeResult.count > 0) {
          this.#audit("judge", { ...base, action: "block", redactions: safeResult.count });
          return {
            kind: "block",
            feedback: judgeFeedback(
              "decision-layer: original tool result contains host-detected secrets and was withheld.",
            ),
          };
        }
        if (spec.mode === "shadow") {
          void Promise.resolve()
            .then(async () => {
              const judgment = await this.decision.evaluate(
                buildJudgeRequest(
                  exec.name,
                  safeResult.value,
                  this.#toolContext(exec.agent, exec),
                  safeResult.count,
                  spec.privacy.outbound,
                ),
                exec.signal,
              );
              const verdict = decideJudge(judgment, judge, safeResult.count);
              if (verdict.action === "block") {
                this.ctx.logger.info(
                  `decision shadow: ${exec.name} result would be blocked (${verdict.pMax.toFixed(2)}).`,
                );
              }
              this.#audit("judge", {
                ...base,
                action: verdict.action,
                judgments: binaryJudgments(judgment),
                ...(safeResult.count === 0 ? {} : { redactions: safeResult.count }),
              });
            })
            .catch((error: unknown) => {
              this.ctx.logger.warn(`decision shadow: judge evaluation failed: ${String(error)}.`);
              this.#audit("judge", { ...base, action: "error", errorKind: traceErrorKind(error) });
            });
          return next();
        }
        try {
          const judgment = await this.decision.evaluate(
            buildJudgeRequest(
              exec.name,
              safeResult.value,
              this.#toolContext(exec.agent, exec),
              safeResult.count,
              spec.privacy.outbound,
            ),
            exec.signal,
          );
          const verdict = decideJudge(judgment, judge, safeResult.count);
          this.#audit("judge", {
            ...base,
            action: verdict.action,
            judgments: binaryJudgments(judgment),
            ...(safeResult.count === 0 ? {} : { redactions: safeResult.count }),
          });
          if (verdict.action === "accept") return next();
          return { kind: "block", feedback: judgeFeedback(verdict.reason) };
        } catch (error) {
          this.ctx.logger.warn(
            `decision: judge evaluation failed for ${exec.name}, accepting: ${String(error)}.`,
          );
          this.#audit("judge", { ...base, action: "error", errorKind: traceErrorKind(error) });
          return next();
        }
      },
    );
  }

  #installApproval(): void {
    const spec = this.#spec;
    const approval = spec.approval;
    const policyVersion = approvalPolicyVersion(approval, spec.machine.uncertain);
    this.ctx.on(
      "approval/request",
      async (req: ApprovalRequestEvent, next): Promise<ApprovalOutcome> => {
        if (spec.permission !== "machine" || this.#isAuto(req.agent)) return next();
        const pending =
          req.callId === undefined
            ? undefined
            : this.#pendingActions.get(req.agent)?.get(req.callId);
        if (isDecisionEscalation(req.reason) || (pending && this.#humanReview.has(pending))) {
          return spec.enforcement === "enforce" && spec.machine.uncertain === "deny"
            ? "rejected"
            : next();
        }
        const safeReason = this.#redactString(req.reason ?? "");
        const approvalContext = {
          ...this.#toolContext(req.agent, pending?.name === req.toolName ? pending : undefined),
          toolName: req.toolName,
          ...(pending?.name === req.toolName ? { arguments: pending.arguments } : {}),
        };
        const base = { tool: req.toolName, sessionId: req.agent.id };
        if (spec.enforcement === "shadow") {
          void Promise.resolve()
            .then(async () => {
              const capabilities = this.decision.provider().capabilities();
              const result = await this.decision.evaluate(
                buildMachineApprovalRequest(
                  req.toolName,
                  safeReason.value,
                  approvalContext,
                  spec.privacy.outbound,
                ),
                req.signal,
              );
              const qualified = trustedForAutoAllow(
                capabilities,
                result.resolvedModel ?? result.model,
                "approval",
                policyVersion,
              );
              const verdict = decideMachineApproval(
                result,
                approval,
                qualified,
                spec.machine.uncertain,
                approvalContext,
                req.reason,
              );
              this.ctx.logger.info(`decision shadow: ${req.toolName} would ${verdict.action}.`);
              this.#audit("approval", {
                ...base,
                action: verdict.action,
                policyVersion,
                judgments: binaryJudgments(result),
              });
            })
            .catch((error: unknown) => {
              this.ctx.logger.warn(
                `decision shadow: approval evaluation failed: ${String(error)}.`,
              );
              this.#audit("approval", {
                ...base,
                action: "error",
                policyVersion,
                errorKind: traceErrorKind(error),
              });
            });
          return next();
        }
        let action: "allow" | "review" | "deny";
        try {
          const capabilities = this.decision.provider().capabilities();
          const result = await this.decision.evaluate(
            buildMachineApprovalRequest(
              req.toolName,
              safeReason.value,
              approvalContext,
              spec.privacy.outbound,
            ),
            req.signal,
          );
          const qualified = trustedForAutoAllow(
            capabilities,
            result.resolvedModel ?? result.model,
            "approval",
            policyVersion,
          );
          action = decideMachineApproval(
            result,
            approval,
            qualified,
            spec.machine.uncertain,
            approvalContext,
            req.reason,
          ).action;
          this.#audit("approval", {
            ...base,
            action,
            policyVersion,
            judgments: binaryJudgments(result),
          });
        } catch (error) {
          this.ctx.logger.warn(
            `decision: approval evaluation failed for ${req.toolName}: ${String(error)}.`,
          );
          action = "review";
          this.#audit("approval", {
            ...base,
            action: "error",
            policyVersion,
            errorKind: traceErrorKind(error),
          });
        }
        if (action === "allow") return "allowed-once";
        if (action === "deny" || spec.machine.uncertain === "deny") return "rejected";
        return next();
      },
    );
  }
}
