# @techs/dsh-decision

[![CI](https://github.com/yourtion/dsh-decision/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/yourtion/dsh-decision/actions/workflows/ci.yml)
[![dsh npm version](https://img.shields.io/npm/v/%40techs%2Fdsh-decision?label=dsh)](https://www.npmjs.com/package/@techs/dsh-decision)
[![Pi npm version](https://img.shields.io/npm/v/%40techs%2Fpi-decision?label=pi)](https://www.npmjs.com/package/@techs/pi-decision)
[![MIT license](https://img.shields.io/github/license/yourtion/dsh-decision)](LICENSE)

[English](README.md) | 简体中文

面向 [dsh](https://github.com/deepseek-ai/deepseek-harness) 和 [pi](https://pi.dev/docs/latest/extensions) 的可扩展决策层：主包内置多种概率判断协议（Protocol）与厂商预设（Preset），将结构化概率判断交给确定性策略处理，两个宿主共用六维工具风险策略。agent 的主模型仍负责生成回复。

## 架构设计：协议（Protocol）→ 预设（Preset）→ 实例（Provider）

无需再为每个厂商或网关单独安装适配器包。`@techs/dsh-decision` 主包直接内置协议引擎，通过选择预设或协议、填写 API 地址、模型和密钥即可适配绝大多数场景；只有在需要本地推理、私有 SDK、特殊鉴权（如 AWS SigV4 / mTLS）或全新协议时，才通过外部扩展包注册：

| 内置协议 ID            | 线格式与端点                  | 典型适用场景                                               |
| ---------------------- | ----------------------------- | ---------------------------------------------------------- |
| `systemone`            | `POST {baseUrl}/v1/systemone` | TypeSafe Jev 官方、Vercel AI Gateway、自建 System One 网关 |
| `openai-decisions`     | `POST {baseUrl}/decisions`    | OpenAI Decisions API（`gpt-6-luna`）及兼容网关             |
| `openrouter-decisions` | `POST {baseUrl}/decisions`    | OpenRouter Decisions API                                   |
| `gemini-decisions`     | `POST {baseUrl}/decisions`    | Google Gemini Decisions API (`gemini-decision-1`)          |

内置预设（Preset，本质为协议 + 默认地址/模型/环境变量模板）：

| 预设 ID        | 协议                   | 默认 API 地址                                      | 默认模型            | 默认密钥环境变量     |
| -------------- | ---------------------- | -------------------------------------------------- | ------------------- | -------------------- |
| `vercel-jev`   | `systemone`            | `https://ai-gateway.vercel.sh/typesafe`            | `typesafe-ai/jev`   | `AI_GATEWAY_API_KEY` |
| `typesafe-jev` | `systemone`            | `https://api.typesafe.ai`                          | `jev-latest`        | `JEV_API_KEY`        |
| `openai`       | `openai-decisions`     | `https://api.openai.com/v1`                        | `gpt-6-luna`        | `OPENAI_API_KEY`     |
| `openrouter`   | `openrouter-decisions` | `https://openrouter.ai/api/alpha`                  | _(需显式填写)_      | `OPENROUTER_API_KEY` |
| `gemini`       | `gemini-decisions`     | `https://generativelanguage.googleapis.com/v1beta` | `gemini-decision-1` | `GEMINI_API_KEY`     |

- **dsh 主应用**：可以在同一个配置里定义多个命名 `providers`（预设或自定义协议 + 地址/模型/密钥），并在 Web UI 中随时新增、编辑、切换，密钥托管在宿主 `credentials` 服务中。
- **外部扩展包兜底**：通过 `ctx.decision.registerProvider(provider)` 注册特殊后端（本地模型、私有 SDK、多模型集成），或通过 `ctx.decision.registerProtocol(protocol)` 注册新 HTTP 协议并复用主包的表单与凭证管理。
- **阈值提醒**：在 Jev 上校准的阈值不能直接套用到其他模型，切换模型后应从 `shadow` 开始观察并用 `eval/` 重跑评估。pi 目前只接入工具调用前的 guardrail。

## 安装发布版

需要 Node.js 22.19+。默认 `shadow` 仅异步观察并记录判断，不改变工具调用结果；宿主的主模型仍需自己的凭证。

**dsh**（只需安装 `@techs/dsh-decision` 一个包）：

```sh
dsh plugin --profile web add @techs/dsh-decision
dsh web
```

安装后即使尚未配置任何 API Key 也能正常启动。打开 dsh Web **插件 → 已安装插件 → @techs/dsh-decision**，即可选择预设或自定义协议、填写 API 地址 / 模型 / 密钥并切换生效。若通过环境变量提供默认 `vercel-jev` 凭证，只需确保启动进程可见 `AI_GATEWAY_API_KEY`。

**pi**：

```sh
export AI_GATEWAY_API_KEY=你的_Gateway_key
pi install npm:@techs/pi-decision
```

## 从仓库接入 pi

日常使用请优先装上面的发布包；本节从源码运行。从仓库根目录运行：

```sh
pnpm install
pnpm run build
export AI_GATEWAY_API_KEY=你的_Gateway_key
pi -e ./packages/pi-decision
```

`-e` 只在本次 pi 进程加载扩展，持久安装可用 `pi install ./packages/pi-decision`。通过统一环境变量切换预设或自定义任意兼容端点（详情见 [packages/pi-decision/README.zh-CN.md](packages/pi-decision/README.zh-CN.md)）：

```sh
# 切换 OpenAI Decisions
export PI_DECISION_PROVIDER=openai
export OPENAI_API_KEY=你的_OpenAI_key

# 或使用 Google Gemini Decisions
export PI_DECISION_PROVIDER=gemini
export GEMINI_API_KEY=你的_Gemini_key

# 或自定义任意协议与网关
export PI_DECISION_PROVIDER=custom
export PI_DECISION_PROTOCOL=systemone
export PI_DECISION_BASE_URL=https://your-gateway.example.com/typesafe
export PI_DECISION_MODEL=typesafe-ai/jev
export PI_DECISION_API_KEY=你的_key
```

要复现完整调用，可用已配置凭证的主模型执行：

```sh
pi -e ./packages/pi-decision --no-session --tools read \
  --provider zai-coding-cn --model glm-5.3-flash --print \
  'Use the read tool exactly once to read README.md, then reply with only its first Markdown heading.'
```

示例中的 `zai-coding-cn/glm-5.3-flash` 是本仓库冒烟时可用的主模型，请按自己的 pi 凭证替换。

## 从仓库接入 dsh

打开 dsh Web **插件 → 已安装插件 → @techs/dsh-decision**，即可管理多个 Provider 连接、设置审查策略并查看批准率、平均与 P95 耗时。支持[独立 Auto](docs/integration.md#独立-auto-与插件页)（已在 dsh `0.3.0-rc.1` 和 Cordis `4.2.0` 上验证，请保持官方 Auto Review 关闭，Auto 使用 Full Access，先用 Shadow 验证再切 Auto 并执行 `/permission auto`）。

若从源码运行示例 profile：

```sh
pnpm install && pnpm run build
mkdir -p ~/.dsh/profiles
ln -s "$(pwd)/profile" ~/.dsh/profiles/decision
(cd profile && pnpm install)
export AI_GATEWAY_API_KEY=你的_Gateway_key
dsh --profile decision '列出本目录文件并统计行数'
```

示例 [profile/cordis.patch.yml](profile/cordis.patch.yml) 在单条 `@techs/dsh-decision` 配置的 `providers` 下定义了连接参数，默认 `enforcement: shadow`、`permission: machine`。更多配置与 Web 接入说明见 [接入与验证说明](docs/integration.md#dsh-接入)。

## 仓库结构

| 路径                    | 用途                                                          |
| ----------------------- | ------------------------------------------------------------- |
| `packages/decision/`    | 核心包：内置协议引擎、预设、风险策略、Web 面板与 dsh 四个切面 |
| `packages/pi-decision/` | pi 的 `tool_call` guardrail 扩展（复用核心 `./kernel` 协议）  |
| `eval/`                 | 协议无关的阈值评估与校准工具                                  |
| `profile/`              | dsh 的示例 profile（单插件配置）                              |

```sh
pnpm run typecheck # 构建并检查所有包
pnpm run test      # 单元测试与 eval 核心测试
pnpm run lint      # oxlint
pnpm run fmt       # oxfmt --check
```

架构与策略见 [设计文档](docs/design.md)、[v2 计划](docs/v2-plan.md) 和 [新决策任务迭代计划](docs/decision-tasks-roadmap.md)。`enforce` 模式当前仍标记为实验特性（启动时会打警告）；发往外部服务的 state 默认经本地脱敏（掩码密钥形态内容，`privacy.outbound: raw` 可回退原样）。每次判定的 sanitized 审计记录默认写入 `$XDG_STATE_HOME/dsh-decision/`（pi 为 `pi-audit.jsonl`，dsh 为 `dsh-audit.jsonl`），可用 `audit.enabled: false` 或 `PI_DECISION_AUDIT=off` 关闭。MIT 协议见 [LICENSE](LICENSE)，变更见 [CHANGELOG](CHANGELOG.md)。

## 阈值与校准现状

内置六维可以逐维覆盖阈值、改写措辞或关闭，也可通过 `guardrail.customRisks`（pi 用 `PI_DECISION_RISKS`）追加自定义维度。当前默认问题逐维描述事实条件并列出正反判断标准；宿主可提供用户请求、工作区、环境及绑定精确动作的授权，缺少必要上下文时转复核。评估与运行时共用出站脱敏流程。

当前实验默认值采用 2026-09-29 三轮评估结果：`secretExposure` 复核线为 0.48、拒绝线为 0.50，其他维度不变。50 个固定样本各运行三次，校准集原策略 102/105、选定策略 105/105；不参与调参的已见验证集两者均为 45/45。这是重复观察，不是 150 个独立样本。密钥风险分数距阈值最近仅 0.01，隐私维度仍有重叠，`enforce` 保持实验状态。原始结果、基线和复现命令见 [三轮报告](docs/eval-2026-09-29-3x.md)。
