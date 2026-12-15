/** OpenRouter Decisions wire protocol (`POST {baseUrl}/decisions`). */
import { validateJudgmentRequest, validateJudgmentResult } from "../judgment-validation.js";
import type {
  JudgmentCapabilities,
  JudgmentProvider,
  JudgmentQuestion,
  JudgmentRequest,
  JudgmentResult,
} from "../judgment.js";
import { ProviderValidationError } from "../types.js";
import { createTimeoutGate, postJsonProtocol, raceWithSignal } from "./http.js";
import { decisionObject, fromKeyedAnswers } from "./keyed-decisions.js";
import {
  normalizeBaseUrl,
  validateTimeoutMs,
  type JudgmentProtocol,
  type ProtocolConnection,
} from "./types.js";

type JsonObject = Record<string, unknown>;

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

function fromWireResponse(
  raw: unknown,
  request: JudgmentRequest,
  connection: ProtocolConnection,
): JudgmentResult {
  const label = connection.id;
  const payload = decisionObject(raw, label);
  const wireAnswers = decisionObject(payload.answers, label);
  if (typeof payload.model !== "string" || !payload.model.trim()) {
    throw new ProviderValidationError(`${label}: response has no model identity.`);
  }
  const answers = fromKeyedAnswers(wireAnswers, request, label);
  const usage = payload.usage === undefined ? undefined : decisionObject(payload.usage, label);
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
