import type { Context } from "@deepseek-ai/cordis";
import type { DecisionConnectionConfig } from "./judgment.js";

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

export const isCredentialRef = (ref: string): boolean => /^[A-Za-z_][A-Za-z0-9_]*$/.test(ref);
export const isApiKey = (value: string): boolean => /^[\x21-\x7e]+$/.test(value);

export function credentialService(ctx: Context): CredentialService | undefined {
  return ctx.get("credentials");
}

/** Validate at startup and resolve again at the transport boundary for key rotation. */
export async function connectDshProvider(
  ctx: Context,
  config: DecisionConnectionConfig,
  id: string,
  defaultRef?: string,
): Promise<{ apiKey: string; fetchWithCredential: typeof fetch }> {
  const ref = config.apiKeyEnv ?? defaultRef;
  const readKey = async (): Promise<string> => {
    let key = config.apiKey?.trim();
    if (!key && ref && isCredentialRef(ref)) {
      try {
        key = (await credentialService(ctx)?.resolve(ref))?.value.trim();
      } catch {
        throw new Error(`dsh-decision-${id}: failed to read the configured credential.`);
      }
    }
    if (!key && ref) key = process.env[ref]?.trim();
    if (!key)
      throw new Error(`dsh-decision-${id}: configure a credential using apiKeyEnv or set apiKey.`);
    if (!isApiKey(key))
      throw new Error(`dsh-decision-${id}: the configured credential contains invalid characters.`);
    return key;
  };
  return {
    apiKey: await readKey(),
    async fetchWithCredential(input, init) {
      const key = await readKey();
      init?.signal?.throwIfAborted();
      const headers = new Headers(init?.headers);
      headers.set("authorization", `Bearer ${key}`);
      return fetch(input, { ...init, headers });
    },
  };
}
