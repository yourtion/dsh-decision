/** OpenAI Decisions wire protocol (`POST {baseUrl}/decisions`). */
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

function probability(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new ProviderValidationError(
      `${label}: probabilities and confidence must be finite numbers in [0, 1].`,
    );
  }
  return value;
}

function toWireQuestion(name: string, question: JudgmentQuestion, label: string): JsonObject {
  switch (question.kind) {
    case "binary": {
      const instructions = [question.instructions];
      if (question.criteria?.true !== undefined)
        instructions.push(`True criteria: ${question.criteria.true}`);
      if (question.criteria?.false !== undefined)
        instructions.push(`False criteria: ${question.criteria.false}`);
      return { name, type: "predicate", instructions: instructions.join("\n\n") };
    }
    case "categorical": {
      const choices = Object.entries(question.options).map(([value, description]) => ({
        value,
        ...(description === null ? {} : { description }),
      }));
      if (choices.length === 0)
        throw new ProviderValidationError(`${label}: choice questions need options.`);
      return { name, type: "choice", instructions: question.instructions, choices };
    }
    case "ordinal":
      if (question.levels.length === 0)
        throw new ProviderValidationError(`${label}: score questions need levels.`);
      return {
        name,
        type: "score",
        instructions: question.instructions,
        levels: question.levels.map((text) => ({ label: text })),
      };
  }
}

function distribution(
  raw: unknown,
  question: JudgmentQuestion,
  label: string,
): Record<string, number> {
  if (!Array.isArray(raw))
    throw new ProviderValidationError(`${label}: probabilities must be an array.`);
  const allowed =
    question.kind === "categorical"
      ? Object.keys(question.options)
      : question.kind === "ordinal"
        ? question.levels.map((_, i) => String(i))
        : [];
  const entries = new Map<string, number>();
  for (const value of raw) {
    const item = object(value, label);
    let key: string;
    if (question.kind === "categorical") {
      if (typeof item.value !== "string")
        throw new ProviderValidationError(`${label}: choice values must be strings.`);
      key = item.value;
    } else {
      if (typeof item.value !== "number" || !Number.isSafeInteger(item.value)) {
        throw new ProviderValidationError(`${label}: score level values must be integer indices.`);
      }
      key = String(item.value);
      if (question.kind !== "ordinal" || item.label !== question.levels[item.value]) {
        throw new ProviderValidationError(`${label}: score level label does not match its rubric.`);
      }
    }
    if (!allowed.includes(key) || entries.has(key)) {
      throw new ProviderValidationError(`${label}: duplicate or undeclared probability option.`);
    }
    entries.set(key, probability(item.probability, label));
  }
  return Object.fromEntries(entries);
}

function fromWireAnswer(
  answer: JsonObject,
  question: JudgmentQuestion,
  label: string,
): JudgmentAnswer {
  if (answer.type === "refusal")
    throw new ProviderValidationError(`${label}: a judgment question was refused.`);
  if (question.kind === "binary" && answer.type === "predicate") {
    return { kind: "binary", probability: probability(answer.probability, label) };
  }
  if (question.kind === "categorical" && answer.type === "choice") {
    if (typeof answer.choice !== "string" || !Object.hasOwn(question.options, answer.choice)) {
      throw new ProviderValidationError(`${label}: answer chose an undeclared option.`);
    }
    return {
      kind: "categorical",
      choice: answer.choice,
      confidence: probability(answer.confidence, label),
      probabilities: distribution(answer.probabilities, question, label),
    };
  }
  if (question.kind === "ordinal" && answer.type === "score") {
    const probabilities = distribution(answer.probabilities, question, label);
    const score = answer.score;
    const max = question.levels.length - 1;
    if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > max) {
      throw new ProviderValidationError(`${label}: invalid expected score.`);
    }
    return {
      kind: "ordinal",
      score,
      confidence: probability(answer.confidence, label),
      probabilities,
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
  if (!Array.isArray(payload.answers))
    throw new ProviderValidationError(`${label}: response has no answers array.`);
  if (typeof payload.model !== "string" || !payload.model.trim()) {
    throw new ProviderValidationError(`${label}: response has no model identity.`);
  }
  const mapped = new Map<string, JudgmentAnswer>();
  for (const value of payload.answers) {
    const answer = object(value, label);
    const key = answer.name;
    if (typeof key !== "string" || !Object.hasOwn(request.questions, key) || mapped.has(key)) {
      throw new ProviderValidationError(`${label}: duplicate, unnamed or undeclared answer.`);
    }
    mapped.set(key, fromWireAnswer(answer, request.questions[key]!, label));
  }
  if (mapped.size !== Object.keys(request.questions).length) {
    throw new ProviderValidationError(`${label}: missing judgment answers.`);
  }
  const usage = payload.usage === undefined ? undefined : object(payload.usage, label);
  const result: JudgmentResult = {
    provider: connection.id,
    model: connection.model,
    requestedModel: connection.model,
    resolvedModel: payload.model,
    answers: Object.fromEntries(mapped),
    ...(usage === undefined
      ? {}
      : {
          usage: {
            inputTokens: usage.input_tokens as number,
            outputTokens: usage.output_tokens as number,
          },
        }),
  };
  validateJudgmentResult(request, result);
  return result;
}

export function createOpenAIDecisionsProvider(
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
      const questions = Object.entries(request.questions).map(([name, question]) =>
        toWireQuestion(name, question, providerId),
      );
      if (questions.length === 0) {
        return {
          provider: providerId,
          model: connection.model,
          requestedModel: connection.model,
          answers: {},
        };
      }
      const body = JSON.stringify({
        model: connection.model,
        input: typeof request.state === "string" ? request.state : JSON.stringify(request.state),
        questions,
      });
      const gate = createTimeoutGate(timeoutMs, signal);
      const payload = await raceWithSignal(gate, () =>
        postJsonProtocol(providerId, endpoint, connection, body, fetchImpl, gate),
      );
      return fromWireResponse(payload, request, connection);
    },
  };
}

export const openAIDecisionsProtocol: JudgmentProtocol = {
  id: "openai-decisions",
  label: "OpenAI Decisions API",
  probabilitySource: "native",
  authMode: "bearer",
  defaultTimeoutMs: 8_000,
  createProvider: createOpenAIDecisionsProvider,
};
