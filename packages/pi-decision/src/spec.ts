import {
  BUILTIN_PROTOCOLS,
  PROVIDER_PRESETS,
  defaultAuditPath,
  resolveGuardrailRisks,
  resolveProviderProfile,
  type DecisionMode,
  type GuardrailFailure,
  type GuardrailRisksInput,
  type GuardrailSpec,
  type OutboundPrivacy,
  type ResolvedGuardrailRisks,
  type ResolvedProviderProfile,
} from "@techs/dsh-decision/kernel";

export interface PiGuardrailSpec {
  readonly mode: DecisionMode;
  readonly guardrail: GuardrailSpec;
  readonly outbound: OutboundPrivacy;
  /** Audit-trace switch and file path. */
  readonly audit: { readonly enabled: boolean; readonly path: string };
}

const PI_PROVIDERS = [...PROVIDER_PRESETS.map((preset) => preset.id), "custom"] as const;
const PROTOCOL_IDS = BUILTIN_PROTOCOLS.map((protocol) => protocol.id);

export function resolvePiProviderProfile(env: NodeJS.ProcessEnv): ResolvedProviderProfile {
  const providerId = choice(
    env.PI_DECISION_PROVIDER,
    PI_PROVIDERS,
    "PI_DECISION_PROVIDER",
    "vercel-jev",
  );
  const protocol = env.PI_DECISION_PROTOCOL?.trim() || undefined;
  if (protocol !== undefined && !PROTOCOL_IDS.includes(protocol)) {
    throw new Error(`pi-decision: PI_DECISION_PROTOCOL must be one of ${PROTOCOL_IDS.join(", ")}.`);
  }
  if (providerId === "custom" && protocol === undefined) {
    throw new Error(
      `pi-decision: PI_DECISION_PROTOCOL is required when PI_DECISION_PROVIDER=custom.`,
    );
  }
  const rawTimeout = env.PI_DECISION_TIMEOUT_MS?.trim();
  if (rawTimeout !== undefined && rawTimeout !== "" && !/^\d+$/.test(rawTimeout)) {
    throw new Error("pi-decision: PI_DECISION_TIMEOUT_MS must be a positive integer.");
  }
  const baseUrl = env.PI_DECISION_BASE_URL?.trim() || undefined;
  const model = env.PI_DECISION_MODEL?.trim() || undefined;
  const apiKey = env.PI_DECISION_API_KEY?.trim() || undefined;
  return resolveProviderProfile(
    providerId,
    {
      ...(providerId === "custom" ? {} : { preset: providerId }),
      ...(protocol === undefined ? {} : { protocol }),
      ...(baseUrl === undefined ? {} : { baseUrl }),
      ...(model === undefined ? {} : { model }),
      ...(apiKey === undefined ? {} : { apiKey }),
      ...(rawTimeout ? { timeoutMs: Number(rawTimeout) } : {}),
    },
    { env, requireApiKey: true, requireModel: true },
  );
}

function choice<T extends string>(
  value: string | undefined,
  allowed: readonly T[],
  name: string,
  fallback: T,
): T {
  if (value === undefined || value === "") return fallback;
  if (allowed.includes(value as T)) return value as T;
  throw new Error(`pi-decision: ${name} must be one of ${allowed.join(", ")}.`);
}

function flag(value: string | undefined, name: string, fallback: boolean): boolean {
  if (value === undefined || value === "") return fallback;
  if (value === "on" || value === "1") return true;
  if (value === "off" || value === "0") return false;
  throw new Error(`pi-decision: ${name} must be on or off.`);
}

/**
 * Parse `PI_DECISION_RISKS` as the same JSON shape as the dsh guardrail risk
 * config — `{"risks": {...}, "customRisks": {...}}` — to disable or reword
 * built-in dimensions and append custom ones. Omitted env uses the shared
 * defaults; invalid JSON or risk config fails loud at load.
 */
export function resolvePiRisks(env: NodeJS.ProcessEnv): ResolvedGuardrailRisks {
  const raw = env.PI_DECISION_RISKS;
  let input: GuardrailRisksInput;
  if (raw === undefined || raw === "") {
    input = {};
  } else {
    try {
      input = JSON.parse(raw) as GuardrailRisksInput;
    } catch (error) {
      throw new Error("pi-decision: PI_DECISION_RISKS is not valid JSON.", { cause: error });
    }
  }
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const keys = Object.keys(input);
    const configKeys = ["risks", "customRisks", "allowBelow", "denyAt"];
    const extraKeys = keys.filter((key) => !configKeys.includes(key));
    if (extraKeys.length !== 0) {
      if (extraKeys.length === keys.length) {
        // Earlier documentation described PI_DECISION_RISKS as a custom-risk map.
        return resolveGuardrailRisks({ customRisks: input as GuardrailRisksInput["customRisks"] });
      }
      throw new Error(`pi-decision: unknown PI_DECISION_RISKS fields: ${extraKeys.join(", ")}.`);
    }
  }
  return resolveGuardrailRisks(input);
}

export function resolvePiGuardrailSpec(env: NodeJS.ProcessEnv): PiGuardrailSpec {
  const mode = choice(
    env.PI_DECISION_ENFORCEMENT,
    ["shadow", "enforce"],
    "PI_DECISION_ENFORCEMENT",
    "shadow",
  );
  const onFailure = choice<GuardrailFailure>(
    env.PI_DECISION_ON_FAILURE,
    ["allow", "ask", "deny"],
    "PI_DECISION_ON_FAILURE",
    "allow",
  );
  const tools = new Set(
    (env.PI_DECISION_TOOLS ?? "")
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean),
  );
  const { risks, policyVersion } = resolvePiRisks(env);
  return {
    mode,
    // pi has no approval chain to escalate to: `review` blocks in enforce, which
    // is the `block` stance. The context-splitting strategies stay dsh-only.
    guardrail: {
      enabled: true,
      tools,
      risks,
      policyVersion,
      onFailure,
      splitScopeState: false,
      reviewPolicy: "block",
    },
    outbound: choice(env.PI_DECISION_OUTBOUND, ["redact", "raw"], "PI_DECISION_OUTBOUND", "redact"),
    audit: {
      enabled: flag(env.PI_DECISION_AUDIT, "PI_DECISION_AUDIT", true),
      path: env.PI_DECISION_AUDIT_PATH ?? defaultAuditPath("pi"),
    },
  };
}
