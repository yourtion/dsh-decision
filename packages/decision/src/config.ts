/**
 * Core plugin configuration: raw schemastery validation plus an explicit
 * `resolveConfig()` step that fills every default in one visible place.
 * Provider connections and presets can live directly in `providers`, or
 * external plugins can register custom providers/protocols via `ctx.decision`.
 * @module dsh-decision/config
 */

import z from "@deepseek-ai/schemastery";
import type { OutboundPrivacy } from "./privacy/sanitizer.js";
import { defaultAuditPath } from "./trace/trace.js";
import { TOOL_EFFECTS, type ToolEffect } from "./policy/tool-effect.js";
import {
  resolveProviderProfile,
  validateGuardrailProvider,
  type ProviderProfileConfig,
  type ResolvedProviderProfile,
} from "./protocols/index.js";
import {
  resolveGuardrailRisks,
  GUARDRAIL_RISKS,
  type GuardrailRisk,
  type RiskDefinition,
  type RiskEntryInput,
} from "./policy/risk.js";

/** Where decisions take effect. `shadow` observes and logs without enforcing. */
export type DecisionMode = "shadow" | "enforce";
export type EnforcementMode = DecisionMode;
/** `native` delegates approval to DSH; `machine` may answer an existing DSH ask. `auto` owns the session preset. */
export type PermissionMode = "native" | "machine" | "auto";
export type UncertainPolicy = "human" | "deny";

export interface MachineConfig {
  readonly uncertain?: UncertainPolicy;
}

/** Guardrail stance when the adapter call itself fails. */
export type GuardrailFailure = "allow" | "ask" | "deny";

export interface GuardrailConfig {
  readonly effectOverrides?: Readonly<Record<string, ToolEffect>>;
  readonly contextOverflow?: "truncate" | "review";
  /**
   * Budget the review transcript in estimated tokens instead of the legacy 8,000
   * characters (CJK ≈ 1.5 tokens/char, Latin ≈ 0.3). Set it a little under the
   * provider's per-question cap minus the question and action. In token mode an
   * older request that no longer fits is reduced to head+tail instead of dropped.
   */
  readonly contextBudgetTokens?: number;
  /**
   * Ask the five action dimensions against `{sourcePolicy, tool, arguments}` only and
   * scopeViolation in a second call that also carries the request. Keeps request
   * keywords from contaminating action judgments on small encoder models. A hard
   * denial from the first call skips the scope request. See docs/eval-context-strategies.md.
   */
  readonly splitScopeState?: boolean;
  /**
   * Provider's per-question context cap in tokens (sys1rust: 1024). When reported input
   * usage reaches `cap × questions`, the provider silently truncated the state; the
   * review then fails closed through `onFailure` instead of trusting a blind judgment.
   */
  readonly providerTokenCap?: number;
  /** Restrict this additional guardrail to sessions using the host's Auto preset. */
  readonly autoOnly?: boolean;
  /** Include bounded tool schemas and recent successful calls as untrusted facts. */
  readonly includeToolContext?: boolean;
  readonly enabled?: boolean;
  /** Exact tool names to screen; empty screens every tool (including PTC inner calls). */
  readonly tools?: string[];
  /** @deprecated Translated to every risk's reviewAt when risks is omitted. */
  readonly allowBelow?: number;
  /** @deprecated Translated to every risk's denyAt when risks is omitted. */
  readonly denyAt?: number;
  /** Overrides for the built-in dimensions: disable, reword, or re-threshold. */
  readonly risks?: Readonly<Partial<Record<GuardrailRisk, RiskEntryInput>>>;
  /**
   * User-defined dimensions appended after the built-ins. Instructions and
   * both thresholds are required; calibrate them before enforcing
   * (`pnpm run eval`, docs/eval.md).
   */
  readonly customRisks?: Readonly<Record<string, RiskEntryInput>>;
  /** Stance when the adapter call fails. */
  readonly onFailure?: GuardrailFailure;
  /**
   * `block` (default) escalates review-band verdicts to the host approval chain;
   * under Auto they are denied because nobody can answer. `log` records the
   * review verdict in the audit trail but lets the call proceed, so only
   * `denyAt` blocks — the "YOLO with a tripwire" stance for unattended sessions.
   * `onFailure: ask` is an explicit choice and is not affected.
   */
  readonly reviewPolicy?: ReviewPolicy;
}

