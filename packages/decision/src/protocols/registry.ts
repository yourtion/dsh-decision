/** Registry of built-in and externally contributed JudgmentProtocol implementations. */
import type { JudgmentProvider } from "../judgment.js";
import { geminiDecisionsProtocol, validateGeminiQuestionIds } from "./gemini-decisions.js";
import { ProviderValidationError } from "../types.js";
import { openAIDecisionsProtocol } from "./openai-decisions.js";
import { openRouterDecisionsProtocol } from "./openrouter-decisions.js";
import { systemOneProtocol } from "./systemone.js";
import type { JudgmentProtocol, ResolvedProviderProfile } from "./types.js";

export const BUILTIN_PROTOCOLS: readonly JudgmentProtocol[] = [
  systemOneProtocol,
  openAIDecisionsProtocol,
  openRouterDecisionsProtocol,
  geminiDecisionsProtocol,
];

export class ProtocolRegistry {
  readonly #protocols = new Map<string, JudgmentProtocol>();

  constructor(initial: readonly JudgmentProtocol[] = BUILTIN_PROTOCOLS) {
    for (const protocol of initial) {
      this.register(protocol);
    }
  }

  register(protocol: JudgmentProtocol): () => void {
    if (this.#protocols.has(protocol.id)) {
      throw new Error(`dsh-decision: duplicate protocol id "${protocol.id}".`);
    }
    this.#protocols.set(protocol.id, protocol);
    return () => {
      if (this.#protocols.get(protocol.id) === protocol) {
        this.#protocols.delete(protocol.id);
      }
    };
  }

  get(id: string): JudgmentProtocol | undefined {
    return this.#protocols.get(id);
  }

  list(): readonly JudgmentProtocol[] {
    return [...this.#protocols.values()];
  }

  createProvider(
    profile: ResolvedProviderProfile,
    fetchImpl: typeof fetch = fetch,
  ): JudgmentProvider {
    const protocol = this.#protocols.get(profile.protocol);
    if (!protocol) {
      throw new Error(
        `dsh-decision: protocol "${profile.protocol}" for provider "${profile.id}" is not registered.`,
      );
    }
    if (!profile.model.trim()) {
      throw new Error(`dsh-decision: provider "${profile.id}" requires a non-empty model.`);
    }
    return protocol.createProvider(
      {
        id: profile.id,
        baseUrl: profile.baseUrl,
        model: profile.model,
        ...(profile.apiKey === undefined ? {} : { apiKey: profile.apiKey }),
        timeoutMs: profile.timeoutMs,
        ...(profile.headers === undefined ? {} : { headers: profile.headers }),
        ...(profile.questionKinds === undefined ? {} : { questionKinds: profile.questionKinds }),
      },
      fetchImpl,
    );
  }
}

export function createDefaultProtocolRegistry(): ProtocolRegistry {
  return new ProtocolRegistry(BUILTIN_PROTOCOLS);
}

/** Validate the binary questions from a guardrail configuration without contacting the provider. */
export function validateGuardrailProvider(
  profile: ResolvedProviderProfile,
  questionIds: readonly string[],
): void {
  if (questionIds.length === 0) return;
  const label = `dsh-decision provider "${profile.id}" guardrail`;
  if (profile.questionKinds && !profile.questionKinds.includes("binary")) {
    throw new ProviderValidationError(`${label}: questionKinds must include binary.`);
  }
  if (profile.protocol === geminiDecisionsProtocol.id) {
    validateGeminiQuestionIds(questionIds, label);
  }
}
