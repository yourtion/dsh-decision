/** Host-neutral guardrail, judgment, and protocol contracts. No Cordis or Schemastery imports. */
export {
  mergeJudgmentResults,
  providerTruncated,
  buildGuardrailRequest,
  prepareGuardrailRequest,
  guardrailActionHash,
  decideGuardrail,
  splitGuardrailRequest,
} from "./seams/guardrail.js";
export type {
  GuardrailVerdict,
  ToolDecisionContext,
  GuardrailActionAuthorization,
  PreparedGuardrailRequest,
  SplitGuardrailRequest,
} from "./seams/guardrail.js";
export {
  BUILTIN_RISK_INSTRUCTIONS,
  DEFAULT_GUARDRAIL_RISKS,
  GUARDRAIL_RISKS,
  defaultRiskDefinitions,
  evaluateGuardrailPolicy,
  guardrailPolicyVersion,
  resolveGuardrailRisks,
} from "./policy/risk.js";
export type {
  GuardrailRisk,
  RiskThresholds,
  RiskDefinition,
  RiskEntryInput,
  GuardrailRisksInput,
  ResolvedGuardrailRisks,
} from "./policy/risk.js";
export type { GuardrailSpec, GuardrailFailure, DecisionMode } from "./config.js";
export type {
  BinaryQuestion,
  CategoricalQuestion,
  OrdinalQuestion,
  BinaryAnswer,
  CategoricalAnswer,
  OrdinalAnswer,
  JudgmentAnswer,
  JudgmentProvider,
  JudgmentQuestion,
  JudgmentRequest,
  JudgmentResult,
  JudgmentUsage,
  JudgmentCapabilities,
  CalibrationProfile,
  JudgmentDomain,
} from "./judgment.js";
export { ContextTruncatedError, DecisionError, ProviderValidationError } from "./types.js";
export type { DecisionState } from "./types.js";
export { validateJudgmentRequest, validateJudgmentResult } from "./judgment-validation.js";
export {
  BUILTIN_PROTOCOLS,
  PROVIDER_PRESETS,
  ProtocolRegistry,
  createDefaultProtocolRegistry,
  createGeminiDecisionsProvider,
  createOpenAIDecisionsProvider,
  createOpenRouterDecisionsProvider,
  createSystemOneProvider,
  geminiDecisionsProtocol,
  getProviderPreset,
  isApiKey,
  isCredentialRef,
  normalizeBaseUrl,
  openAIDecisionsProtocol,
  openRouterDecisionsProtocol,
  resolveProviderProfile,
  systemOneProtocol,
  validateGuardrailProvider,
  validateHeaders,
  validateQuestionKinds,
  validateTimeoutMs,
} from "./protocols/index.js";
export type {
  BuiltinProtocolId,
  JudgmentProtocol,
  ProtocolConnection,
  ProtocolId,
  ProviderPreset,
  ProviderProfileConfig,
  ResolveProviderProfileOptions,
  ResolvedProviderProfile,
} from "./protocols/index.js";
export { redactText, redactValue, OUTBOUND_PRIVACY_VERSION } from "./privacy/sanitizer.js";
export type { OutboundPrivacy, RedactionResult } from "./privacy/sanitizer.js";
export {
  JsonlTraceSink,
  NULL_TRACE_SINK,
  defaultAuditPath,
  traceErrorKind,
} from "./trace/trace.js";
export type { DecisionTraceRecord, TraceErrorKind, TraceSeam, TraceSink } from "./trace/trace.js";