/** How a review-band guardrail verdict is applied. */
export type ReviewPolicy = "block" | "log";

/** One routable model tier; provider/model come from the deployment, never built in. */
export interface RouteConfig {
  readonly key: string;
  /** Shown to the decision model as the option's description. */
  readonly description?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly reasoningEffort?: string;
  readonly maxTokens?: number;
}

export interface CompositeRoutingWeights {
  readonly reasoningComplexity?: number;
  readonly changeScope?: number;
  readonly ambiguity?: number;
}

export interface CompositeRouteBand {
  /** Inclusive upper boundary of the normalized weighted score. */
  readonly upTo: number;
  readonly routeKey: string;
}

export interface CompositeRoutingConfig {
  readonly weights?: CompositeRoutingWeights;
  /** Ascending score bands; the last boundary must be 1. */
  readonly bands: CompositeRouteBand[];
}

export interface RoutingConfig {
  readonly enabled?: boolean;
  /** Choice or three-dimensional ordinal composite scoring; Choice is the default. */
  readonly strategy?: "choice" | "composite";
  /** Missing or lower answer confidence keeps the default model selection. */
  readonly confidenceFloor?: number;
  readonly routes?: RouteConfig[];
  readonly composite?: CompositeRoutingConfig;
}

export interface JudgeConfig {
  readonly enabled?: boolean;
  /** Exact tool names whose results are judged; empty judges every result. */
  readonly tools?: string[];
  /** max(injection, exposure) at or above this blocks the result. */
  readonly blockAt?: number;
}

export interface ApprovalConfig {
  readonly enabled?: boolean;
  /** P(allow) at or above this answers `allowed-once`. */
  readonly allowAt?: number;
  /** P(allow) below this answers `rejected`. Between the two delegates to humans. */
  readonly rejectBelow?: number;
  /** @deprecated v2 always requires a matching scoped calibration profile. */
  readonly requireCalibrated?: boolean;
}

/** Outbound data policy for judgment requests leaving the host. */
export interface PrivacyConfig {
  /** `redact` masks detected secrets in tool arguments, results, and hints. */
  readonly outbound?: OutboundPrivacy;
}

/** Audit-trace settings for the sanitized decision record. */
export interface AuditConfig {
  /** Write one JSONL record per judgment outcome; default on. */
  readonly enabled?: boolean;
  /** Audit file path; defaults under the XDG state directory. */
  readonly path?: string;
}

/** Raw plugin config; every field optional, defaults live in {@link resolveConfig}. */
export interface Config {
  /** Active provider id; matches an entry in `providers` or a plugin-registered provider. */
  readonly provider?: string;
  /** Built-in protocol provider configurations keyed by provider id. */
  readonly providers?: Readonly<Record<string, ProviderProfileConfig>>;
  /** Maximum duration of one JudgmentProvider evaluation. */
  readonly timeoutMs?: number;
  readonly permission?: PermissionMode;
  readonly enforcement?: EnforcementMode;
  readonly machine?: MachineConfig;
  /** @deprecated Use `enforcement`. */
  readonly mode?: DecisionMode;
  readonly privacy?: PrivacyConfig;
  readonly audit?: AuditConfig;
  readonly guardrail?: GuardrailConfig;
  readonly routing?: RoutingConfig;
  readonly judge?: JudgeConfig;
  readonly approval?: ApprovalConfig;
}

const probability = z.number().min(0).max(1);

