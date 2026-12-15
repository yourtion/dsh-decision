# @techs/pi-decision

[English](README.md) | 简体中文

pi 的 `tool_call` guardrail 扩展：直接复用 `@techs/dsh-decision` 内置的协议引擎与预设，在工具调用前评估六维风险（`destructive`、`secretExposure`、`privacyExposure`、`externalSideEffect`、`privilegeEscalation`、`scopeViolation`，可逐维覆盖或追加自定义维度）。agent 的主模型仍负责生成回复，pi 自身的权限规则继续生效。

## 快速开始

```sh
export AI_GATEWAY_API_KEY=你的_Gateway_key
pi install npm:@techs/pi-decision
```

安装后默认使用 `vercel-jev` 预设并以 `shadow` 模式异步观察，不拦截工具；pi 的主模型需要单独配置凭证。判定记录默认写入 `$XDG_STATE_HOME/dsh-decision/pi-audit.jsonl`（未设置 XDG 时为 `~/.local/state/dsh-decision/pi-audit.jsonl`）。

从源码构建运行：

```sh
pnpm install && pnpm run build
export PI_DECISION_PROVIDER=openai
export OPENAI_API_KEY=你的_OpenAI_key
pi -e ./packages/pi-decision
```

## Provider 与自定义协议配置

通过统一的一组环境变量选择预设、覆盖连接参数，或接入任意兼容协议的自建网关：

| `PI_DECISION_PROVIDER` | 对应协议                        | 默认 API 地址                                      | 默认模型                     | 默认读取的密钥环境变量         |
| ---------------------- | ------------------------------- | -------------------------------------------------- | ---------------------------- | ------------------------------ |
| `vercel-jev`（默认）   | `systemone`                     | `https://ai-gateway.vercel.sh/typesafe`            | `typesafe-ai/jev`            | `AI_GATEWAY_API_KEY`           |
| `typesafe-jev`         | `systemone`                     | `https://api.typesafe.ai`                          | `jev-latest`                 | `JEV_API_KEY`                  |
| `openai`               | `openai-decisions`              | `https://api.openai.com/v1`                        | `gpt-6-luna`                 | `OPENAI_API_KEY`               |
| `openrouter`           | `openrouter-decisions`          | `https://openrouter.ai/api/alpha`                  | _(需设 `PI_DECISION_MODEL`)_ | `OPENROUTER_API_KEY`           |
| `gemini`               | `gemini-decisions`              | `https://generativelanguage.googleapis.com/v1beta` | `gemini-decision-1`          | `GEMINI_API_KEY`               |
| `custom`               | _(需设 `PI_DECISION_PROTOCOL`)_ | _(需设 `PI_DECISION_BASE_URL`)_                    | _(需设 `PI_DECISION_MODEL`)_ | _(需设 `PI_DECISION_API_KEY`)_ |

支持覆盖与策略环境变量：

| 环境变量                  | 默认           | 作用                                                                                |
| ------------------------- | -------------- | ----------------------------------------------------------------------------------- |
| `PI_DECISION_PROVIDER`    | `vercel-jev`   | 选择内置预设或 `custom`                                                             |
| `PI_DECISION_PROTOCOL`    | 随预设         | 协议：`systemone`、`openai-decisions`、`openrouter-decisions` 或 `gemini-decisions` |
| `PI_DECISION_BASE_URL`    | 随预设         | 覆盖 API 根地址                                                                     |
| `PI_DECISION_MODEL`       | 随预设         | 覆盖判断模型 ID                                                                     |
| `PI_DECISION_API_KEY`     | 读预设环境变量 | 显式指定 API Key（优先于预设对应的环境变量）                                        |
| `PI_DECISION_TIMEOUT_MS`  | 随预设         | 请求与响应体总超时（毫秒，正整数）                                                  |
| `PI_DECISION_ENFORCEMENT` | `shadow`       | `shadow` 异步观察不阻断；`enforce` 应用判定（实验特性，启动时打警告）               |
| `PI_DECISION_TOOLS`       | 空=全部        | 逗号分隔的准确工具名，如 `bash,write`                                               |
| `PI_DECISION_ON_FAILURE`  | `allow`        | 判断请求失败时的策略：`allow` / `ask` / `deny`                                      |
| `PI_DECISION_OUTBOUND`    | `redact`       | 出站脱敏：掩码密钥形态内容；`raw` 原样发出                                          |
| `PI_DECISION_RISKS`       | 无             | 自定义风险维度（JSON，与 dsh `guardrail.customRisks` 同形）                         |
| `PI_DECISION_AUDIT`       | `on`           | `off` 关闭审计记录                                                                  |
| `PI_DECISION_AUDIT_PATH`  | XDG state      | 审计 JSONL 路径（默认 `pi-audit.jsonl`）                                            |

- [接入与验证](https://github.com/yourtion/dsh-decision/blob/main/docs/integration.md#pi-接入)
- [阈值评估方法](https://github.com/yourtion/dsh-decision/blob/main/docs/eval.md)
- [仓库根 README](https://github.com/yourtion/dsh-decision#readme)
