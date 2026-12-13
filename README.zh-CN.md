# @techs/dsh-decision

[![CI](https://github.com/yourtion/dsh-decision/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/yourtion/dsh-decision/actions/workflows/ci.yml)
[![dsh npm version](https://img.shields.io/npm/v/%40techs%2Fdsh-decision?label=dsh)](https://www.npmjs.com/package/@techs/dsh-decision)
[![Pi npm version](https://img.shields.io/npm/v/%40techs%2Fpi-decision?label=pi)](https://www.npmjs.com/package/@techs/pi-decision)
[![MIT license](https://img.shields.io/github/license/yourtion/dsh-decision)](LICENSE)

[English](README.md) | 简体中文

面向 [dsh](https://github.com/deepseek-ai/deepseek-harness) 和 [pi](https://pi.dev/docs/latest/extensions) 的可扩展决策层：核心将结构化概率判断交给确定性策略处理，两个宿主共用六维工具风险策略。[Jev](https://typesafe.ai) 是首个判断 provider，不是核心的依赖前提；agent 的主模型仍负责生成回复。

## 判断模型接入

dsh 核心接受能对具名问题返回结构化概率的模型。接入时实现 `JudgmentProvider`，声明支持的问题类型（二元、分类、有序评分），注册到 `ctx.decision`，并通过 `decision.config.provider` 选择。每种模型或 API 协议需要将请求与结果映射到这个接口的 adapter，模型不必兼容 Jev 的 TypeSafe System One wire 格式。

本仓库提供 Jev、[OpenAI Decisions API](packages/decision-openai/README.zh-CN.md) 和 [OpenRouter](packages/decision-openrouter/README.zh-CN.md) adapter。更新后的 pi 扩展可通过 `PI_DECISION_PROVIDER=jev|openai|openrouter` 选择，默认仍为 Jev。OpenAI 和 OpenRouter 接入需使用核心、适配器和 Pi 包的 `0.2.1` 或更新版本。Jev 上校准的阈值不能直接套用到其他模型，应先重跑评估并从 `shadow` 开始观察。pi 目前只接入工具调用前的 guardrail。

## 安装发布版

需要 Node.js 22.19+ 和 Vercel AI Gateway key。key 只用于 Jev 判断；宿主的主模型仍需自己的凭证。默认 `shadow` 仅观察并记录判断，不改变工具调用结果。若要不经 Gateway 直连 TypeSafe 官方端点：pi 设 `PI_DECISION_JEV_BACKEND=direct` 并导出 `JEV_API_KEY`（官方端点单次判断约 20 s）；dsh 按[接入说明](docs/integration.md)覆盖 bundle 的 `decision-jev.config`。

**pi**：

```sh
export AI_GATEWAY_API_KEY=你的_Gateway_key
pi install npm:@techs/pi-decision
```

**dsh**（安装到已有的 `web` profile）：

```sh
export AI_GATEWAY_API_KEY=你的_Gateway_key
dsh plugin --profile web add @techs/dsh-decision @techs/dsh-decision-jev
dsh web
```

两个 dsh 包分别提供决策层与 Jev adapter 的 bundle，安装后由 dsh 自动加载配置层。已有 Web 进程需重启；key 必须对启动它的进程可见。dsh bundle 保持原生权限模式，默认只开启工具 guardrail；需要独立的 `decision` profile 或自定义配置时看[接入说明](docs/integration.md)。

## 从仓库接入 pi

日常使用请优先装上面的发布包；本节从源码运行。需要 Node.js 22.19+、pnpm、pi，以及 Vercel AI Gateway key。从仓库根目录运行：

```sh
pnpm install
pnpm run build
# 确保启动 pi 的 shell 已导出 AI_GATEWAY_API_KEY 或 JEV_API_KEY
pi -e ./packages/pi-decision
```

`-e` 只在本次 pi 进程加载扩展。确认可用后，可从仓库根目录运行 `pi install ./packages/pi-decision` 持久加载；这是本地 workspace 包，仓库及依赖链接需保留。pi 扩展默认通过 [Vercel AI Gateway 的 TypeSafe 兼容接口](https://vercel.com/docs/ai-gateway/sdks-and-apis/typesafe)调用 `typesafe-ai/jev`，优先读取 `AI_GATEWAY_API_KEY`，其次读取 `JEV_API_KEY`。

扩展默认是 **shadow**：异步评估工具调用，判断结果不阻断工具。要复现完整调用，可用已配置凭证的主模型执行：

```sh
pi -e ./packages/pi-decision --no-session --tools read \
  --provider zai-coding-cn --model glm-5.3-flash --print \
  'Use the read tool exactly once to read README.md, then reply with only its first Markdown heading.'
```

示例中的 `zai-coding-cn/glm-5.3-flash` 是本仓库实际冒烟时可用的**主模型**；请按自己的 pi 凭证替换。Jev key 能让扩展判断工具，不会自动为 pi 的主模型提供凭证。早期冒烟中，模型调用了一次 `read` 并成功回答标题，当时的阈值曾把该读取判为 `review`。扩展后的 50 样本三轮评估与当前实验阈值见 [最新报告](docs/eval-2026-09-29-3x.md)。仍建议先在 shadow 中观察自己任务的误判。完整冒烟命令和环境变量见 [接入与验证说明](docs/integration.md)。

## 从仓库接入 dsh

打开 dsh Web **插件 → 已安装插件 → @techs/dsh-decision**，即可选择 Provider、设置审查策略和查看批准率、平均与 P95 耗时。0.3.0 支持[独立 Auto](docs/integration.md#独立-auto-与插件页)，已在 dsh `0.3.0-rc.1` 和 Cordis `4.2.0` 上验证。请保持官方 Auto Review 关闭。Auto 使用 Full Access。先用 Shadow 验证判断效果，再在插件页选 Auto 并保存，最后在目标会话执行 `/permission auto`。

日常使用请优先装上面的发布包；本节从源码运行示例 profile。需要已安装 dsh。仓库的 [profile](profile/cordis.patch.yml) 默认也使用 Vercel AI Gateway，**只读取 `AI_GATEWAY_API_KEY`**。如果现有 key 导出为 `JEV_API_KEY`，先在启动 dsh 的 shell 中运行 `export AI_GATEWAY_API_KEY="$JEV_API_KEY"`，或把 profile 的 `apiKeyEnv` 改为 `JEV_API_KEY`。

```sh
pnpm install && pnpm run build
mkdir -p ~/.dsh/profiles
ln -s "$(pwd)/profile" ~/.dsh/profiles/decision
(cd profile && pnpm install)
dsh --profile decision '列出本目录文件并统计行数'
```

profile 默认 `enforcement: shadow`，dsh 原生权限规则继续生效。dsh 的工具 guardrail 默认开，模型路由、工具结果 judge 默认关；机器审批由 profile 的 `permission: machine` 启用，但当前 Jev 没有自动放行资格。现有 Web profile 需要另行安装和启用插件。[Web 接入、验证范围及直连 Jev 的方法](docs/integration.md#dsh-接入)在文档中。

## 仓库结构

| 路径                            | 用途                                    |
| ------------------------------- | --------------------------------------- |
| `packages/decision/`            | 宿主无关的风险内核与 dsh 四个切面       |
| `packages/decision-jev/`        | Jev 的 TypeSafe System One wire adapter |
| `packages/decision-openai/`     | OpenAI 原生 Decisions API adapter       |
| `packages/decision-openrouter/` | OpenRouter Decisions API adapter        |
| `packages/pi-decision/`         | pi 的 `tool_call` guardrail 扩展        |
| `profile/`                      | dsh 的示例 profile                      |

```sh
pnpm run typecheck # 构建并检查所有包
pnpm run test      # 单元测试
pnpm run lint      # oxlint
pnpm run fmt       # oxfmt --check
```

架构与策略见 [设计文档](docs/design.md) 和 [v2 计划](docs/v2-plan.md)。新增方向的接入调研、任务输入与评估关卡见 [新决策任务迭代计划](docs/decision-tasks-roadmap.md)。风险阈值是实验值，`enforce` 模式当前标记为实验特性（启动时会打警告）；发往外部 Jev 服务的状态默认经本地脱敏（掩码密钥形态的内容，`privacy.outbound: raw` 可回退原样），未识别的私密内容仍可能发出。每次判定的 sanitized 审计记录默认写入 `$XDG_STATE_HOME/dsh-decision/`（pi 为 `pi-audit.jsonl`，dsh 为 `dsh-audit.jsonl`），可用 `audit.enabled: false` 或 `PI_DECISION_AUDIT=off` 关闭。MIT 协议见 [LICENSE](LICENSE)，变更见 [CHANGELOG](CHANGELOG.md)。

## 阈值与校准现状

内置六维可以逐维覆盖阈值、改写措辞或关闭，也可通过 `guardrail.customRisks`（pi 用 `PI_DECISION_RISKS`）追加自定义维度。当前默认问题逐维描述事实条件并列出正反判断标准；宿主可提供用户请求、工作区、环境及绑定精确动作的授权，缺少必要上下文时转复核。评估与运行时共用出站脱敏流程。

当前实验默认值已采用 2026-09-29 三轮评估结果：`secretExposure` 复核线为 0.48、拒绝线为 0.50，其他维度不变。50 个固定样本各运行三次，校准集原策略 102/105、选定策略 105/105；不参与调参的已见验证集两者均为 45/45。这是重复观察，不是 150 个独立样本。密钥风险分数距阈值最近仅 0.01，隐私维度仍有重叠，`enforce` 保持实验状态。原始结果、基线和复现命令见 [三轮报告](docs/eval-2026-09-29-3x.md)。
