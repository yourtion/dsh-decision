/** OpenRouter Decisions wire protocol (`POST {baseUrl}/decisions`). */
import { validateJudgmentRequest, validateJudgmentResult } from "../judgment-validation.js";
import type {
  JudgmentAnswer,
  JudgmentCapabilities,
  JudgmentProvider,
  JudgmentQuestion,
  JudgmentRequest,
  JudgmentResult,
} from "../judgment.js";
import { ProviderValidationError } from "../types.js";
import { createTimeoutGate, postJsonProtocol, raceWithSignal } from "./http.js";
import {
  normalizeBaseUrl,
  validateTimeoutMs,
  type JudgmentProtocol,
  type ProtocolConnection,
} from "./types.js";

type JsonObject = Record<string, unknown>;

function object(value: unknown, label: string): JsonObject {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ProviderValidationError(`${label}: expected an object in the decision response.`);
  }
  return value as JsonObject;
}

function toWireQuestion(question: JudgmentQuestion): JsonObject {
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

function fromWireAnswer(raw: unknown, question: JudgmentQuestion, label: string): JudgmentAnswer {
  const answer = object(raw, label);
  if (answer.type === "refusal") {
    throw new ProviderValidationError(`${label}: a judgment question was refused.`);
  }
  if (question.kind === "binary" && answer.type === "noul") {
    return { kind: "binary", probability: answer.noul as number };
  }
  const confidence =
    answer.confidence === undefined ? {} : { confidence: answer.confidence as number };
  if (question.kind === "categorical" && answer.type === "choice") {
    if (typeof answer.choice !== "string") {
      throw new ProviderValidationError(`${label}: choice must be a string.`);
    }
    return {
      kind: "categorical",
      choice: answer.choice,
      probabilities: object(answer.probabilities, label) as Record<string, number>,
      ...confidence,
    };
  }
  if (question.kind === "ordinal" && answer.type === "score") {
    if (answer.legend !== undefined) {
      const legend = object(answer.legend, label);
      if (
        Object.keys(legend).length !== question.levels.length ||
        question.levels.some(
          (text, index) => !Object.hasOwn(legend, String(index)) || legend[index] !== text,
        )
      ) {
        throw new ProviderValidationError(`${label}: score legend does not match its rubric.`);
      }
    }
    return {
      kind: "ordinal",
      score: answer.score as number,
      probabilities: object(answer.probabilities, label) as Record<string, number>,
      ...confidence,
    };
  }
  throw new ProviderValidationError(`${label}: answer type does not match the question.`);
}

function fromWireResponse(
  raw: unknown,
  request: JudgmentRequest,
  connection: ProtocolConnection,
): JudgmentResult {
  const label = connection.id;
  const payload = object(raw, label);
  const wireAnswers = object(payload.answers, label);
  if (typeof payload.model !== "string" || !payload.model.trim()) {
    throw new ProviderValidationError(`${label}: response has no model identity.`);
  }
  for (const key of Object.keys(wireAnswers)) {
    if (!Object.hasOwn(request.questions, key)) {
      throw new ProviderValidationError(`${label}: response contains an undeclared answer.`);
    }
  }
  const answers = Object.fromEntries(
    Object.entries(request.questions).map(([key, question]) => {
      if (!Object.hasOwn(wireAnswers, key)) {
        throw new ProviderValidationError(`${label}: response is missing a judgment answer.`);
      }
      return [key, fromWireAnswer(wireAnswers[key], question, label)];
    }),
  );
  const usage = payload.usage === undefined ? undefined : object(payload.usage, label);
  const result: JudgmentResult = {
    provider: connection.id,
    model: connection.model,
    requestedModel: connection.model,
    resolvedModel: payload.model,
    answers,
    ...(usage === undefined
      ? {}
      : {
          usage: {
            inputTokens: usage.input_tokens as number,
            outputTokens: usage.output_tokens as number,
            ...(usage.cost === undefined ? {} : { costUsd: usage.cost as number }),
          },
        }),
  };
  validateJudgmentResult(request, result);
  return result;
}

export function createOpenRouterDecisionsProvider(
  connection: ProtocolConnection,
  fetchImpl: typeof fetch = fetch,
): JudgmentProvider {
  const providerId = connection.id;
  const baseUrl = normalizeBaseUrl(connection.baseUrl, providerId);
  const timeoutMs = validateTimeoutMs(connection.timeoutMs, providerId);
  const endpoint = `${baseUrl}/decisions`;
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
        model: connection.model,
        state: request.state,
        questions: Object.fromEntries(
          Object.entries(request.questions).map(([key, question]) => [
            key,
            toWireQuestion(question),
          ]),
        ),
      });
      const gate = createTimeoutGate(timeoutMs, signal);
      const payload = await raceWithSignal(gate, () =>
        postJsonProtocol(providerId, endpoint, connection, body, fetchImpl, gate),
      );
      return fromWireResponse(payload, request, connection);
    },
  };
}

export const openRouterDecisionsProtocol: JudgmentProtocol = {
  id: "openrouter-decisions",
  label: "OpenRouter Decisions API",
  probabilitySource: "native",
  authMode: "bearer",
  defaultTimeoutMs: 8_000,
  createProvider: createOpenRouterDecisionsProvider,
};
