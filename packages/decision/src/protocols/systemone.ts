/** TypeSafe System One wire protocol (`POST {baseUrl}/v1/systemone`). */
import { validateJudgmentRequest, validateJudgmentResult } from "../judgment-validation.js";
import type {
  JudgmentAnswer,
  JudgmentCapabilities,
  JudgmentProvider,
  JudgmentQuestion,
  JudgmentResult,
  JudgmentUsage,
} from "../judgment.js";
import { ProviderValidationError } from "../types.js";
import { createTimeoutGate, postJsonProtocol, raceWithSignal } from "./http.js";
import {
  normalizeBaseUrl,
  validateTimeoutMs,
  type JudgmentProtocol,
  type ProtocolConnection,
} from "./types.js";

const RETRYABLE_STATUS = new Set([429, 502, 503, 529]);
const RETRY_DELAY_MS = 500;

type WireQuestion = { type: string; instructions: string; criteria?: unknown };

interface WireAnswer {
  type: string;
  noul?: number;
  choice?: string;
  score?: number;
  probabilities?: Record<string, number>;
  confidence?: number;
}

function toWireQuestion(question: JudgmentQuestion): WireQuestion {
  switch (question.kind) {
    case "binary":
      return {
        type: "noul",
        instructions: question.instructions,
        ...(question.criteria === undefined ? {} : { criteria: question.criteria }),
      };
    case "categorical":
      return { type: "choice", instructions: question.instructions, criteria: question.options };
    case "ordinal":
      return { type: "score", instructions: question.instructions, criteria: question.levels };
  }
}

function fromWireAnswer(key: string, value: unknown, label: string): JudgmentAnswer {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ProviderValidationError(`${label}: malformed answer for question "${key}".`);
  }
  const answer = value as WireAnswer;
  switch (answer.type) {
    case "noul": {
      if (typeof answer.noul !== "number") break;
      return { kind: "binary", probability: answer.noul };
    }
    case "choice": {
      if (
        typeof answer.choice !== "string" ||
        answer.probabilities === undefined ||
        answer.probabilities === null ||
        typeof answer.probabilities !== "object" ||
        Array.isArray(answer.probabilities) ||
        typeof answer.confidence !== "number"
      ) {
        break;
      }
      return {
        kind: "categorical",
        choice: answer.choice,
        probabilities: answer.probabilities,
        confidence: answer.confidence,
      };
    }
    case "score": {
      if (
        typeof answer.score !== "number" ||
        answer.probabilities === undefined ||
        answer.probabilities === null ||
        typeof answer.probabilities !== "object" ||
        Array.isArray(answer.probabilities) ||
        typeof answer.confidence !== "number"
      ) {
        break;
      }
      return {
        kind: "ordinal",
        score: answer.score,
        probabilities: answer.probabilities,
        confidence: answer.confidence,
      };
    }
  }
  throw new ProviderValidationError(
    `${label}: malformed answer for question "${key}" (type=${JSON.stringify(answer.type)}).`,
  );
}

function parseUsage(rawUsage: unknown, label: string): JudgmentUsage | undefined {
  if (rawUsage === undefined) return undefined;
  if (rawUsage === null || typeof rawUsage !== "object" || Array.isArray(rawUsage)) {
    throw new ProviderValidationError(`${label}: malformed usage.`);
  }
  const value = rawUsage as Record<string, unknown>;
  if (
    !Number.isSafeInteger(value.input_tokens) ||
    (value.input_tokens as number) < 0 ||
    !Number.isSafeInteger(value.output_tokens) ||
    (value.output_tokens as number) < 0 ||
    (value.cost !== undefined &&
      (typeof value.cost !== "number" || !Number.isFinite(value.cost) || value.cost < 0))
  ) {
    throw new ProviderValidationError(`${label}: malformed usage.`);
  }
  return {
    inputTokens: value.input_tokens as number,
    outputTokens: value.output_tokens as number,
    ...(value.cost === undefined ? {} : { costUsd: value.cost as number }),
  };
}

export function createSystemOneProvider(
  connection: ProtocolConnection,
  fetchImpl: typeof fetch = fetch,
): JudgmentProvider {
  const providerId = connection.id;
  const baseUrl = normalizeBaseUrl(connection.baseUrl, providerId);
  const timeoutMs = validateTimeoutMs(connection.timeoutMs, providerId);
  const endpoint = `${baseUrl}/v1/systemone`;
  const kinds = connection.questionKinds ?? ["binary", "categorical", "ordinal"];
  const capabilities: JudgmentCapabilities = {
    binary: kinds.includes("binary"),
    categorical: kinds.includes("categorical"),
    ordinal: kinds.includes("ordinal"),
    calibration: [],
  };

  return {
    id: providerId,
    model: connection.model,
    capabilities: () => capabilities,
    async evaluate(request, signal) {
      signal?.throwIfAborted();
      validateJudgmentRequest(request);
      for (const question of Object.values(request.questions)) {
        if (!capabilities[question.kind]) {
          throw new ProviderValidationError(
            `${providerId}: model is not configured for ${question.kind} questions.`,
          );
        }
      }
      if (Object.keys(request.questions).length === 0) {
        return {
          provider: providerId,
          model: connection.model,
          requestedModel: connection.model,
          answers: {},
        };
      }
      const body = JSON.stringify({
        state: request.state,
        model: connection.model,
        questions: Object.fromEntries(
          Object.entries(request.questions).map(([key, question]) => [
            key,
            toWireQuestion(question),
          ]),
        ),
      });
      const gate = createTimeoutGate(timeoutMs, signal);
      const payload = await raceWithSignal(gate, () =>
        postJsonProtocol(providerId, endpoint, connection, body, fetchImpl, gate, {
          retryableStatuses: RETRYABLE_STATUS,
          retryDelayMs: RETRY_DELAY_MS,
        }),
      );
      if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
        throw new ProviderValidationError(`${providerId}: response must be an object.`);
      }
      const rawAnswers = (payload as { answers?: unknown }).answers;
      if (rawAnswers === null || typeof rawAnswers !== "object" || Array.isArray(rawAnswers)) {
        throw new ProviderValidationError(`${providerId}: response has no answers object.`);
      }
      const answerMap = rawAnswers as Record<string, unknown>;
      const answers: Record<string, JudgmentAnswer> = {};
      for (const key of Object.keys(request.questions)) {
        if (!Object.hasOwn(answerMap, key)) {
          throw new ProviderValidationError(`${providerId}: answer missing for question "${key}".`);
        }
        answers[key] = fromWireAnswer(key, answerMap[key], providerId);
      }
      const resolvedModel = (payload as { model?: unknown }).model;
      if (
        resolvedModel !== undefined &&
        (typeof resolvedModel !== "string" || resolvedModel.trim() === "")
      ) {
        throw new ProviderValidationError(
          `${providerId}: response model must be a non-empty string.`,
        );
      }
      const usage = parseUsage((payload as { usage?: unknown }).usage, providerId);
      const result: JudgmentResult = {
        provider: providerId,
        model: connection.model,
        requestedModel: connection.model,
        ...(typeof resolvedModel === "string" ? { resolvedModel } : {}),
        answers,
        ...(usage === undefined ? {} : { usage }),
      };
      validateJudgmentResult(request, result);
      return result;
    },
  };
}

export const systemOneProtocol: JudgmentProtocol = {
  id: "systemone",
  label: "TypeSafe System One",
  probabilitySource: "native",
  authMode: "bearer",
  defaultTimeoutMs: 30_000,
  createProvider: createSystemOneProvider,
};
