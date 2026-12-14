/** Cordis plugin; provider and spec exports can also be used by other hosts. */
import type { Context } from "@deepseek-ai/cordis";
import { connectDshProvider, type default as DecisionLayer } from "@techs/dsh-decision";
import { Config } from "./config.js";
import { resolveOpenAIConfig, type OpenAIConfig } from "./spec.js";
import { createOpenAIProvider } from "./provider.js";

export const name = "decision-openai";
export const inject = ["decision"];
export { Config, createOpenAIProvider, resolveOpenAIConfig };
export type { OpenAIConfig, OpenAISpec } from "./spec.js";

export async function apply(ctx: Context, config: OpenAIConfig): Promise<void> {
  const { apiKey, fetchWithCredential } = await connectDshProvider(
    ctx,
    config,
    "openai",
    "OPENAI_API_KEY",
  );
  const spec = resolveOpenAIConfig({ ...config, apiKey });
  ctx.effect(() => {
    const decision: DecisionLayer = ctx.decision;
    return decision.registerProvider(createOpenAIProvider(spec, fetchWithCredential));
  });
}
