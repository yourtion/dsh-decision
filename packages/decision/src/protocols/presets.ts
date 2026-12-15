/** Declarative provider presets and profile resolution. */
import {
  isApiKey,
  normalizeBaseUrl,
  validateHeaders,
  validateQuestionKinds,
  validateTimeoutMs,
  type ProviderPreset,
  type ProviderProfileConfig,
  type ResolvedProviderProfile,
} from "./types.js";

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: "vercel-jev",
    label: "Vercel AI Gateway (Jev)",
    protocol: "systemone",
    baseUrl: "https://ai-gateway.vercel.sh/typesafe",
    model: "typesafe-ai/jev",
    apiKeyEnv: "AI_GATEWAY_API_KEY",
    timeoutMs: 30_000,
  },
  {
    id: "typesafe-jev",
    label: "TypeSafe Direct (Jev)",
    protocol: "systemone",
    baseUrl: "https://api.typesafe.ai",
    model: "jev-latest",
    apiKeyEnv: "JEV_API_KEY",
    timeoutMs: 30_000,
  },
  {
    id: "openai",
    label: "OpenAI Decisions",
    protocol: "openai-decisions",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-6-luna",
    apiKeyEnv: "OPENAI_API_KEY",
    timeoutMs: 8_000,
  },
  {
    id: "openrouter",
    label: "OpenRouter Decisions",
    protocol: "openrouter-decisions",
    baseUrl: "https://openrouter.ai/api/alpha",
    model: "",
    apiKeyEnv: "OPENROUTER_API_KEY",
    timeoutMs: 8_000,
  },
  {
    id: "gemini",
    label: "Google Gemini Decisions",
    protocol: "gemini-decisions",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    model: "gemini-decision-1",
    apiKeyEnv: "GEMINI_API_KEY",
    timeoutMs: 8_000,
  },
] as const;

const PRESET_MAP = new Map<string, ProviderPreset>(
  PROVIDER_PRESETS.map((preset) => [preset.id, preset]),
);

const DEFAULT_TIMEOUT_BY_PROTOCOL: Readonly<Record<string, number>> = {
  systemone: 30_000,
  "openai-decisions": 8_000,
  "openrouter-decisions": 8_000,
};

export function getProviderPreset(id: string): ProviderPreset | undefined {
  return PRESET_MAP.get(id);
}

export interface ResolveProviderProfileOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly requireApiKey?: boolean;
  readonly requireModel?: boolean;
}

export function resolveProviderProfile(
  id: string,
  config: ProviderProfileConfig,
  options: ResolveProviderProfileOptions = {},
): ResolvedProviderProfile {
  const providerId = id.trim();
  if (!providerId) {
    throw new Error("dsh-decision: provider id must be non-empty.");
  }
  const label = `dsh-decision provider "${providerId}"`;

  const presetId =
    config.preset?.trim() || (config.protocol === undefined ? providerId : undefined);
  const preset = presetId ? getProviderPreset(presetId) : undefined;
  if (config.preset !== undefined && config.preset.trim() !== "" && !preset) {
    throw new Error(`${label}: unknown preset "${config.preset}".`);
  }

  const protocol = (config.protocol ?? preset?.protocol ?? "").trim();
  if (!protocol) {
    throw new Error(`${label}: protocol must be specified when no matching preset is used.`);
  }

  const rawBaseUrl = config.baseUrl ?? preset?.baseUrl;
  if (rawBaseUrl === undefined) {
    throw new Error(`${label}: baseUrl must be specified.`);
  }
  const baseUrl = normalizeBaseUrl(rawBaseUrl, label);

  const model = (config.model ?? preset?.model ?? "").trim();
  if (options.requireModel !== false && !model) {
    throw new Error(`${label}: model must be non-empty.`);
  }

  const rawApiKeyEnv = config.apiKeyEnv ?? preset?.apiKeyEnv;
  const apiKeyEnv = rawApiKeyEnv?.trim() || undefined;

  const envValue = apiKeyEnv && options.env ? options.env[apiKeyEnv]?.trim() : undefined;
  const inlineKey = config.apiKey?.trim();
  const apiKey = inlineKey || envValue || undefined;
  if (apiKey !== undefined && !isApiKey(apiKey)) {
    throw new Error(`${label}: apiKey contains invalid characters.`);
  }
  if (options.requireApiKey && !apiKey) {
    const hint = apiKeyEnv ? ` or set ${apiKeyEnv}` : "";
    throw new Error(`${label}: configure apiKey${hint}.`);
  }

  const timeoutMs = validateTimeoutMs(
    config.timeoutMs ?? preset?.timeoutMs ?? DEFAULT_TIMEOUT_BY_PROTOCOL[protocol] ?? 8_000,
    label,
  );
  const headers = validateHeaders(
    config.headers,
    label,
    protocol === "gemini-decisions" ? "google-api-key" : undefined,
  );
  const questionKinds = validateQuestionKinds(config.questionKinds, label);

  return {
    id: providerId,
    ...(preset ? { preset: preset.id } : {}),
    protocol,
    baseUrl,
    model,
    ...(apiKey !== undefined ? { apiKey } : {}),
    ...(apiKeyEnv !== undefined ? { apiKeyEnv } : {}),
    timeoutMs,
    ...(headers !== undefined ? { headers } : {}),
    ...(questionKinds !== undefined ? { questionKinds } : {}),
  };
}
