/** Google Gemini Decisions wire protocol (`POST {baseUrl}/decisions`). */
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
  validateHeaders,
  validateTimeoutMs,
  type JudgmentProtocol,
  type ProtocolConnection,
} from "./types.js";

const AUTH_MODE = "google-api-key";

export function validateGeminiQuestionIds(ids: readonly string[], label: string): void {
  if (ids.length > 1_000) {
    throw new ProviderValidationError(`${label}: at most 1,000 questions are supported.`);
  }
  for (const id of ids) {
    if (id.length === 0 || id.length > 64 || /[^A-Za-z0-9_-]/.test(id)) {
      throw new ProviderValidationError(
        `${label}: invalid Gemini question ID ${JSON.stringify(id)} (use 1 to 64 ASCII letters, digits, underscores, or hyphens).`,
      );
    }
  }
}

function toWireQuestion(question: JudgmentQuestion, id: string, label: string): object {
  const { instructions } = question;
  if (question.kind === "binary") {
    const criteria = {
      true_description: question.criteria?.true,
      false_description: question.criteria?.false,
    };
    return {
      type: "noul",
      instructions,
      ...(criteria.true_description === undefined && criteria.false_description === undefined
        ? {}
        : { criteria }),
    };
  }

  const criteria =
    question.kind === "categorical"
      ? Object.fromEntries(
          Object.entries(question.options).map(([key, description]) => [key, description ?? ""]),
        )
      : question.levels;
  const count =
    question.kind === "categorical" ? Object.keys(question.options).length : question.levels.length;
  if (count < 2 || count > 255) {
    throw new ProviderValidationError(
      `${label}: question ${JSON.stringify(id)} must have 2 to 255 choices or rubric levels.`,
    );
  }
  return { type: question.kind === "categorical" ? "choice" : "score", instructions, criteria };
}

function fromWireResponse(
  raw: unknown,
  request: JudgmentRequest,
  connection: ProtocolConnection,
): JudgmentResult {
  const label = connection.id;
  const payload = decisionObject(raw, label);
  const answers = fromKeyedAnswers(decisionObject(payload.answers, label), request, label);
  const usage = payload.usage === undefined ? undefined : decisionObject(payload.usage, label);
  const result: JudgmentResult = {
    provider: label,
    model: connection.model,
    requestedModel: connection.model,
    answers,
    ...(usage === undefined
      ? {}
      : {
          usage: {
            inputTokens: usage.total_input_tokens as number,
            outputTokens: usage.total_output_tokens as number,
          },
        }),
  };
  validateJudgmentResult(request, result);
  return result;
}

export function createGeminiDecisionsProvider(
  connection: ProtocolConnection,
  fetchImpl: typeof fetch = fetch,
): JudgmentProvider {
  const providerId = connection.id;
  const baseUrl = normalizeBaseUrl(connection.baseUrl, providerId);
  const timeoutMs = validateTimeoutMs(connection.timeoutMs, providerId);
  const headers = validateHeaders(connection.headers, providerId, AUTH_MODE);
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
      const questions = Object.entries(request.questions);
      if (questions.length === 0) {
        return {
          provider: providerId,
          model: connection.model,
          requestedModel: connection.model,
          answers: {},
        };
      }
      validateGeminiQuestionIds(Object.keys(request.questions), providerId);
      const wireQuestions = questions.map(([id, question]) => {
        if (!capabilities[question.kind]) {
          throw new ProviderValidationError(
            `${providerId}: model is not configured for ${question.kind} questions.`,
          );
        }
        return [id, toWireQuestion(question, id, providerId)] as const;
      });
      const body = JSON.stringify({
        model: connection.model,
        input: typeof request.state === "string" ? request.state : JSON.stringify(request.state),
        questions: Object.fromEntries(wireQuestions),
      });
      const gate = createTimeoutGate(timeoutMs, signal);
      const payload = await raceWithSignal(gate, () =>
        postJsonProtocol(providerId, endpoint, { ...connection, headers }, body, fetchImpl, gate, {
          authMode: AUTH_MODE,
        }),
      );
      return fromWireResponse(payload, request, connection);
    },
  };
}

export const geminiDecisionsProtocol: JudgmentProtocol = {
  id: "gemini-decisions",
  label: "Google Gemini Decisions API",
  probabilitySource: "native",
  authMode: AUTH_MODE,
  defaultTimeoutMs: 8_000,
  createProvider: createGeminiDecisionsProvider,
};