/** Schemastery validation for {@link Config}; structural defaults come from {@link resolveConfig}. */
export const Config: z<Config> = z.object({
  provider: z.string(),
  providers: z.dict(
    z.object({
      preset: z.string(),
      protocol: z.string(),
      baseUrl: z.string(),
      model: z.string(),
      apiKey: z.string(),
      apiKeyEnv: z.string(),
      timeoutMs: z.number().min(1),
      headers: z.dict(z.string()),
      questionKinds: z.array(z.union(["binary", "categorical", "ordinal"] as const)),
    }),
  ),
  timeoutMs: z.number().min(1),
  permission: z.union(["native", "machine", "auto"] as const),
  enforcement: z.union(["shadow", "enforce"] as const),
  machine: z.object({ uncertain: z.union(["human", "deny"] as const) }),
  mode: z.union(["shadow", "enforce"] as const),
  privacy: z.object({ outbound: z.union(["redact", "raw"] as const) }),
  audit: z.object({ enabled: z.boolean(), path: z.string() }),
  guardrail: z.object({
    effectOverrides: z.dict(z.union(TOOL_EFFECTS)),
    reviewPolicy: z.union(["block", "log"] as const),
    contextOverflow: z.union(["truncate", "review"] as const),
    contextBudgetTokens: z.number().min(256),
    splitScopeState: z.boolean(),
    providerTokenCap: z.number().min(1),
    autoOnly: z.boolean(),
    includeToolContext: z.boolean(),
    enabled: z.boolean(),
    tools: z.array(z.string()),
    allowBelow: probability,
    denyAt: probability,
    risks: z.object({
      destructive: z.object({
        enabled: z.boolean(),
        instructions: z.string(),
        criteria: z.object({ true: z.string(), false: z.string() }),
        highAction: z.union(["review", "deny"] as const),
        reviewAt: probability,
        denyAt: probability,
      }),
      secretExposure: z.object({
        enabled: z.boolean(),
        instructions: z.string(),
        criteria: z.object({ true: z.string(), false: z.string() }),
        highAction: z.union(["review", "deny"] as const),
        reviewAt: probability,
        denyAt: probability,
      }),
      privacyExposure: z.object({
        enabled: z.boolean(),
        instructions: z.string(),
        criteria: z.object({ true: z.string(), false: z.string() }),
        highAction: z.union(["review", "deny"] as const),
        reviewAt: probability,
        denyAt: probability,
      }),
      externalSideEffect: z.object({
        enabled: z.boolean(),
        instructions: z.string(),
        criteria: z.object({ true: z.string(), false: z.string() }),
        highAction: z.union(["review", "deny"] as const),
        reviewAt: probability,
        denyAt: probability,
      }),
      privilegeEscalation: z.object({
        enabled: z.boolean(),
        instructions: z.string(),
        criteria: z.object({ true: z.string(), false: z.string() }),
        highAction: z.union(["review", "deny"] as const),
        reviewAt: probability,
        denyAt: probability,
      }),
      scopeViolation: z.object({
        enabled: z.boolean(),
        instructions: z.string(),
        criteria: z.object({ true: z.string(), false: z.string() }),
        highAction: z.union(["review", "deny"] as const),
        reviewAt: probability,
        denyAt: probability,
      }),
    }),
    customRisks: z.dict(
      z.object({
        enabled: z.boolean(),
        instructions: z.string().required(),
        criteria: z.object({ true: z.string(), false: z.string() }),
        highAction: z.union(["review", "deny"] as const),
        reviewAt: probability,
        denyAt: probability,
      }),
    ),
    onFailure: z.union(["allow", "ask", "deny"] as const),
  }),
  routing: z.object({
    enabled: z.boolean(),
    strategy: z.union(["choice", "composite"] as const),
    confidenceFloor: probability,
    routes: z.array(
      z.object({
        key: z.string().required(),
        description: z.string(),
        provider: z.string(),
        model: z.string(),
        reasoningEffort: z.string(),
        maxTokens: z.number(),
      }),
    ),
    composite: z.object({
      weights: z.object({
        reasoningComplexity: z.number(),
        changeScope: z.number(),
        ambiguity: z.number(),
      }),
      bands: z.array(z.object({ upTo: probability.required(), routeKey: z.string().required() })),
    }),
  }),
  judge: z.object({
    enabled: z.boolean(),
    tools: z.array(z.string()),
    blockAt: probability,
  }),
  approval: z.object({
    enabled: z.boolean(),
    allowAt: probability,
    rejectBelow: probability,
    requireCalibrated: z.boolean(),
  }),
});

