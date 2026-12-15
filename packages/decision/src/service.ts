/**
 * Provider and protocol registry: manages built-in protocol instances and
 * externally contributed providers/protocols.
 * @module dsh-decision/service
 */

import type { ResolvedConfig } from "./config.js";
import type { JudgmentProvider, JudgmentRequest, JudgmentResult } from "./judgment.js";
import { validateJudgmentRequest, validateJudgmentResult } from "./judgment-validation.js";
import {
  createDefaultProtocolRegistry,
  type JudgmentProtocol,
  type ResolvedProviderProfile,
} from "./protocols/index.js";
import { ProviderValidationError } from "./types.js";

export interface ProviderSummary {
  readonly id: string;
  readonly model?: string;
  readonly source: "builtin" | "plugin";
  readonly protocol?: string;
  readonly preset?: string;
  readonly binary: boolean;
  readonly categorical: boolean;
  readonly ordinal: boolean;
}

export interface ProtocolSummary {
  readonly id: string;
  readonly label: string;
  readonly probabilitySource: "native" | "estimated";
  readonly authMode: JudgmentProtocol["authMode"];
  readonly defaultTimeoutMs: number;
}

interface ProviderEntry {
  readonly provider: JudgmentProvider;
  readonly source: "builtin" | "plugin";
  readonly profile?: ResolvedProviderProfile;
}

interface PendingProfile {
  readonly profile: ResolvedProviderProfile;
  readonly makeFetch: (protocol: JudgmentProtocol) => typeof fetch;
}

/**
 * Holds registered protocols and providers. `DecisionLayer` exposes its
 * registration methods through `ctx.decision`.
 */
export class DecisionRuntime {
  readonly #protocols = createDefaultProtocolRegistry();
  readonly #providers = new Map<string, ProviderEntry>();
  readonly #pendingProfiles = new Map<string, PendingProfile>();
  readonly #config: ResolvedConfig;

  constructor(config: ResolvedConfig) {
    this.#config = config;
  }

  registerProtocol(protocol: JudgmentProtocol): () => void {
    const unregister = this.#protocols.register(protocol);
    for (const [id, pending] of this.#pendingProfiles) {
      if (pending.profile.protocol !== protocol.id) continue;
      if (this.#providers.has(id)) continue;
      const provider = this.#protocols.createProvider(pending.profile, pending.makeFetch(protocol));
      this.#providers.set(id, { provider, source: "builtin", profile: pending.profile });
    }
    return () => {
      for (const [id, entry] of this.#providers) {
        if (entry.source === "builtin" && entry.profile?.protocol === protocol.id) {
          this.#providers.delete(id);
        }
      }
      unregister();
    };
  }

  availableProtocols(): readonly ProtocolSummary[] {
    return this.#protocols.list().map((protocol) => ({
      id: protocol.id,
      label: protocol.label,
      probabilitySource: protocol.probabilitySource,
      authMode: protocol.authMode,
      defaultTimeoutMs: protocol.defaultTimeoutMs,
    }));
  }

  registerProvider(provider: JudgmentProvider): () => void {
    if (this.#providers.has(provider.id)) {
      throw new Error(`dsh-decision: duplicate provider id "${provider.id}".`);
    }
    this.#providers.set(provider.id, { provider, source: "plugin" });
    return () => {
      if (this.#providers.get(provider.id)?.provider === provider) {
        this.#providers.delete(provider.id);
      }
    };
  }

  bindConfiguredProfile(
    profile: ResolvedProviderProfile,
    makeFetch: (protocol: JudgmentProtocol) => typeof fetch,
  ): () => void {
    if (this.#providers.has(profile.id) || this.#pendingProfiles.has(profile.id)) {
      throw new Error(`dsh-decision: duplicate provider id "${profile.id}".`);
    }
    const pending: PendingProfile = { profile, makeFetch };
    this.#pendingProfiles.set(profile.id, pending);
    const protocol = this.#protocols.get(profile.protocol);
    if (protocol) {
      const provider = this.#protocols.createProvider(profile, makeFetch(protocol));
      this.#providers.set(profile.id, { provider, source: "builtin", profile });
    }
    return () => {
      if (this.#pendingProfiles.get(profile.id) === pending) {
        this.#pendingProfiles.delete(profile.id);
      }
      const entry = this.#providers.get(profile.id);
      if (entry?.source === "builtin" && entry.profile === profile) {
        this.#providers.delete(profile.id);
      }
    };
  }

  /** Only public identities, never provider objects or credentials. */
  availableProviders(): ProviderSummary[] {
    return [...this.#providers.values()].map(({ provider, source, profile }) => {
      const capabilities = provider.capabilities();
      return {
        id: provider.id,
        model: provider.model,
        source,
        ...(profile ? { protocol: profile.protocol } : {}),
        ...(profile?.preset ? { preset: profile.preset } : {}),
        binary: capabilities.binary,
        categorical: capabilities.categorical,
        ordinal: capabilities.ordinal,
      };
    });
  }

  provider(): JudgmentProvider {
    const entry = this.#providers.get(this.#config.provider);
    if (!entry) {
      throw new Error(`dsh-decision: provider "${this.#config.provider}" is not registered.`);
    }
    return entry.provider;
  }

  async evaluate(request: JudgmentRequest, signal?: AbortSignal): Promise<JudgmentResult> {
    validateJudgmentRequest(request);
    const provider = this.provider();
    const capabilities = provider.capabilities();
    for (const question of Object.values(request.questions)) {
      if (!capabilities[question.kind]) {
        throw new ProviderValidationError(
          `Provider "${provider.id}" cannot answer ${question.kind} questions.`,
        );
      }
    }
    const timeout = AbortSignal.timeout(this.#config.timeoutMs);
    const gate = signal ? AbortSignal.any([signal, timeout]) : timeout;
    gate.throwIfAborted();
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(gate.reason ?? new Error("dsh-decision: evaluation aborted."));
      if (gate.aborted) onAbort();
      else gate.addEventListener("abort", onAbort, { once: true });
    });
    let result: JudgmentResult;
    try {
      result = await Promise.race([provider.evaluate(request, gate), aborted]);
    } finally {
      if (onAbort) gate.removeEventListener("abort", onAbort);
    }
    if (this.#config.permission === "auto" && this.provider() !== provider) {
      throw new ProviderValidationError("Auto provider changed during review.");
    }
    validateJudgmentResult(request, result);
    if (result.provider !== provider.id) {
      throw new ProviderValidationError(`Provider identity mismatch: expected "${provider.id}".`);
    }
    if (provider.model !== undefined && result.model !== provider.model) {
      throw new ProviderValidationError(`Provider model mismatch: expected "${provider.model}".`);
    }
    return result;
  }
}
