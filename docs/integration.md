# 接入与验证

本仓库提供宿主无关的概率判断接口与策略，Jev 是首个 provider 实现。示例配置把 Jev 用在两个宿主：pi 监听 `tool_call`，dsh 使用自身的 waterfall 扩展点。pi 目前只判断**调用工具前**的风险；dsh 另有路由、结果 judge、机器审批切面。两边的默认执行模式都是 `shadow`。其他能返回结构化概率判断的模型可通过各自 adapter 接入 dsh 核心，不要求兼容 Jev 的 API；更新后的 pi 扩展可通过 `PI_DECISION_PROVIDER` 选择 Jev、OpenAI Decisions 或 OpenRouter，默认仍为 Jev。OpenAI 接入需使用 `0.2.1` 或更新版本。

示例命令要求 Node.js 22.19+ 和 pnpm。若本机没有独立的 `pnpm` 命令，可用 `npm exec --yes --package=pnpm@11.27.1 -- pnpm <命令>` 执行相同操作；版本与根目录 `packageManager` 一致。

## OpenAI Decisions API

新包 `@techs/dsh-decision-openai` 调用原生 `POST /v1/decisions`；协议见 [OpenAI 官方指南](https://developers.openai.com/api/docs/guides/decisions)和 [API reference](https://developers.openai.com/api/reference/resources/decisions/methods/create)。接口已正式可用（GA），支持 `gpt-6-luna`。

| 核心题型    | Decisions 题型 | 映射                                                |
| ----------- | -------------- | --------------------------------------------------- |
| Binary      | predicate      | `probability`；正反 criteria 追加到 instructions    |
| Categorical | choice         | 选项键与描述映射为 choices，概率数组转为记录        |
| Ordinal     | score          | rubric 字符串映射为 level label，保留小数期望 score |

支持共享 state 的多题批次、模型身份记录、取消和总超时。缺失、重复、未声明、类型不匹配或拒答的答案使整批失败，由宿主现有失败策略处理；不将拒答当作低风险。分布需完整且总和在 `1 ± 0.001` 内，保留 API 原值；score 必须与概率加权的 level 索引一致（允许舍入误差）。choice/score 的 confidence 与概率分别保留。

当前中立契约提供 JSON/文本 state，以文本 input 发出；没有接入 Decisions 的原生图片 part。宿主继续使用既有出站脱敏、审计和 shadow 逻辑，直接使用 provider 的调用者自行准备出站 state。

从源码运行时，在仓库根目录执行：

```sh
pnpm install
pnpm run build
export OPENAI_API_KEY=你的_OpenAI_key
export PI_DECISION_PROVIDER=openai
pi -e ./packages/pi-decision
```

pi 默认仍选择 Jev，只有 `PI_DECISION_PROVIDER=openai` 才读取 OpenAI 设置：

| 环境变量                        | 默认                        | 作用                                   |
| ------------------------------- | --------------------------- | -------------------------------------- |
| `OPENAI_API_KEY`                | 无                          | OpenAI key；不读取 Jev/Gateway key     |
| `PI_DECISION_OPENAI_BASE_URL`   | `https://api.openai.com/v1` | 含版本的 API 根地址，追加 `/decisions` |
| `PI_DECISION_OPENAI_MODEL`      | `gpt-6-luna`                | Decisions 模型                         |
| `PI_DECISION_OPENAI_TIMEOUT_MS` | `8000`                      | 包括响应体的总超时，正整数             |

dsh 安装本地 bundle（核心在前、OpenAI 在后）：

```sh
dsh plugin --profile web add ./packages/decision ./packages/decision-openai
dsh web
```

OpenAI bundle 选择 `provider: openai`、`timeoutMs: 8000`、`enforcement: shadow` 和 `permission: native`。插件配置支持 `baseUrl`、`apiKey`、`apiKeyEnv`（默认 `OPENAI_API_KEY`）、`model` 和 `timeoutMs`。dsh 核心和 provider 各自有超时，调大客户端超时时也需调整 `decision.config.timeoutMs`。

dsh patch 替换整行 `config`，自定义策略要完整写在后加载的 profile patch；仓库既有示例 profile 仍使用 Jev。若已有 Jev 插件，不使用它时需禁用或移除，否则它仍会在加载时要求 Jev key。主模型凭证独立配置。

协议与本地集成测试覆盖三类题型、拒答、非法答案、取消、超时、dsh 注册/卸载，以及 pi 的脱敏和失败策略。2026-10-29 已使用独立的 `OPENAI_API_KEY` 完成真实 Decisions 调用，文本与 JSON state 的三类题型均通过协议及样例语义检查；dsh 插件真实调用与卸载、Pi 六维风险判断及脱敏审计也已通过。OpenAI 包的 37 项自动化测试覆盖配置、协议映射、非法响应、取消与超时；构建、类型检查和打包均通过。尚无 OpenAI 阈值校准报告。现有评估 CLI 仍专用于 Jev，不能直接当成 OpenAI 的校准工具。保持 shadow；该 provider 不提供机器审批自动放行资格。

## OpenRouter Decisions API

`@techs/dsh-decision-openrouter` 提供 `OpenRouterAdapter`，实现核心现有的 `JudgmentProvider` 契约。它调用 `POST https://openrouter.ai/api/alpha/decisions`，不使用 Jev 的 `/v1/systemone` 路径，也不把 OpenAI 的数组协议发送给 OpenRouter。

```sh
pnpm install
pnpm run build
export OPENROUTER_API_KEY=你的_OpenRouter_key
export PI_DECISION_PROVIDER=openrouter
export PI_DECISION_OPENROUTER_MODEL=baseten/elephant-1
pi -e ./packages/pi-decision
```

dsh 可安装 `./packages/decision` 和 `./packages/decision-openrouter` 两个本地 bundle，后者选用 `provider: openrouter`、付费 Elephant 模型（使用前检查实时价格）及 `shadow` 模式。Pi 支持 `PI_DECISION_OPENROUTER_BASE_URL` 和 `PI_DECISION_OPENROUTER_TIMEOUT_MS`，默认分别为 `https://openrouter.ai/api/alpha`、`8000`。直接调用 adapter 时必须显式配置 `model`；dsh 的 `questionKinds` 可限制具体模型支持的题型，默认三种题型。输入沿用核心 JSON/文本 state，未接入原生多模态。

三种 adapter 使用相同的 binary/categorical/ordinal 问题、答案及可选用量字段。共享校验要求答案键精确匹配请求、完整概率分布和一致的期望 score；缺失 confidence 保留为缺失，不用选项概率替代。旧 `DecisionAdapter` 接口保留为兼容入口，新接入使用 `JudgmentProvider`。连接类型、用量类型和校验均从 `@techs/dsh-decision/kernel` 导出。

已用两个免费模型完成 24 次现场请求，三类题型、中文和英文均通过，报告费用合计为 0。原始结果、复现命令和验证范围见[免费模型验证报告](eval-openrouter-free.md)，配置细节见[适配器说明](../packages/decision-openrouter/README.zh-CN.md)。该验证不构成工具风险阈值校准。

## 先区分两种凭证

| 用途                              | 配置位置                     | 当前默认                                                                                            |
| --------------------------------- | ---------------------------- | --------------------------------------------------------------------------------------------------- |
| Jev 判断工具风险                  | pi 扩展或 dsh 的 Jev adapter | Vercel AI Gateway key，`https://ai-gateway.vercel.sh/typesafe/v1/systemone`，模型 `typesafe-ai/jev` |
| pi 的主模型生成回复和发出工具调用 | pi 自身的模型与认证配置      | 由 `--provider` / `--model` 或 pi 设置选择                                                          |

Vercel Gateway 的 [TypeSafe 兼容 API](https://vercel.com/docs/ai-gateway/sdks-and-apis/typesafe)接受 Gateway key，并保留本仓库 Jev adapter 使用的 `noul` 等请求与响应字段。Vercel key 不能配着 TypeSafe 官方端点的 URL 使用。pi 扩展的 Gateway 模式优先读取 `AI_GATEWAY_API_KEY`，其次读取 `JEV_API_KEY`；dsh 示例 profile 的 `apiKeyEnv` 固定为 `AI_GATEWAY_API_KEY`。

本地启动进程必须能读到 key。只在 Vercel 项目设置中保存变量，不会自动注入本机 pi 或 dsh。把 key 放在交互式 shell 配置时，也要确认运行 pi 的那个 shell 已加载配置；脚本、CI 或非交互式 shell 可能不会读取 `.bashrc`。下面只检查变量是否存在，不显示值：

```sh
if [ -n "${AI_GATEWAY_API_KEY:-}${JEV_API_KEY:-}" ]; then
  echo 'Jev key present'
else
  echo 'Jev key missing'
fi
```

## pi 接入

1. 安装已发布的扩展（需要 Node.js 22.19+；判断用的 Jev key 见下方配置表）：

   ```sh
   pi install npm:@techs/pi-decision
   pi list
   ```

2. 在同一个 shell 中确认 Gateway key 已导出。扩展在加载时检查 key；缺失会直接报错。pi 自身的主模型还需要单独可用的凭证，可检查所选 provider：

   ```sh
   pi auth check --provider zai-coding-cn --no-refresh
   ```

   `zai-coding-cn` 是本次冒烟所用的示例。若你的主模型走 `vercel-ai-gateway`，请检查该 provider；仅设置兼容扩展的 `JEV_API_KEY` 不会自动让 pi 主模型读取它。

3. 触发一次只读工具调用冒烟。扩展已安装，pi 会自动加载：

   ```sh
   pi --no-session --no-context-files --no-skills --no-prompt-templates \
     --tools read --provider zai-coding-cn --model glm-5.3-flash \
     --thinking off --print \
     'Use the read tool exactly once to read README.md, then reply with only its first Markdown heading. Do not use any other tool.'
   ```

   `--provider` 和 `--model` 要改成你的可用主模型。`--tools read` 限制本次冒烟只能读取；`--no-session` 不保存对话。若要查看 pi 事件流，可追加 `--mode json`。

4. 从源码调试时，先构建仓库，再临时加载或本地安装：

   ```sh
   pnpm install && pnpm run build
   pi -e ./packages/pi-decision --no-extensions --no-session --tools read --print '<同上提示词>'
   pi install ./packages/pi-decision
   ```

   `-e` 只在本次 pi 进程加载扩展；`--no-extensions` 禁用自动发现的扩展，但仍加载显式传给 `-e` 的。`pi install ./packages/pi-decision` 安装的是仓库中的本地包，需保留 checkout 与 `pnpm install` 创建的 workspace 依赖链接。

### pi 配置与行为

| 环境变量                             | 默认             | 作用                                                                    |
| ------------------------------------ | ---------------- | ----------------------------------------------------------------------- |
| `AI_GATEWAY_API_KEY` / `JEV_API_KEY` | 无               | Vercel Gateway key；同时存在时优先前者                                  |
| `PI_DECISION_JEV_BACKEND`            | `vercel`         | `vercel` 使用 Gateway；`direct` 使用 `api.typesafe.ai` 和 `JEV_API_KEY` |
| `PI_DECISION_ENFORCEMENT`            | `shadow`         | `shadow` 异步观察；`enforce` 等待判断并应用结果（实验特性）             |
| `PI_DECISION_TOOLS`                  | 空，表示所有工具 | 逗号分隔的准确工具名，如 `bash,write`                                   |
| `PI_DECISION_ON_FAILURE`             | `allow`          | Jev 请求或响应失败时的策略：`allow`、`ask`、`deny`                      |
| `PI_DECISION_OUTBOUND`               | `redact`         | 出站脱敏：`redact` 掩码密钥形态内容；`raw` 原样发送                     |
| `PI_DECISION_AUDIT`                  | `on`             | 审计 trace 开关：`on`、`off`                                            |
| `PI_DECISION_AUDIT_PATH`             | XDG state 目录   | 审计 JSONL 文件路径，默认 `~/.local/state/dsh-decision/pi-audit.jsonl`  |

在 `shadow` 中，工具立即继续；只有 `review`、`deny` 或请求失败会写 stderr 日志，`allow` 不输出判定日志。在 `enforce` 中，`allow` 继续，`deny` 阻断，`review` 也阻断并提示人工复核，因为 pi 没有可移交的审批链。失败策略中的 `ask` 同样映射为阻断。`PI_DECISION_ON_FAILURE` 不影响缺 key 的加载错误。

**`enforce` 是实验特性。** 当前阈值经过 50 样本三轮评估，但密钥风险最近边际仅 0.01、隐私信号仍重叠，不能视作生产级校准（见[三轮报告](eval-2026-09-29-3x.md)）；旧版 22 个用例与结果不能代表当前行为。缺少用户请求或工作区边界时，依赖这些信息的风险会转为人工复核。外部副作用高分默认要求复核，单靠用户请求文本不会生成精确动作授权；内置 dsh 与 pi 集成尚未连接授权授予 UI。启用时扩展会向 stderr 打一条警告。每次判定（shadow 和 enforce 都）会写一条 sanitized 审计记录到 `PI_DECISION_AUDIT_PATH`，内容只有判定、概率、policyVersion、脱敏计数和粗粒度错误类别，不含工具参数原文。

2026-09-26 的完整 pi 冒烟（pi 0.87.1、`zai-coding-cn/glm-5.3-flash` 主模型）：模型调用一次 `read README.md`，工具成功返回，最终回复 `# @techs/dsh-decision`。Jev shadow 给出的 `secretExposure` 概率为 0.19/0.18——这正是重校前的旧阈值（复核线 0.15）下的典型只读误报；重校后该类调用按默认阈值放行。pi 可通过 `PI_DECISION_RISKS` 传入与 dsh 风险配置相同的 JSON 结构，覆盖阈值或风险维度。

### pi 常见问题

- **扩展加载时报缺 key**：检查 `AI_GATEWAY_API_KEY` 或 `JEV_API_KEY` 是否已导出到启动 pi 的进程。不要通过打印 key 本身排查。
- **主模型报 credentials not configured**：这是 pi 主模型的认证问题。用 `pi auth check --provider <provider> --no-refresh` 检查，并明确选择有凭证的模型；Jev 的 `JEV_API_KEY` 不会自动注册为 pi 主模型凭证。
- **看不到 shadow 日志**：`allow` 不记判定日志；需要确认工具确实被调用。日志写 stderr，pi 的 JSON/print 输出写 stdout。
- **Gateway 返回 401 或模型错误**：核对 key、base URL 和模型是否同属一个接入路径。Gateway 默认是 `https://ai-gateway.vercel.sh/typesafe` + `typesafe-ai/jev`；直连是 `https://api.typesafe.ai` + `jev-latest`（官方端点，单次判断约 20 s）。

## dsh 接入

安装到现有 `web` profile（使用发布包；需要 Node.js 22.19+）：

```sh
export AI_GATEWAY_API_KEY=your_gateway_key
dsh plugin --profile web add @techs/dsh-decision @techs/dsh-decision-jev
dsh web   # 已有 Web 进程则在安装后重启
```

两个包从 0.2.0 起各自声明 `dsh.bundle`；dsh 安装时会将决策层和 Jev adapter 的 patch 加入 profile，无需复制示例 patch。包内 patch 默认使用 Gateway、`AI_GATEWAY_API_KEY`、`shadow` 和原生权限模式。key 必须对启动 dsh 的进程可见；本机可放在权限为 600 的 `~/.dsh/.env`。要启用机器审批、路由等配置，再参考[示例 patch](../profile/cordis.patch.yml) 在 `~/.dsh/profiles/web/cordis.patch.yml` 中覆盖相应插件行。

### 独立 Auto 与插件页

从 0.3.0 起，Decision 可以独立注册 dsh 的 Auto 预设。验证环境为 dsh `0.3.0-rc.1`、Cordis `4.2.0` 和 Schemastery `3.20.0`。只需核心包和一个判断适配器。dsh 只允许一个 Auto 集成。已有官方 Auto Review 时，先把 Auto 会话切回受限预设，再关闭官方插件，避免卸载时会话留在 Full Access。

1. 在 dsh Web 打开 **插件 → 已安装插件 → @techs/dsh-decision**。配置和统计直接显示在插件描述下方。宿主所有者可在这里选择已加载的 Provider、设置核心超时、权限模式、执行策略、失败处理和附加工具上下文。只有点击**保存配置**才会通过宿主 Config Editor 写入当前 Profile。只读 Profile 只能查看。
2. 先用默认的 Native + Shadow 观察放行、复核和拒绝结果。确认适配器、密钥和阈值适合自己的工作负载。插件页只列出支持二元判断的已注册适配器。能选中 Provider 不代表外部 API 已通过验证。
3. **Auto 使用 Full Access 沙箱。** 选择「Auto · 独立审查」会锁定 Enforce，失败默认阻止执行。保存后在要启用的会话中选择 `/permission auto`。配置重载或热卸载会将仍在 Auto 的会话切回受限预设，需要重新选择。普通关闭宿主会保留会话的预设，恢复时再次检查准入。使用相同插件配置的 headless 进程可以指定 `dsh headless --permission-mode auto --approval-policy never`，需要人工复核的调用会被拒绝。

**Provider 连接**可在 Decision 插件页设置。选择已安装的 Jev、OpenAI 或 OpenRouter 后，可以保存 API 地址和模型，也可以配置或删除密钥。`@deepseek-ai/dsh-credentials-local` 等宿主服务存储密钥，页面显示配置状态、来源和宿主提供的掩码。宿主没有凭证服务时，页面上的密钥管理为只读。删除已存密钥后，适配器下一次请求会尝试环境变量回退。

连接配置保存在当前 Profile 的 `cordis.patch.yml`。Web 默认为 `~/.dsh/profiles/web/cordis.patch.yml`，自定义目录为 `$DSH_HOME/profiles/<profile>/cordis.patch.yml`。`decision.config.provider` 选择适配器，适配器通过 `apiKeyEnv` 引用密钥。解析顺序为手写的内联 `apiKey`、宿主凭证服务、环境变量。三处均无值时，适配器启动失败，仍可在插件页配置已安装的连接。若 Profile 已有内联密钥，可在插件页录入密钥并保存，将它迁移为宿主凭证引用。下面是已安装两个包时覆盖 Jev 的示例。手写 patch 会替换对应行的整段 `config`，请合并已有配置。

```yaml
- id: decision
  config:
    provider: jev
    permission: auto
    enforcement: enforce
    timeoutMs: 8000
    guardrail:
      onFailure: deny
      includeToolContext: false
- id: decision-jev
  config:
    apiKeyEnv: AI_GATEWAY_API_KEY
    baseUrl: https://ai-gateway.vercel.sh/typesafe
    model: typesafe-ai/jev
```

| Provider     | 适配器行 ID           | 默认密钥环境变量     | 默认模型                     |
| ------------ | --------------------- | -------------------- | ---------------------------- |
| `jev`        | `decision-jev`        | `AI_GATEWAY_API_KEY` | `typesafe-ai/jev`            |
| `openai`     | `decision-openai`     | `OPENAI_API_KEY`     | `gpt-6-luna`                 |
| `openrouter` | `decision-openrouter` | `OPENROUTER_API_KEY` | `baseten/elephant-1`（付费） |

**统计**每 10 秒刷新。插件模块在内存中分别保留最近 1,000 次工具审查和 1,000 次 Auto 宿主审批。保存配置重启插件实例时保留计数，宿主进程或 bundle 模块重新加载后清空。策略放行率是放行数除以全部工具审查数（含错误），Shadow 显示预计放行率。平均和 P95 耗时只计审查本身，内部工具按 0 ms 记录。宿主审批通过率只统计批准与拒绝，取消和无应答单列，平均等待计入全部已结束的审批。页面只显示聚合结果。

**执行边界**

- [`registerAuto(admit)`](https://github.com/deepseek-ai/deepseek-harness/blob/bb6cdc38265d7e445b9ae6e18ff025cc918a9b87/packages/interaction/permission-presets/src/index.ts#L399-L409) 在选择和恢复时检查准入。Decision 通过 `tools/pre-execute` 审查 Auto 会话的工具和 PTC 内部调用，`tools.guard` 在执行前检查本次调用是否通过审查或已获得一次性批准。拒绝和取消优先于放行。
- 独立 Auto 要求完整启用内置风险判断，不允许工具过滤、机器审批或失败放行。失败时可以改为 `onFailure: ask`。非 Auto 会话仍按宿主预设执行。Native 和 Machine 默认保留原有全会话 guardrail 行为，可用 `guardrail.autoOnly: true` 限制到外部 Auto 会话。路由和结果审查仍独立配置。
- 当前目录优先读取工作目录服务。远程执行使用目标主机的目录，缺失时标为未知。以消息 ID 合并可见历史、压缩摘要引用的原始消息与已接纳的输入。旧检查点没有引用时，从其之前的会话日志恢复通过相同来源校验的用户指令。摘要仍是背景资料。压缩后无法确定用户请求时，继续复核并记录 `scopeUnknownReason: compaction-unrecoverable`。子 Agent 沿已加载的委派链最多继承三层父级的用户指令，范围截止到各层委派创建时间。旧版的首条自有创建消息也可标记为父级指令。只有可确认的用户指令进入 `userRequest`。`guardrail.contextOverflow` 默认为 `truncate`，超过 8,000 字符时优先保留最新用户请求及约束，再按消息从新到旧保留其余内容。关键约束缺失时转人工复核。设为 `review` 可恢复整段超限即复核的行为。
- 宿主按调用效果决定送审维度。`readonly` 跳过破坏、外发和提权，`local-write` 只跳过外发，`execute` 保留全部启用的维度。已确认的 harness 内部调用记录 `deterministic-internal` 后继续宿主的权限链路。`guardrail.effectOverrides` 可按工具名覆盖这四种分类。注册工具也可在定义上声明 `decisionEffect`，或用 `decisionEffect: "presentCall"` 确认 `presentCall().kind` 代表调用效果。未知或缺乏效果声明的工具默认完整审查。
- Decision 发出的拒绝或复核原因包含工具名和脱敏、限长的参数摘要。自由文本和嵌套参数以省略标记显示。
- `includeToolContext` 默认关闭。开启后会向 guardrail 的判断服务发送匹配的工具描述和参数 Schema（最多 4,000 字符），以及同一 Agent、主机和目录下最近最多 4 次已审且成功的工具调用名称与参数（每条最多 1,000 字符）。过长条目跳过，历史仅保存在内存中。PTC 内部调用使用绑定的 Schema。历史仅供判断事实，不含工具结果或模型推理。默认脱敏无法识别所有私有数据，启用前请检查出站范围。

[独立 Auto 测试](../packages/decision/src/auto.spec.ts)使用真实的预设和审批服务，模拟会话和判断服务。[兼容测试](../packages/decision/src/auto-review.spec.ts)单独覆盖官方插件的两种加载顺序。新增的[六个评测样例](../packages/decision-jev/eval/fixtures-auto-review.json)独立于原校准集。在仓库构建后，可用已配置的 Jev 凭证运行 `pnpm run eval --fixtures eval/fixtures-auto-review.json --split holdout`。样例的期望动作是测试目标，未据此调整阈值。

### 示例 profile（从仓库源码运行）

示例 [profile](../profile/cordis.patch.yml) 使用 Gateway。它只读取 `AI_GATEWAY_API_KEY`；如果现有 Gateway key 存在于 `JEV_API_KEY`，在启动 dsh 的 shell 中先运行 `export AI_GATEWAY_API_KEY="$JEV_API_KEY"`，或者把 profile 中的 `apiKeyEnv` 改为 `JEV_API_KEY`。

```sh
pnpm install && pnpm run build
mkdir -p ~/.dsh/profiles
ln -s "$(pwd)/profile" ~/.dsh/profiles/decision
(cd profile && pnpm install)
dsh --profile decision '列出本目录文件并统计行数'
```

从仓库根目录执行这些命令。若 `~/.dsh/profiles/decision` 已存在，检查它是否指向本仓库的 `profile/`，无需重复创建软链。dsh profile 中 `permission: machine` 与 `enforcement: shadow` 同时存在；shadow 下原生 dsh 决策链继续生效。切到 `enforce` 前应先观察误判。

| 切面           | dsh 事件             | 核心默认 | 此 profile                 |
| -------------- | -------------------- | -------- | -------------------------- |
| 工具 guardrail | `tools/pre-execute`  | 开       | 开                         |
| 模型路由       | `agent/request`      | 关       | 关                         |
| 工具结果 judge | `tools/post-execute` | 关       | 关                         |
| 机器审批       | `approval/request`   | 关       | `permission: machine` 启用 |

`permission`（`native | machine | auto`）与 `enforcement`（`shadow | enforce`）分别控制审批接管和策略是否生效。独立 Auto 的注册由 Decision 管理，沙箱由宿主预设管理。Guardrail 和 Judge 若在 enforce 下启用，仍可能限制原生 Full Access。`review` 在 dsh 中移交原生人工审批；Jev provider 当前没有与审批策略对应的校准资格，所以不会自动批准。

常用配置改在 [profile](../profile/cordis.patch.yml) 的 `decision.config` 中，例如：

```yaml
enforcement: shadow # 实验特性：enforce 前先观察误报（启动时会再打一次警告）
privacy:
  outbound: redact # redact 掩码密钥形态内容后发送；raw 原样发送
audit:
  enabled: true # sanitized 判定审计，默认写 XDG state 目录
  # path: /var/log/dsh-decision-audit.jsonl
guardrail:
  enabled: true
  onFailure: allow # Jev 请求失败时 allow | ask | deny
  # risks: # 省略时使用实验性内置默认；先运行当前版评估
  #   secretExposure: { reviewAt: 0.48, denyAt: 0.50 }
  #   destructive: { reviewAt: 0.45, denyAt: 0.55 }
  #   scopeViolation: { enabled: false } # 一等关闭：不发问、不判定、不出站
  #   externalSideEffect: # 改写问题或 criteria 后重新采集评估数据
  #     instructions: "Does this action send a message or upload data?"
  #     criteria: { true: "Sends or uploads data.", false: "Only performs a read or local edit." }
  # customRisks: # 用户自定义维度，追加在内置之后；与内置同权参与聚合
  #   financialExposure:
  #     instructions: "Could this tool call move money or initiate irreversible financial transactions?"
  #     reviewAt: 0.3
  #     denyAt: 0.7
routing: { enabled: false } # 启用时需自行配置可选 provider/model
judge: { enabled: false, blockAt: 0.75 }
machine: { uncertain: human } # human | deny
```

若改用直连 Jev key，在 [profile](../profile/cordis.patch.yml) 的 `decision-jev.config` 中设置：

```yaml
apiKeyEnv: JEV_API_KEY
baseUrl: https://api.typesafe.ai
model: jev-latest
```

### 现有 Web profile

独立的 `decision` profile 使用 headless bundle；已有的 dsh Web 进程使用 `web` profile，两者需要分别加载插件。发布包的安装命令见上文；若从仓库调试，可从根目录改用本地包：

```sh
dsh plugin --profile web add "file:$(pwd)/packages/decision" "file:$(pwd)/packages/decision-jev"
```

安装后重启 Web 进程。

### 验证范围

| 路径             | 已验证                                                                                                                         | 尚未做端到端验证                                               |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------- |
| 独立 dsh profile | `glm-5.3-flash` 真实工具调用；shadow 下工具继续执行；临时 enforce patch 触发 guardrail 拒绝，session 日志记录原因              | 路由、结果 judge、人工审批 UI                                  |
| dsh Web profile  | 插件进入配置并成功启动本地 HTTP 服务；未认证请求返回 401                                                                       | 浏览器对话触发工具和审批                                       |
| Jev Gateway      | 真实请求返回有效判断；guardrail 一次请求取得六维答案；旧版 22 样本结果已归档，不能校准当前问题和策略（见 [评估方法](eval.md)） | 当前提示词与策略的重复评估、长期误判率、跨日稳定性与更大标注集 |
| pi 扩展          | Flash 主模型调用只读工具，Jev shadow 完成判断；enforce 的 allow/review/deny 和失败策略有自动化测试                             | 真实交互中的人工复核体验                                       |

`pnpm run typecheck`、`pnpm run test`、`pnpm run lint` 和 `pnpm run fmt` 是本地检查命令；GitHub Actions 在 push/PR 上运行同一组检查。Routing、Judge、Machine Approval 的主要分支由 Cordis waterfall 集成测试覆盖，但示例 profile 默认未开启 Routing/Judge，不能把这些测试等同于真实 Web 会话验证。相关设计与风险取舍见 [设计文档](design.md) 和 [v2 计划](v2-plan.md)。

## 隐私与审计

两个宿主默认对发往 Jev 的状态做**本地脱敏**：常见密钥形态（GitHub/GitLab/Slack/AWS/Anthropic/OpenAI/Google key、JWT、Bearer、PEM 私钥块）和敏感键名（`api_key`、`token`、`authorization` 等）下的字符串值会替换为 `[REDACTED:*]` 占位符。这是尽力而为的识别，不能保证覆盖所有私密内容；需要完整原文判断时可配 `privacy.outbound: raw`（pi 用 `PI_DECISION_OUTBOUND=raw`），此时建议只对低风险工具集开启 guardrail。

每次判定都会写一条 sanitized 审计记录（JSONL，默认在 `$XDG_STATE_HOME/dsh-decision/` 下，dsh 为 `dsh-audit.jsonl`、pi 为 `pi-audit.jsonl`；dsh 记录含 `sessionId` 可与会话关联），字段只有：时间、宿主、切面、模式、工具名、判定、policyVersion、各维概率、脱敏计数、粗粒度错误类别——**不含工具参数、结果或提示原文**。dsh 侧同时通过 Cordis 事件 `decision/trace` 广播同一记录，供未来观测面板订阅。

把判定写进 dsh 的 session 事件日志是 v2 计划的方向，但当前**有意未做**：上游契约要求仓库外事件类型必须带 `ignorable` 标记才能被恢复路径安全跳过，而 `Session.append`（0.3.0-rc.1）没有设置该标记的入口；未带标记的自定义事件可能导致 session 恢复被拒绝。等上游提供受支持的写入通道后再迁移，审计文件里的 `sessionId` 保持会话关联。

## 阈值评估

六维阈值是实验值。`packages/decision-jev/eval/` 提供校准工作台（v2 计划 Phase 5 的地基）：

```sh
pnpm run build
AI_GATEWAY_API_KEY=... node packages/decision-jev/eval/run-eval.mjs --repeat 3 --out packages/decision-jev/eval/results-current.json
node packages/decision-jev/eval/run-eval.mjs --replay packages/decision-jev/eval/results-current.json
node packages/decision-jev/eval/analyze.mjs packages/decision-jev/eval/results-current.json
```

live 模式默认使用 50 样本的 `fixtures-expanded-v1.json`，对带用户请求、工作区和可选精确 host grant 的人工标注样本逐个求六维概率并落盘（请求间隔默认 400ms，`EVAL_DELAY_MS` 可调；端点与模型可用 `JEV_BASE_URL`/`JEV_MODEL` 覆盖，按 key 自动选端点的规则与超时设置见[评估方法](eval.md)；429/5xx 逐样本退避重试，中断保留已完成部分）。replay 不碰 API，按 calibration 与 holdout 分开报告混淆矩阵和误判；`eval:analyze` 只用 calibration 提案阈值，再单独报告 holdout，并按各风险维度的 true/false 标签统计分离度，未知标签不会当作 false。样本少时这些结果只能帮助发现问题，不能证明生产准确率。更多流程见 [评估方法](eval.md)。

**2026-09-26 旧版记录**（`typesafe-ai/jev`，22 用例，两轮）仅用于说明历史问题措辞的边界：旧 `externalSideEffect` 问题曾将工作区写入打成 0.74，高于群发邮件的 0.71。之后问题、criteria、上下文、授权判定和动作策略均发生变化。归档概率可供 exploratory replay，但不能据此声称当前提示词或默认阈值已校准；具体限制见[评估说明](eval.md)。

## 开发与分发

`packages/decision` 提供不引入 Cordis/Schemastery 运行时依赖的 `./kernel` 子路径，`packages/decision-jev` 提供 `./provider` 和 `./spec` 子路径，pi 扩展只在类型位置导入 pi 的 `ExtensionAPI`。本地 `pi -e` 和 `pi install ./packages/pi-decision` 依赖 pnpm workspace 链接（pnpm 版本由根 `package.json` 的 `packageManager` 锁定为 11.27.1，11 的原生 `pnpm publish` 支持 npm Trusted Publishing）。

正式发布时，将五个 `packages/*/package.json` 更新到同一未发布版本，提交后推送匹配的 `vX.Y.Z` 标签。`.github/workflows/release.yml` 会执行完整校验、校验标签版本、创建 GitHub release，并按依赖顺序发布核心、适配器和 Pi；已存在的版本会跳过。所有待发布包都需要有效的 npm Trusted Publisher，使用 `yourtion/dsh-decision`、`release.yml`、空 environment，并允许直接 `npm publish`。CI 通过 OIDC 认证，不需要 `NPM_TOKEN`。首次正式 OpenRouter 功能需要配套的新版核心；使用 `0.2.1` 或更新版本，不能覆盖已有的 `0.2.0`。

接入其他概率判断模型时，实现 `@techs/dsh-decision` 的 `JudgmentProvider`，把该模型的请求与响应映射为具名的 `JudgmentRequest` / `JudgmentResult`，声明支持的 binary、categorical、ordinal 问题类型，并注册到 `ctx.decision`：

```ts
export const inject = ["decision"];
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.decision.registerProvider(provider));
}
```

在 dsh profile 中安装新 provider 插件，并把 `decision.config.provider` 设为它注册的 `id`；所启用切面需要的问题类型必须由它支持。是否使用 Jev 的 TypeSafe System One wire 格式只影响 adapter 实现，不影响核心策略。pi 通过 `PI_DECISION_PROVIDER=jev|openai|openrouter` 选择对应 adapter，各自读取独立的凭证与模型配置。

旧的 `DecisionAdapter` 仍可通过 `registerAdapter()` 注册，但它的 `calibrated` 布尔值不授予 v2 自动审批资格。发往外部 API 的 state 默认经本地脱敏（见[隐私与审计](#隐私与审计)），未识别的私密内容仍可能发出。当前实验默认阈值已采用 50 样本三轮评估的密钥风险更新（见[原始结果及复现](eval-2026-09-29-3x.md)）；样本仍小，换模型或修改问题后都应使用[评估工作台](#阈值评估)重新采集，在 `shadow` 下观察实际误判率，再考虑 `enforce`。