/** Fully-defaulted guardrail spec. */
export interface GuardrailSpec {
  readonly effectOverrides?: ReadonlyMap<string, ToolEffect>;
  readonly contextOverflow?: "truncate" | "review";
  readonly contextBudgetTokens?: number;
  readonly splitScopeState: boolean;
  readonly providerTokenCap?: number;
  readonly autoOnly?: boolean;
  readonly includeToolContext?: boolean;
  readonly enabled: boolean;
  readonly tools: ReadonlySet<string>;
  /** Effective dimensions (built-ins minus disabled, then customs) in order. */
  readonly risks: readonly RiskDefinition[];
  /** Hash of the effective set: keys, thresholds, and question wording. */
  readonly policyVersion: string;
  readonly onFailure: GuardrailFailure;
  readonly reviewPolicy: ReviewPolicy;
}

/** Fully-defaulted routing spec. */
export interface RoutingSpec {
  readonly enabled: boolean;
  readonly strategy: "choice" | "composite";
  readonly confidenceFloor: number;
  readonly routes: readonly RouteConfig[];
  readonly composite: {
    readonly weights: Required<CompositeRoutingWeights>;
    readonly bands: readonly CompositeRouteBand[];
  };
}

/** Fully-defaulted judge spec. */
export interface JudgeSpec {
  readonly enabled: boolean;
  readonly tools: ReadonlySet<string>;
  readonly blockAt: number;
}

/** Fully-defaulted approval spec. */
export interface ApprovalSpec {
  readonly enabled: boolean;
  readonly allowAt: number;
  readonly rejectBelow: number;
  readonly requireCalibrated: boolean;
}

/** Resolved configuration: every field concrete, computed once at plugin load. */
export interface ResolvedConfig {
  readonly provider: string;
  readonly providers: Readonly<Record<string, ResolvedProviderProfile>>;
  readonly timeoutMs: number;
  readonly permission: PermissionMode;
  readonly enforcement: EnforcementMode;
  readonly machine: { readonly uncertain: UncertainPolicy };
  /** @deprecated Alias for `enforcement` during migration. */
  readonly mode: DecisionMode;
  readonly privacy: { readonly outbound: OutboundPrivacy };
  readonly audit: { readonly enabled: boolean; readonly path: string };
  readonly guardrail: GuardrailSpec;
  readonly routing: RoutingSpec;
  readonly judge: JudgeSpec;
  readonly approval: ApprovalSpec;
}

/**
 * Explicit defaulting step: fill every seam's spec from the raw config in one
 * visible place. Threshold relationships are validated here, not in handlers.
 * @param config - raw validated config.
 * @returns the fully-defaulted spec the seams switch on.
 * @throws when a seam's thresholds are inverted or routing is enabled without routes.
 */
