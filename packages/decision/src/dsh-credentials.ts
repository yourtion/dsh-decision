import type { Context } from "@deepseek-ai/cordis";
import { protocolApiKeyHeader } from "./protocols/http.js";
import {
  isApiKey,
  isCredentialRef,
  type JudgmentProtocol,
  type ResolvedProviderProfile,
} from "./protocols/index.js";
import { DecisionError } from "./types.js";

export { isApiKey, isCredentialRef };

export interface CredentialInfo {
  readonly configured: boolean;
  readonly source?: string;
  readonly masked?: string;
  readonly writable: boolean;
}

/** Optional structural contract, so hosts without dsh-credentials still work. */
export interface CredentialService {
  resolve(ref: string): Promise<{ readonly value: string } | undefined>;
  describe(ref: string): Promise<CredentialInfo>;
  set(ref: string, value: string): Promise<void>;
  unset(ref: string): Promise<void>;
}

export interface ProfileCredentialStatus extends CredentialInfo {
  readonly available: boolean;
  readonly removable: boolean;
  readonly reference?: string;
}

export function credentialService(ctx: Context): CredentialService | undefined {
  return ctx.get("credentials");
}

export function defaultCredentialRef(id: string): string {
  const sanitized = id
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toUpperCase();
  return `DSH_DECISION_${sanitized || "PROVIDER"}_API_KEY`;
}

/** Inspect credential state for the Web panel without resolving raw secret values. */
export async function describeProfileCredential(
  ctx: Context,
  profile: Pick<ResolvedProviderProfile, "id" | "apiKey" | "apiKeyEnv">,
  writable = true,
): Promise<ProfileCredentialStatus> {
  const service = credentialService(ctx);
  const ref = profile.apiKeyEnv;
  const inline = !!profile.apiKey?.trim();
  const validRef = ref && isCredentialRef(ref) ? ref : undefined;
  const info = await service
    ?.describe(validRef ?? defaultCredentialRef(profile.id))
    .catch(() => undefined);
  const env = !!(ref && process.env[ref]?.trim());
  return {
    available: !!info,
    writable: writable && info?.writable === true,
    removable:
      !inline && !!validRef && !!info?.configured && info.source !== "env" && info.writable,
    configured: inline || (validRef !== undefined && info?.configured === true) || env,
    source: inline
      ? "inline"
      : ((validRef ? info?.source : undefined) ?? (env ? "env" : undefined)),
    masked: !inline && validRef ? info?.masked : undefined,
    reference: validRef,
  };
}

/** Resolve credentials at request time so host key rotations apply without plugin reload. */
export function createDshCredentialFetch(
  ctx: Context,
  profile: ResolvedProviderProfile,
  authMode: JudgmentProtocol["authMode"],
  baseFetch: typeof fetch = fetch,
): typeof fetch {
  const readKey = async (): Promise<string | undefined> => {
    let key = profile.apiKey?.trim();
    const ref = profile.apiKeyEnv;
    if (!key && ref && isCredentialRef(ref)) {
      try {
        key = (await credentialService(ctx)?.resolve(ref))?.value.trim();
      } catch {
        throw new DecisionError(
          `dsh-decision: failed to read the configured credential for "${profile.id}".`,
        );
      }
    }
    if (!key && ref) key = process.env[ref]?.trim();
    if (!key) {
      if (authMode === "optional") return undefined;
      throw new DecisionError(`dsh-decision: provider "${profile.id}" has no API key configured.`);
    }
    if (!isApiKey(key)) {
      throw new DecisionError(
        `dsh-decision: provider "${profile.id}" credential contains invalid characters.`,
      );
    }
    return key;
  };

  return async (input, init) => {
    init?.signal?.throwIfAborted();
    const key = await readKey();
    init?.signal?.throwIfAborted();
    const headers = new Headers(init?.headers);
    if (key !== undefined) {
      const [name, value] = protocolApiKeyHeader(key, authMode);
      headers.set(name, value);
    }
    return baseFetch(input, { ...init, headers });
  };
}
