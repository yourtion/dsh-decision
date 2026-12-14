/** Cordis plugin; provider and spec exports can also be used by other hosts. */
import type { Context } from "@deepseek-ai/cordis";
import { connectDshProvider, type default as DecisionLayer } from "@techs/dsh-decision";
import { Config } from "./config.js";
import { resolveOpenRouterConfig, type OpenRouterConfig } from "./spec.js";
import { OpenRouterAdapter, createOpenRouterProvider } from "./provider.js";

export const name = "decision-openrouter";
export const inject = ["decision"];
export { Config, OpenRouterAdapter, createOpenRouterProvider, resolveOpenRouterConfig };
export type { OpenRouterConfig, OpenRouterSpec } from "./spec.js";

export async function apply(ctx: Context, config: OpenRouterConfig): Promise<void> {
  const { apiKey, fetchWithCredential } = await connectDshProvider(
    ctx,
    config,
    "openrouter",
    "OPENROUTER_API_KEY",
  );
  const spec = resolveOpenRouterConfig({ ...config, apiKey });
  ctx.effect(() => {
    const decision: DecisionLayer = ctx.decision;
    return decision.registerProvider(createOpenRouterProvider(spec, fetchWithCredential));
  });
}