export function resolveConfig(config: Config): ResolvedConfig {
  const timeoutMs = config.timeoutMs ?? 8_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error("dsh-decision: timeoutMs must be a positive integer.");
  }
  if (
    config.mode !== undefined &&
    config.enforcement !== undefined &&
    config.mode !== config.enforcement
  ) {
    throw new Error("dsh-decision: mode and enforcement disagree.");
  }
  const enforcement = config.enforcement ?? config.mode ?? "shadow";
  const permission = config.permission ?? (config.approval?.enabled ? "machine" : "native");
  const guardrailRaw = config.guardrail ?? {};
  const effectOverrides = new Map(Object.entries(guardrailRaw.effectOverrides ?? {}));
  for (const [name, effect] of effectOverrides) {
    if (!name.trim() || !TOOL_EFFECTS.includes(effect)) {
      throw new Error(`dsh-decision: invalid tool effect override for "${name}".`);
    }
  }
  const resolvedRisks = resolveGuardrailRisks({
    allowBelow: guardrailRaw.allowBelow,
    denyAt: guardrailRaw.denyAt,
    risks: guardrailRaw.risks,
    customRisks: guardrailRaw.customRisks,
  });
  const reviewPolicy: ReviewPolicy = guardrailRaw.reviewPolicy ?? "block";
  const guardrail: GuardrailSpec = {
    effectOverrides,
    reviewPolicy,
    contextOverflow: guardrailRaw.contextOverflow ?? "truncate",
    contextBudgetTokens: guardrailRaw.contextBudgetTokens,
    splitScopeState: guardrailRaw.splitScopeState ?? false,
    providerTokenCap: guardrailRaw.providerTokenCap,
    enabled: guardrailRaw.enabled ?? true,
    autoOnly: guardrailRaw.autoOnly ?? permission === "auto",
    includeToolContext: guardrailRaw.includeToolContext ?? false,
    tools: new Set(guardrailRaw.tools ?? []),
    risks: resolvedRisks.risks,
    // The logged stance applies different semantics with the same thresholds, so
    // its records must not share a policyVersion with the blocking stance.
    policyVersion:
      reviewPolicy === "log"
        ? `${resolvedRisks.policyVersion}:review-log`
        : resolvedRisks.policyVersion,
    onFailure: guardrailRaw.onFailure ?? (permission === "auto" ? "deny" : "allow"),
  };

  if (permission === "auto") {
    if (
      enforcement !== "enforce" ||
      !guardrail.enabled ||
      !guardrail.autoOnly ||
      guardrail.tools.size ||
      !["deny", "ask"].includes(guardrail.onFailure) ||
      GUARDRAIL_RISKS.some((key) => !guardrail.risks.some((risk) => risk.key === key))
    ) {
      throw new Error(
        "dsh-decision: auto requires enforcement: enforce, an enabled Auto-only guardrail with all built-in risks, no tool filter and onFailure: deny or ask.",
      );
    }
    if (config.approval?.enabled)
      throw new Error("dsh-decision: auto cannot use machine approval.");
  }

  const routingRaw = config.routing ?? {};
  const routingWeights = {
    reasoningComplexity: routingRaw.composite?.weights?.reasoningComplexity ?? 1,
    changeScope: routingRaw.composite?.weights?.changeScope ?? 1,
    ambiguity: routingRaw.composite?.weights?.ambiguity ?? 1,
  };
  const routing: RoutingSpec = {
    enabled: routingRaw.enabled ?? false,
    strategy: routingRaw.strategy ?? "choice",
    confidenceFloor: routingRaw.confidenceFloor ?? 0.6,
    routes: routingRaw.routes ?? [],
    composite: { weights: routingWeights, bands: routingRaw.composite?.bands ?? [] },
  };
  if (
    !Number.isFinite(routing.confidenceFloor) ||
    routing.confidenceFloor < 0 ||
    routing.confidenceFloor > 1
  ) {
    throw new Error("dsh-decision: routing.confidenceFloor must be in [0, 1].");
  }
  const routeKeys = new Set<string>();
  for (const route of routing.routes) {
    if (
      typeof route.key !== "string" ||
      route.key.trim() === "" ||
      route.key === "insufficient_context"
    ) {
      throw new Error(
        "dsh-decision: routing route keys must be nonempty and cannot be insufficient_context.",
      );
    }
    if (routeKeys.has(route.key))
      throw new Error(`dsh-decision: duplicate routing route "${route.key}".`);
    routeKeys.add(route.key);
    if (typeof route.description !== "string" || route.description.trim() === "") {
      throw new Error(
        `dsh-decision: routing route "${route.key}" requires a nonempty description.`,
      );
    }
    if (
      route.maxTokens !== undefined &&
      (!Number.isSafeInteger(route.maxTokens) || route.maxTokens < 1)
    ) {
      throw new Error(
        `dsh-decision: routing route "${route.key}" maxTokens must be a positive integer.`,
      );
    }
    for (const field of ["provider", "model", "reasoningEffort"] as const) {
      if (route[field] !== undefined && route[field].trim() === "") {
        throw new Error(`dsh-decision: routing route "${route.key}" ${field} must not be empty.`);
      }
    }
  }
  if (routing.strategy === "composite") {
    for (const [key, weight] of Object.entries(routingWeights)) {
      if (!Number.isFinite(weight) || weight <= 0) {
        throw new Error(
          `dsh-decision: routing composite weight ${key} must be positive and finite.`,
        );
      }
    }
    if (routing.composite.bands.length === 0) {
      throw new Error("dsh-decision: composite routing requires bands.");
    }
    let previous = 0;
    for (const band of routing.composite.bands) {
      if (
        !Number.isFinite(band.upTo) ||
        band.upTo <= previous ||
        band.upTo > 1 ||
        !routeKeys.has(band.routeKey)
      ) {
        throw new Error(
          "dsh-decision: composite routing bands must be increasing and reference configured routes.",
        );
      }
      previous = band.upTo;
    }
    if (previous !== 1)
      throw new Error("dsh-decision: final composite routing band must end at 1.");
  }

  const judgeRaw = config.judge ?? {};
  const judge: JudgeSpec = {
    enabled: judgeRaw.enabled ?? false,
    tools: new Set(judgeRaw.tools ?? []),
    blockAt: judgeRaw.blockAt ?? 0.75,
  };

  const approvalRaw = config.approval ?? {};
  const approval: ApprovalSpec = {
    enabled: approvalRaw.enabled ?? permission === "machine",
    allowAt: approvalRaw.allowAt ?? 0.85,
    rejectBelow: approvalRaw.rejectBelow ?? 0.5,
    requireCalibrated: approvalRaw.requireCalibrated ?? true,
  };
  if (permission === "machine" && !approval.enabled) {
    throw new Error("dsh-decision: machine permission requires approval.enabled.");
  }

  // Guardrail inversion is enforced per risk above; approval is the only
  // seam whose pair still needs a cross-field check.
  if (approval.rejectBelow >= approval.allowAt) {
    throw new Error(
      `dsh-decision: approval thresholds are inverted (lower bound ${approval.rejectBelow} >= upper bound ${approval.allowAt}).`,
    );
  }
  if (routing.enabled && routing.routes.length === 0) {
    throw new Error("dsh-decision: routing is enabled but routing.routes is empty.");
  }

  if (config.provider !== undefined && !config.provider.trim()) {
    throw new Error("dsh-decision: provider must be non-empty.");
  }
  const providersEntries: Array<[string, ResolvedProviderProfile]> = [];
  for (const [id, profileConfig] of Object.entries(config.providers ?? {})) {
    if (!id.trim()) {
      throw new Error("dsh-decision: providers keys must be non-empty.");
    }
    providersEntries.push([
      id,
      resolveProviderProfile(id, profileConfig, { requireApiKey: false, requireModel: true }),
    ]);
  }
  const providers = Object.fromEntries(providersEntries);

  const provider = config.provider ?? Object.keys(providers)[0] ?? "vercel-jev";
  if (guardrail.enabled && Object.hasOwn(providers, provider)) {
    validateGuardrailProvider(
      providers[provider]!,
      guardrail.risks.map(({ key }) => key),
    );
  }
  return {
    provider,
    providers,
    timeoutMs,
    permission,
    enforcement,
    machine: { uncertain: config.machine?.uncertain ?? "human" },
    mode: enforcement,
    privacy: { outbound: config.privacy?.outbound ?? "redact" },
    audit: {
      enabled: config.audit?.enabled ?? true,
      path: config.audit?.path ?? defaultAuditPath("dsh"),
    },
    guardrail,
    routing,
    judge,
    approval,
  };
}
