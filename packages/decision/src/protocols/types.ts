/** Host-neutral protocol contracts and validation helpers. */
import type { JudgmentProvider, JudgmentQuestion } from "../judgment.js";

export type BuiltinProtocolId =
  | "systemone"
  | "openai-decisions"
  | "openrouter-decisions"
  | "gemini-decisions";
export type ProtocolId = string;

export interface ProtocolConnection {
  readonly id: string;
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey?: string;
  readonly timeoutMs: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly questionKinds?: readonly JudgmentQuestion["kind"][];
}

export interface JudgmentProtocol {
  readonly id: ProtocolId;
  readonly label: string;
  readonly probabilitySource: "native" | "estimated";
  readonly authMode: "bearer" | "optional" | "google-api-key";
  readonly defaultTimeoutMs: number;
  createProvider(connection: ProtocolConnection, fetchImpl?: typeof fetch): JudgmentProvider;
}

export interface ProviderPreset {
  readonly id: string;
  readonly label: string;
  readonly protocol: BuiltinProtocolId;
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKeyEnv?: string;
  readonly timeoutMs: number;
}

export interface ProviderProfileConfig {
  readonly preset?: string;
  readonly protocol?: string;
  readonly baseUrl?: string;
  readonly model?: string;
  readonly apiKey?: string;
  readonly apiKeyEnv?: string;
  readonly timeoutMs?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly questionKinds?: JudgmentQuestion["kind"][];
}

export interface ResolvedProviderProfile {
  readonly id: string;
  readonly preset?: string;
  readonly protocol: string;
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKey?: string;
  readonly apiKeyEnv?: string;
  readonly timeoutMs: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly questionKinds?: readonly JudgmentQuestion["kind"][];
}

export const isCredentialRef = (ref: string): boolean => /^[A-Za-z_][A-Za-z0-9_]*$/.test(ref);

export const isApiKey = (value: string): boolean => /^[\x21-\x7e]+$/.test(value);

const VALID_KINDS = new Set<JudgmentQuestion["kind"]>(["binary", "categorical", "ordinal"]);
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const RESERVED_HEADERS = new Set(["authorization", "content-type"]);
export const GOOGLE_API_KEY_HEADER = "x-goog-api-key";

export function normalizeBaseUrl(value: string, label: string): string {
  if (typeof value !== "string" || !value.trim() || value.length > 2048 || /[\s?#]/.test(value)) {
    throw new Error(
      `${label}: baseUrl must be a valid HTTP(S) URL without spaces, query or fragment.`,
    );
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${label}: baseUrl must be a valid HTTP(S) URL.`);
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password) {
    throw new Error(`${label}: baseUrl must use HTTP(S) without embedded credentials.`);
  }
  return value.replace(/\/+$/, "");
}

export function validateTimeoutMs(timeoutMs: number, label: string): number {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 4_294_967_295) {
    throw new Error(`${label}: timeoutMs must be a positive uint32 integer.`);
  }
  return timeoutMs;
}

export function validateHeaders(
  headers: Readonly<Record<string, string>> | undefined,
  label: string,
  authMode?: JudgmentProtocol["authMode"],
): Readonly<Record<string, string>> | undefined {
  if (headers === undefined) return undefined;
  const entries: Array<[string, string]> = [];
  for (const [rawName, value] of Object.entries(headers)) {
    const name = rawName.trim();
    if (!name || !HEADER_NAME_RE.test(name)) {
      throw new Error(`${label}: invalid header name ${JSON.stringify(rawName)}.`);
    }
    const lowerName = name.toLowerCase();
    if (
      RESERVED_HEADERS.has(lowerName) ||
      (authMode === "google-api-key" && lowerName === GOOGLE_API_KEY_HEADER)
    ) {
      throw new Error(`${label}: header ${JSON.stringify(name)} is managed by the protocol.`);
    }
    if (typeof value !== "string" || /[\r\n\0]/.test(value)) {
      throw new Error(`${label}: invalid value for header ${JSON.stringify(name)}.`);
    }
    entries.push([name, value]);
  }
  return entries.length === 0 ? undefined : Object.fromEntries(entries);
}

export function validateQuestionKinds(
  kinds: readonly JudgmentQuestion["kind"][] | undefined,
  label: string,
): readonly JudgmentQuestion["kind"][] | undefined {
  if (kinds === undefined || kinds.length === 0) return undefined;
  const deduped = [...new Set(kinds)];
  if (deduped.some((kind) => !VALID_KINDS.has(kind))) {
    throw new Error(`${label}: questionKinds must contain binary, categorical or ordinal.`);
  }
  return deduped;
}
