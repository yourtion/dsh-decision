# @techs/pi-decision

English | [简体中文](README.zh-CN.md)

A Pi `tool_call` guardrail extension built directly on `@techs/dsh-decision`'s built-in protocols and presets. Before each tool call, it assesses six risk dimensions (`destructive`, `secretExposure`, `privacyExposure`, `externalSideEffect`, `privilegeEscalation`, `scopeViolation`) with support for per-dimension overrides and custom risks. Pi's main model still generates responses, and Pi's own permission rules continue to apply.

## Quick start

```sh
export AI_GATEWAY_API_KEY=your_gateway_key
pi install npm:@techs/pi-decision
```

By default, it uses the `vercel-jev` preset in `shadow` mode (observes asynchronously without blocking tools). Configure credentials for Pi's main model separately. Judgments are written to `$XDG_STATE_HOME/dsh-decision/pi-audit.jsonl` (or `~/.local/state/dsh-decision/pi-audit.jsonl`).

To run from a source checkout:

```sh
pnpm install && pnpm run build
export PI_DECISION_PROVIDER=openai
export OPENAI_API_KEY=your_openai_key
pi -e ./packages/pi-decision
```

## Provider & Protocol Configuration

Use one unified set of environment variables to pick a preset, override fields, or point to a custom endpoint:

| `PI_DECISION_PROVIDER` | Protocol                       | Default Base URL                                   | Default Model               | Default Key Env               |
| ---------------------- | ------------------------------ | -------------------------------------------------- | --------------------------- | ----------------------------- |
| `vercel-jev` (default) | `systemone`                    | `https://ai-gateway.vercel.sh/typesafe`            | `typesafe-ai/jev`           | `AI_GATEWAY_API_KEY`          |
| `typesafe-jev`         | `systemone`                    | `https://api.typesafe.ai`                          | `jev-latest`                | `JEV_API_KEY`                 |
| `openai`               | `openai-decisions`             | `https://api.openai.com/v1`                        | `gpt-6-luna`                | `OPENAI_API_KEY`              |
| `openrouter`           | `openrouter-decisions`         | `https://openrouter.ai/api/alpha`                  | _(set `PI_DECISION_MODEL`)_ | `OPENROUTER_API_KEY`          |
| `gemini`               | `gemini-decisions`             | `https://generativelanguage.googleapis.com/v1beta` | `gemini-decision-1`         | `GEMINI_API_KEY`              |
| `custom`               | _(set `PI_DECISION_PROTOCOL`)_ | _(set `PI_DECISION_BASE_URL`)_                     | _(set `PI_DECISION_MODEL`)_ | _(set `PI_DECISION_API_KEY`)_ |

All environment variables:

| Environment variable      | Default         | Purpose                                                                        |
| ------------------------- | --------------- | ------------------------------------------------------------------------------ |
| `PI_DECISION_PROVIDER`    | `vercel-jev`    | Built-in preset id or `custom`                                                 |
| `PI_DECISION_PROTOCOL`    | From preset     | `systemone`, `openai-decisions`, `openrouter-decisions`, or `gemini-decisions` |
| `PI_DECISION_BASE_URL`    | From preset     | Override API base URL                                                          |
| `PI_DECISION_MODEL`       | From preset     | Override judgment model ID                                                     |
| `PI_DECISION_API_KEY`     | From preset env | Explicit API key (overrides preset env var)                                    |
| `PI_DECISION_TIMEOUT_MS`  | From preset     | Request and response-body timeout (positive integer ms)                        |
| `PI_DECISION_ENFORCEMENT` | `shadow`        | `shadow` observes; `enforce` applies judgments (experimental)                  |
| `PI_DECISION_TOOLS`       | All tools       | Comma-separated exact tool names, such as `bash,write`                         |
| `PI_DECISION_ON_FAILURE`  | `allow`         | Stance when a judgment request fails: `allow`, `ask`, or `deny`                |
| `PI_DECISION_OUTBOUND`    | `redact`        | Mask recognizable secret patterns; `raw` sends unchanged input                 |
| `PI_DECISION_RISKS`       | None            | JSON custom risk dimensions, like dsh `guardrail.customRisks`                  |
| `PI_DECISION_AUDIT`       | `on`            | Set to `off` to disable audit records                                          |
| `PI_DECISION_AUDIT_PATH`  | XDG state path  | Audit JSONL path                                                               |

- [Integration and verification](https://github.com/yourtion/dsh-decision/blob/main/docs/integration.md#pi-接入) (Chinese)
- [Threshold evaluation](https://github.com/yourtion/dsh-decision/blob/main/docs/eval.md) (Chinese)
- [Repository README](https://github.com/yourtion/dsh-decision#readme)
