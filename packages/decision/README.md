# @techs/dsh-decision

English | [简体中文](README.zh-CN.md)

In dsh Web, open **Plugins → Installed plugins → @techs/dsh-decision** to add or switch providers, choose a built-in protocol or preset, configure API URL/model/key, adjust review settings, and view approval rates and latency. Supports [standalone Auto](https://github.com/yourtion/dsh-decision/blob/main/docs/integration.md#独立-auto-与插件页) on dsh `0.3.0-rc.1` with Cordis `4.2.0` (keep official Auto Review disabled; test in Shadow before switching to Auto and running `/permission auto`).

## What is included

- **Host-neutral kernel (`./kernel`)**: Typed judgments (binary, categorical, ordinal), outbound secret redaction, sanitized JSONL audit trace, and versioned deterministic policy with no Cordis or Schemastery runtime dependencies.
- **Built-in protocols and presets**: Ships `systemone`, `openai-decisions`, `openrouter-decisions`, and `gemini-decisions` wire codecs along with `vercel-jev`, `typesafe-jev`, `openai`, `openrouter`, and `gemini` presets.
- **Four dsh waterfall seams**: tool guardrail (`tools/pre-execute`), model routing (`agent/request`), result judging (`tools/post-execute`), and machine approval (`approval/request`).

## Installation & Configuration

Only this single package is needed for all built-in protocols and presets:

```sh
dsh plugin --profile web add @techs/dsh-decision
dsh web
```

The plugin boots cleanly in `shadow` mode even before any key is configured. Enter your API URL, model, and key in the Web plugin panel (secrets are stored via the host `credentials` service, never in plaintext YAML), or define multiple named `providers` in `cordis.patch.yml`:

```yaml
- id: decision
  name: "@techs/dsh-decision"
  config:
    provider: openai
    enforcement: shadow
    permission: native
    providers:
      vercel-jev:
        preset: vercel-jev
      openai:
        preset: openai
      my-gateway:
        protocol: systemone
        baseUrl: https://gateway.example.com/typesafe
        model: typesafe-ai/jev
        apiKeyEnv: MY_GATEWAY_KEY
```

## External extension seams

For scenarios that HTTP + API key cannot cover (local inference, proprietary SDKs, AWS SigV4/mTLS, or custom protocols), external Cordis plugins can register providers or protocols on `ctx.decision`:

```ts
export const inject = ["decision"];

export function apply(ctx: Context): void {
  ctx.effect(() => ctx.decision.registerProvider(provider));
  // Or register a new HTTP protocol and reuse the main UI & credential storage:
  // ctx.effect(() => ctx.decision.registerProtocol(protocol));
}
```

Thresholds calibrated on Jev do not transfer automatically to other models; evaluate in `shadow` before enabling `enforce` (experimental).

- [Design and v2 plan](https://github.com/yourtion/dsh-decision/blob/main/docs/design.md) (Chinese)
- [Integration and verification](https://github.com/yourtion/dsh-decision/blob/main/docs/integration.md) (Chinese)
- [Threshold evaluation](https://github.com/yourtion/dsh-decision/blob/main/docs/eval.md) (Chinese)
- [Repository README](https://github.com/yourtion/dsh-decision#readme)
