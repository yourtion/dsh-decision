/** Shared answer mapping for keyed noul/choice/score Decisions responses. */
import type { JudgmentAnswer, JudgmentQuestion, JudgmentRequest } from "../judgment.js";
import { ProviderValidationError } from "../types.js";

type JsonObject = Record<string, unknown>;

export function decisionObject(value: unknown, label: string): JsonObject {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ProviderValidationError(`${label}: expected an object in the decision response.`);
  }
  return value as JsonObject;
}

function fromWireAnswer(raw: unknown, question: JudgmentQuestion, label: string): JudgmentAnswer {
  const answer = decisionObject(raw, label);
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
      probabilities: decisionObject(answer.probabilities, label) as Record<string, number>,
      ...confidence,
    };
  }
  if (question.kind === "ordinal" && answer.type === "score") {
    if (answer.legend !== undefined) {
      const legend = decisionObject(answer.legend, label);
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
      probabilities: decisionObject(answer.probabilities, label) as Record<string, number>,
      ...confidence,
    };
  }
  throw new ProviderValidationError(`${label}: answer type does not match the question.`);
}

export function fromKeyedAnswers(
  wireAnswers: JsonObject,
  request: JudgmentRequest,
  label: string,
): Readonly<Record<string, JudgmentAnswer>> {
  for (const key of Object.keys(wireAnswers)) {
    if (!Object.hasOwn(request.questions, key)) {
      throw new ProviderValidationError(`${label}: response contains an undeclared answer.`);
    }
  }
  return Object.fromEntries(
    Object.entries(request.questions).map(([key, question]) => {
      if (!Object.hasOwn(wireAnswers, key)) {
        throw new ProviderValidationError(`${label}: response is missing a judgment answer.`);
      }
      return [key, fromWireAnswer(wireAnswers[key], question, label)];
    }),
  );
}
