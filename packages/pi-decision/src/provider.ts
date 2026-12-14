import { createDefaultProtocolRegistry, type JudgmentProvider } from "@techs/dsh-decision/kernel";
import { resolvePiProviderProfile } from "./spec.js";

export function createPiProvider(
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch = fetch,
): JudgmentProvider {
  return createDefaultProtocolRegistry().createProvider(resolvePiProviderProfile(env), fetchImpl);
}
