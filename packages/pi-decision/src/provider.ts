import {
  createDefaultProtocolRegistry,
  validateGuardrailProvider,
  type JudgmentProvider,
} from "@techs/dsh-decision/kernel";
import { resolvePiProviderProfile, resolvePiRisks } from "./spec.js";

export function createPiProvider(
  env: NodeJS.ProcessEnv,
  fetchImpl: typeof fetch = fetch,
): JudgmentProvider {
  const profile = resolvePiProviderProfile(env);
  validateGuardrailProvider(
    profile,
    resolvePiRisks(env).risks.map(({ key }) => key),
  );
  return createDefaultProtocolRegistry().createProvider(profile, fetchImpl);
}
