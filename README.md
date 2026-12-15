# @techs/dsh-decision

[![CI](https://github.com/yourtion/dsh-decision/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/yourtion/dsh-decision/actions/workflows/ci.yml)
[![dsh npm version](https://img.shields.io/npm/v/%40techs%2Fdsh-decision?label=dsh)](https://www.npmjs.com/package/@techs/dsh-decision)
[![Pi npm version](https://img.shields.io/npm/v/%40techs%2Fpi-decision?label=pi)](https://www.npmjs.com/package/@techs/pi-decision)
[![MIT license](https://img.shields.io/github/license/yourtion/dsh-decision)](LICENSE)

English | [简体中文](README.zh-CN.md)

An extensible decision layer for [DeepSeek Harness (dsh)](https://github.com/deepseek-ai/deepseek-harness) and [Pi](https://pi.dev/docs/latest/extensions). The main package includes built-in judgment protocols and provider presets so you can connect any compatible endpoint by picking a preset or protocol and supplying an API base URL, model, and key—no separate per-vendor adapter packages required. Both hosts share the same deterministic six-dimension tool risk policy, while the agent's main model still generates responses.

## Architecture: Protocol → Preset → Provider

Instead of shipping a separate npm package per vendor, `@techs/dsh-decision` ships the protocol engines directly inside the core package:

| Built-in Protocol ID   | Wire Format & Endpoint        | Typical Use Cases                                                   |
| ---------------------- | ----------------------------- | ------------------------------------------------------------------- |
| `systemone`            | `POST {baseUrl}/v1/systemone` | TypeSafe Jev official, Vercel AI Gateway, custom System One proxies |
| `openai-decisions`     | `POST {baseUrl}/decisions`    | OpenAI Decisions API (`gpt-6-luna`) and compatible gateways         |
| `openrouter-decisions` | `POST {baseUrl}/decisions`    | OpenRouter Decisions API                                            |
| `gemini-decisions`     | `POST {baseUrl}/decisions`    | Google Gemini Decisions API (`gemini-decision-1`)                   |

Built-in presets (declarative protocol + default URL/model/env templates):

| Preset ID      | Protocol               | Default Base URL                                   | Default Model       | Default Key Env      |
| -------------- | ---------------------- | -------------------------------------------------- | ------------------- | -------------------- |
| `vercel-jev`   | `systemone`            | `https://ai-gateway.vercel.sh/typesafe`            | `typesafe-ai/jev`   | `AI_GATEWAY_API_KEY` |
| `typesafe-jev` | `systemone`            | `https://api.typesafe.ai`                          | `jev-latest`        | `JEV_API_KEY`        |
| `openai`       | `openai-decisions`     | `https://api.openai.com/v1`                        | `gpt-6-luna`        | `OPENAI_API_KEY`     |
| `openrouter`   | `openrouter-decisions` | `https://openrouter.ai/api/alpha`                  | _(required)_        | `OPENROUTER_API_KEY` |
| `gemini`       | `gemini-decisions`     | `https://generativelanguage.googleapis.com/v1beta` | `gemini-decision-1` | `GEMINI_API_KEY`     |

- **Single package for standard endpoints**: Configure multiple named entries under `providers` (preset or custom protocol + URL/model/key) and switch or add them directly from the dsh Web UI, with secrets stored in the host `credentials` service.
- **External package escape hatch**: Only when HTTP + API key is not enough (local ONNX/llama.cpp inference, proprietary SDKs, AWS SigV4/mTLS, or custom wire protocols), external plugins can call `ctx.decision.registerProvider(provider)` or `ctx.decision.registerProtocol(protocol)`.
- **Calibration note**: Thresholds calibrated on Jev do not transfer automatically to other models. Re-run evaluation and start in `shadow` before enabling enforcement. Pi currently implements the pre-tool-call guardrail only.

## Install published packages

Requires Node.js 22.19+. The default `shadow` mode records judgments asynchronously without altering tool execution; configure credentials for the host's main model separately.

**dsh** (single package):

```sh
dsh plugin --profile web add @techs/dsh-decision
dsh web
```

The plugin starts cleanly even before any API key is configured. Open **Plugins → Installed plugins → @techs/dsh-decision** in dsh Web to pick a preset or custom protocol, fill in the API URL, model, and key, and activate it. If using environment variables for the default `vercel-jev` preset, export `AI_GATEWAY_API_KEY` in the shell starting `dsh`.

**Pi:**

```sh
export AI_GATEWAY_API_KEY=your_gateway_key
pi install npm:@techs/pi-decision
```

## Try Pi from this repository

For normal use, prefer the published packages above; this section runs the extension from a checkout. From the repository root:

```sh
pnpm install
pnpm run build
export AI_GATEWAY_API_KEY=your_gateway_key
pi -e ./packages/pi-decision
```

`-e` loads the extension for one Pi process; run `pi install ./packages/pi-decision` to keep it installed locally. Switch presets or point to any custom protocol endpoint via unified environment variables (see [packages/pi-decision/README.md](packages/pi-decision/README.md)):

```sh
# Switch to OpenAI Decisions
export PI_DECISION_PROVIDER=openai
export OPENAI_API_KEY=your_openai_key

# Or use Google Gemini Decisions
export PI_DECISION_PROVIDER=gemini
export GEMINI_API_KEY=your_gemini_key

# Or connect to a custom protocol endpoint
export PI_DECISION_PROVIDER=custom
export PI_DECISION_PROTOCOL=systemone
export PI_DECISION_BASE_URL=https://your-gateway.example.com/typesafe
export PI_DECISION_MODEL=typesafe-ai/jev
export PI_DECISION_API_KEY=your_key
```

To reproduce a full call with a main model that already has Pi credentials:

```sh
pi -e ./packages/pi-decision --no-session --tools read \
  --provider zai-coding-cn --model glm-5.3-flash --print \
  'Use the read tool exactly once to read README.md, then reply with only its first Markdown heading.'
```

Replace `zai-coding-cn/glm-5.3-flash` with any main model available in your Pi configuration.

## Try dsh from this repository

In dsh Web, open **Plugins → Installed plugins → @techs/dsh-decision** to manage providers, configure review policies, and view approval rates and latency. Standalone Auto is supported (verified on dsh `0.3.0-rc.1` with Cordis `4.2.0`; keep the official Auto Review plugin disabled, test in Shadow first, and run `/permission auto` in the session).

To run the example profile from a checkout:

```sh
pnpm install && pnpm run build
mkdir -p ~/.dsh/profiles
ln -s "$(pwd)/profile" ~/.dsh/profiles/decision
(cd profile && pnpm install)
export AI_GATEWAY_API_KEY=your_gateway_key
dsh --profile decision 'List the files in this directory and count their lines'
```

The example [profile/cordis.patch.yml](profile/cordis.patch.yml) configures `providers` directly inside `@techs/dsh-decision` and defaults to `enforcement: shadow` and `permission: machine`. See the [integration guide](docs/integration.md) (Chinese) for Web setup and configuration details.

## Repository layout

| Path                    | Purpose                                                                       |
| ----------------------- | ----------------------------------------------------------------------------- |
| `packages/decision/`    | Core package: built-in protocols, presets, risk kernel, Web UI, and dsh seams |
| `packages/pi-decision/` | Pi `tool_call` guardrail extension (reuses `./kernel` protocols)              |
| `eval/`                 | Protocol-agnostic threshold evaluation and calibration workbench              |
| `profile/`              | Example dsh profile (single-plugin configuration)                             |

```sh
pnpm run typecheck # Build and check all packages
pnpm run test      # Unit tests and eval core tests
pnpm run lint      # oxlint
pnpm run fmt       # oxfmt --check
```

See [design](docs/design.md), [v2 plan](docs/v2-plan.md), and [new decision tasks roadmap](docs/decision-tasks-roadmap.md) (in Chinese). `enforce` is experimental and emits a startup warning. Outbound state is locally redacted for recognizable secret patterns by default (`privacy.outbound: raw` sends it unchanged). Sanitized audit records go to `$XDG_STATE_HOME/dsh-decision/` (`pi-audit.jsonl` or `dsh-audit.jsonl`) and can be disabled with `audit.enabled: false` or `PI_DECISION_AUDIT=off`. See [LICENSE](LICENSE) and [CHANGELOG.md](CHANGELOG.md).

## Threshold calibration

Each of the six built-in risk dimensions can have its threshold or wording overridden, or be disabled entirely. `guardrail.customRisks` (or `PI_DECISION_RISKS` in Pi) adds custom dimensions to the same judgment request and aggregation policy. Outbound state uses the same redaction pipeline in production and live evaluation.

The experimental defaults reflect the 2026-09-29 three-repeat evaluation: `secretExposure` reviews at 0.48 and denies at 0.50; other thresholds are unchanged. On 50 fixed cases ×3, the original policy got 102/105 calibration actions correct and the selected policy got 105/105; both got 45/45 on the held-out validation cases. These are repeated observations, not 150 independent examples. Secret score margins are only 0.01 and privacy scores still overlap, so keep `enforce` experimental. See [the archived report](docs/eval-2026-09-29-3x.md).
