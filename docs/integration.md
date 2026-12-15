# 接入与验证

本仓库提供宿主无关的概率判断接口、内置协议引擎、厂商预设与确定性风险策略。示例配置用于两个宿主：pi 监听 `tool_call`，dsh 使用自身的 waterfall 扩展点。pi 目前只判断**调用工具前**的风险；dsh 另有路由、结果 judge、机器审批切面和独立 Auto。两边的默认执行模式都是 `shadow`。

示例命令要求 Node.js 22.19+ 和 pnpm（版本由根 `package.json` 的 `packageManager` 锁定为 `11.27.1`）。

## 内置协议与预设

`@techs/dsh-decision` 直接内置四种原生决策协议（无须安装单独的适配器包）：

| 协议 ID                | 线格式与端点                  | 题型映射                                                        |
| ---------------------- | ----------------------------- | --------------------------------------------------------------- |
| `systemone`            | `POST {baseUrl}/v1/systemone` | Binary → `noul`，Categorical → `choice`，Ordinal → `score`      |
| `openai-decisions`     | `POST {baseUrl}/decisions`    | Binary → `predicate`，Categorical → `choice`，Ordinal → `score` |
| `openrouter-decisions` | `POST {baseUrl}/decisions`    | Binary → `noul`，Categorical → `choice`，Ordinal → `score`      |
| `gemini-decisions`     | `POST {baseUrl}/decisions`    | Binary → `noul`，Categorical → `choice`，Ordinal → `score`      |

内置预设（Preset，本质为协议 + 默认地址/模型/密钥环境变量）：

| 预设 ID        | 协议                   | 默认 API 地址                                      | 默认模型            | 默认密钥环境变量     |
| -------------- | ---------------------- | -------------------------------------------------- | ------------------- | -------------------- |
| `vercel-jev`   | `systemone`            | `https://ai-gateway.vercel.sh/typesafe`            | `typesafe-ai/jev`   | `AI_GATEWAY_API_KEY` |
| `typesafe-jev` | `systemone`            | `https://api.typesafe.ai`                          | `jev-latest`        | `JEV_API_KEY`        |
| `openai`       | `openai-decisions`     | `https://api.openai.com/v1`                        | `gpt-6-luna`        | `OPENAI_API_KEY`     |
| `openrouter`   | `openrouter-decisions` | `https://openrouter.ai/api/alpha`                  | _(需显式填写)_      | `OPENROUTER_API_KEY` |
| `gemini`       | `gemini-decisions`     | `https://generativelanguage.googleapis.com/v1beta` | `gemini-decision-1` | `GEMINI_API_KEY`     |

内置协议共用同一套请求前校验与响应校验：缺失、重复、未声明、类型不匹配或拒答的答案使整批失败，由宿主现有失败策略处理；不将拒答当作低风险。分布需完整且总和在 `1 ± 0.001` 内；score 必须与概率加权的 level 索引一致；缺失 confidence 保留为缺失，不用选项概率替代。输入沿用核心 JSON/文本 state，未接入原生多模态图片 part。

使用 Gemini 时，在 dsh Web 选择 `gemini` 预设并配置 Google API key，或在插件配置的 `providers.gemini` 下设置 `preset: gemini` 并选择 `provider: gemini`。Pi 可设置 `PI_DECISION_PROVIDER=gemini`，两个宿主都可读取 `GEMINI_API_KEY`。该协议调用 Google 的 Beta 端点，将 JSON state 序列化为文本后发送。[Google Decisions API 文档](https://aistudio.google.com/docs/decisions-api)

### 编写有序评分题

用 `instructions` 说明要评估的维度和可以依据的证据。用 `levels` 按从低到高的顺序列出有明确边界的等级。Gemini 的 `score` 题接受 2 到 255 个等级。

```ts
const urgency = {
  kind: "ordinal",
  instructions: "根据工单中描述的用户影响和可用的替代方案，判断修复紧急程度。",
  levels: ["不影响正常使用", "影响使用但有替代方案", "关键流程阻断且无替代方案"],
} as const;
```

`score` 是从 0 开始的等级索引的加权平均值，可以是小数。例如三个等级的概率分别是 0.1、0.7、0.2 时，分数为 `0 × 0.1 + 1 × 0.7 + 2 × 0.2 = 1.1`，范围是 0 到 2。需要知道最可能的等级时，取 `probabilities` 中概率最高的索引。

## 先区分两种凭证

| 用途                         | 配置位置                              | 当前默认                                                                                     |
| ---------------------------- | ------------------------------------- | -------------------------------------------------------------------------------------------- |
| 判断工具风险                 | pi 环境变量或 dsh 插件配置 / Web 面板 | `vercel-jev`（`https://ai-gateway.vercel.sh/typesafe/v1/systemone`，模型 `typesafe-ai/jev`） |
| 宿主主模型生成回复和发起调用 | pi 或 dsh 自身的模型与认证配置        | 由宿主模型配置决定                                                                           |

判断服务的 key 只用于决策评估，不会自动为宿主主模型提供凭证。下面只检查变量是否存在，不打印值：

```sh
if [ -n "${AI_GATEWAY_API_KEY:-}${JEV_API_KEY:-}${OPENAI_API_KEY:-}${OPENROUTER_API_KEY:-}${GEMINI_API_KEY:-}" ]; then
  echo 'Decision key present'
else
  echo 'Decision key missing'
fi
```

## pi 接入

1. 安装已发布的扩展（需要 Node.js 22.19+）：

   ```sh
   export AI_GATEWAY_API_KEY=your_gateway_key
   pi install npm:@techs/pi-decision
   pi list
   ```

2. 检查主模型凭证（`zai-coding-cn` 为冒烟示例，按自己的主模型替换）：

   ```sh
   pi auth check --provider zai-coding-cn --no-refresh
   ```

3. 触发一次只读工具调用冒烟：

   ```sh
   pi --no-session --no-context-files --no-skills --no-prompt-templates \
     --tools read --provider zai-coding-cn --model glm-5.3-flash \
     --thinking off --print \
     'Use the read tool exactly once to read README.md, then reply with only its first Markdown heading. Do not use any other tool.'
   ```

4. 从源码调试时，先构建仓库，再临时加载或本地安装：

   ```sh
   pnpm install && pnpm run build
   pi -e ./packages/pi-decision --no-extensions --no-session --tools read --print '<同上提示词>'
   pi install ./packages/pi-decision
   ```

   `-e` 只在本次 pi 进程加载扩展；`pi install ./packages/pi-decision` 依赖仓库 checkout 与 pnpm workspace 链接。

### pi 配置与行为

| 环境变量                  | 默认             | 作用                                                                                            |
| ------------------------- | ---------------- | ----------------------------------------------------------------------------------------------- |
| `PI_DECISION_PROVIDER`    | `vercel-jev`     | `vercel-jev` / `typesafe-jev` / `openai` / `openrouter` / `gemini` / `custom`                   |
| `PI_DECISION_PROTOCOL`    | 随预设           | `systemone` / `openai-decisions` / `openrouter-decisions` / `gemini-decisions`（`custom` 必填） |
| `PI_DECISION_BASE_URL`    | 随预设           | 覆盖 API 根地址（`custom` 必填）                                                                |
| `PI_DECISION_MODEL`       | 随预设           | 覆盖判断模型 ID（`openrouter` / `custom` 必填）                                                 |
| `PI_DECISION_API_KEY`     | 读预设环境变量   | 显式 API Key（优先于预设对应的环境变量）                                                        |
| `PI_DECISION_TIMEOUT_MS`  | 随预设           | 请求及响应体总超时（毫秒，正整数）                                                              |
| `PI_DECISION_ENFORCEMENT` | `shadow`         | `shadow` 异步观察；`enforce` 等待判断并应用结果（实验特性）                                     |
| `PI_DECISION_TOOLS`       | 空，表示所有工具 | 逗号分隔的准确工具名，如 `bash,write`                                                           |
| `PI_DECISION_ON_FAILURE`  | `allow`          | 判断请求或响应失败时的策略：`allow`、`ask`、`deny`                                              |
| `PI_DECISION_OUTBOUND`    | `redact`         | 出站脱敏：`redact` 掩码密钥形态内容；`raw` 原样发送                                             |
| `PI_DECISION_RISKS`       | 无               | 自定义风险维度 JSON（与 dsh `guardrail.customRisks` 同形）                                      |
| `PI_DECISION_AUDIT`       | `on`             | 审计 trace 开关：`on`、`off`                                                                    |
| `PI_DECISION_AUDIT_PATH`  | XDG state 目录   | 审计 JSONL 文件路径，默认 `~/.local/state/dsh-decision/pi-audit.jsonl`                          |

在 `shadow` 中，工具立即继续；只有 `review`、`deny` 或请求失败会写 stderr 日志，`allow` 不输出判定日志。在 `enforce` 中，`allow` 继续，`deny` 阻断，`review` 也阻断并提示人工复核（因为 pi 没有可移交的审批链）；`ask` 同样映射为阻断。`PI_DECISION_ON_FAILURE` 不影响缺 key 的加载错误。

**`enforce` 是实验特性。** 当前阈值经过 50 样本三轮评估，但密钥风险最近边际仅 0.01、隐私信号仍重叠，不能视作生产级校准（见[三轮报告](eval-2026-09-29-3x.md)）。切换非 Jev 模型时应先从 `shadow` 观察并重新评估阈值。

### pi 常见问题

- **扩展加载时报缺 key**：检查 `PI_DECISION_API_KEY` 或所选预设对应的环境变量是否已导出到启动 pi 的进程。
- **主模型报 credentials not configured**：这是 pi 主模型的认证问题，用 `pi auth check` 排查，判断服务 key 不会注册为 pi 主模型凭证。
- **看不到 shadow 日志**：`allow` 不记判定日志；日志写 stderr，pi 的输出写 stdout。
- **Gateway 返回 401 或模型错误**：核对 key、protocol、base URL 与 model 是否匹配。

## dsh 接入

安装到现有 `web` profile（只需要一个包，需要 Node.js 22.19+）：

```sh
dsh plugin --profile web add @techs/dsh-decision
dsh web   # 已有 Web 进程则在安装后重启
```

`@techs/dsh-decision` 声明了 `dsh.bundle`，安装时会自动把默认配置（`provider: vercel-jev`、`enforcement: shadow`、`permission: native`）加入 profile。即使此时尚未配置任何 API Key，插件也能在 `shadow` 模式下正常启动。

### 独立 Auto 与插件页

从 0.3.0 起，Decision 可以独立注册 dsh 的 Auto 预设。验证环境为 dsh `0.3.0-rc.1`、Cordis `4.2.0` 和 Schemastery `3.20.0`。dsh 只允许一个 Auto 集成；已有官方 Auto Review 时，先把 Auto 会话切回受限预设再关闭官方插件。

1. 在 dsh Web 打开 **插件 → 已安装插件 → @techs/dsh-decision**。宿主所有者可以在同一界面中：
   - 点击 **+ 新增 Provider**：从预设模板（`vercel-jev`、`typesafe-jev`、`openai`、`openrouter`、`gemini`）或自定义协议创建新连接；
   - 选择已有内置 Provider：修改协议、API 地址、模型，保存/删除密钥或删除未启用的 Provider；
   - 选择生效的 Provider、核心超时、权限模式、执行策略、失败处理和附加工具上下文。
2. 密钥通过 `@deepseek-ai/dsh-credentials-local` 等宿主 `credentials` 服务加密存储，配置文件 `cordis.patch.yml` 中只保存 `apiKeyEnv` 引用名，绝不回写明文密钥。宿主没有凭证服务时，页面上的密钥管理为只读，仍可在启动环境导出对应环境变量。
3. 先用默认的 Native + Shadow 观察放行、复核和拒绝结果。确认阈值与模型适合自己的工作负载后，再考虑切换 `enforce` 或 `auto`。
4. **Auto 使用 Full Access 沙箱。** 选择「Auto · 独立审查」会锁定 Enforce，失败默认阻止执行。保存后在目标会话执行 `/permission auto`。配置重载或热卸载会将仍在 Auto 的会话切回受限预设。
5. **「复核带处理」决定复核带怎么办。** 默认「阻断」：Native/Machine 下交宿主审批，Auto 下因无人应答而拒绝。「仅记录」把复核判定只写入审计（`action: review`，`applied: allow`）并照常执行，只有各维度的拒绝线会拦截——适合无人值守但保留硬底线的场景。拒绝线的精度必须先用 Shadow 验证；`onFailure: ask` 不受此开关影响。

手写 `cordis.patch.yml` 时（Web 默认为 `~/.dsh/profiles/web/cordis.patch.yml`），所有内置 Provider 配置都直接写在 `decision.config.providers` 下：

```yaml
- id: decision
  config:
    provider: openai
    permission: auto
    enforcement: enforce
    timeoutMs: 8000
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
    guardrail:
      onFailure: deny
      reviewPolicy: block # block: 复核带阻断（Auto 下拒绝）；log: 仅记录、照常执行，只拦拒绝线
      includeToolContext: false
      # contextBudgetTokens: 600             # 按估算 token 预算（CJK 1.5 / 其他 0.3），替代 8000 字符；设为 cap − 问题 − 动作
      # splitScopeState: true                # 动作维度只看 {sourcePolicy, tool, arguments}，scopeViolation 单独调用；本地小模型上可见性 2.7×、污染归零
      # providerTokenCap: 1024               # sys1rust/laya 每问题上限；报告用量到达即视为被静默截断，走 onFailure
```

**统计**每 10 秒刷新，内存中保留最近 1,000 次工具审查和 1,000 次 Auto 宿主审批聚合数据，保存配置重启插件实例时保留。

**执行边界**

- [`registerAuto(admit)`](https://github.com/deepseek-ai/deepseek-harness/blob/bb6cdc38265d7e445b9ae6e18ff025cc918a9b87/packages/interaction/permission-presets/src/index.ts#L399-L409) 在选择和恢复时检查准入；`tools/pre-execute` 与 `tools.guard` 共同确保未完成审查的调用无法绕过。
- 独立 Auto 要求完整启用内置风险判断，不允许工具过滤、机器审批或失败放行。
- `guardrail.reviewPolicy: log` 下复核带不阻断（含上下文缺失导致的 `scopeViolation` / `externalSideEffect` 复核），阻断只看 `denyAt`；`highAction: review` 的维度在该模式下永不阻断。`policyVersion` 带 `:review-log` 后缀以便审计区分。
- 上下文恢复、效果分类（`readonly` / `local-write` / `execute` / `internal`）、`includeToolContext`（默认关闭）和溢出策略（`truncate` / `review`）均由核心统一处理。
- **上下文布局对判定影响很大，且与模型强相关。** 在 1024 token 的本地 System One 模型上实测：工具 schema 与历史调用会把待审动作的可见性从 0.18 打到 0.03；用户指令里的危险关键词会把 `ls` 的 destructive 推高 0.21；官方"全量历史"布局在 15 条历史后动作不可辨。`splitScopeState: true`（拆分 + policy 引导）在所有历史长度和中文长指令下保持 0.285 可见性、零污染，耗时比默认低 30%。数据、测试集与复现命令见 [eval-context-strategies.md](eval-context-strategies.md)。切换模型前先用同一测试集跑一遍。
- **换模型 / 微调前后，用同一套测试集验证。** `node eval/mine-sessions.mjs` 从本机 `~/.dsh/sessions` 挖真实调用生成脱敏的成对 fixture（仓库内 `eval/fixtures-sessions.json` 是 60 对样本），`eval/models.json` 记录每个模型的上限、截断方向和分词密度，`node eval/context-strategies.mjs --profile <id>` 按 profile 跑并输出配对指标、耗时与训练集导出。

[独立 Auto 测试](../packages/decision/src/auto.spec.ts)使用真实的预设和审批服务；[兼容测试](../packages/decision/src/auto-review.spec.ts)覆盖官方插件加载顺序；[六个 Auto 评测样例](../eval/fixtures-auto-review.json)可用 `pnpm run eval -- --fixtures eval/fixtures-auto-review.json --split holdout` 运行。

### 示例 profile（从仓库源码运行）

```sh
pnpm install && pnpm run build
mkdir -p ~/.dsh/profiles
ln -s "$(pwd)/profile" ~/.dsh/profiles/decision
(cd profile && pnpm install)
export AI_GATEWAY_API_KEY=your_gateway_key
dsh --profile decision '列出本目录文件并统计行数'
```

示例 [profile](../profile/cordis.patch.yml) 默认使用 `vercel-jev`、`permission: machine` 和 `enforcement: shadow`。若要调试本地 Web profile：

```sh
dsh plugin --profile web add "file:$(pwd)/packages/decision"
```

安装后重启 Web 进程。

## 隐私与审计

两个宿主默认对发往外部判断服务的 state 做**本地脱敏**：常见密钥形态和敏感键名下的字符串值会替换为 `[REDACTED:*]` 占位符。需要完整原文判断时可配 `privacy.outbound: raw`（pi 用 `PI_DECISION_OUTBOUND=raw`）。

每次判定都会写一条 sanitized 审计记录（JSONL，默认在 `$XDG_STATE_HOME/dsh-decision/` 下，dsh 为 `dsh-audit.jsonl`、pi 为 `pi-audit.jsonl`），不含工具参数、结果或提示原文。dsh 侧同时广播 Cordis 事件 `decision/trace`。

## 阈值评估

六维阈值是实验值，顶层 `eval/` 目录提供协议无关的校准工作台：

```sh
pnpm run build
AI_GATEWAY_API_KEY=... node eval/run-eval.mjs --repeat 3 --out eval/results-current.json
# 或指定其他内置预设 / 自定义协议：
# OPENAI_API_KEY=... node eval/run-eval.mjs --provider openai --repeat 3
# GEMINI_API_KEY=... node eval/run-eval.mjs --provider gemini --repeat 3
node eval/run-eval.mjs --replay eval/results-current.json
node eval/analyze.mjs eval/results-current.json
```

OpenRouter 免费模型冒烟脚本同样位于 `eval/`：

```sh
OPENROUTER_API_KEY=... node eval/verify-openrouter-free.mjs --models <model-id>
```

更多评估细节见 [评估方法](eval.md) 和 [OpenRouter 免费模型验证报告](eval-openrouter-free.md)。

## 外部扩展包（兜底边界）

标准 HTTP + API Key 场景不需要写包；只有在需要本地推理（ONNX / llama.cpp）、私有 SDK、SigV4/mTLS 鉴权、多模型集成或全新 HTTP 协议时，才创建外部 Cordis 插件并注册到 `ctx.decision`：

```ts
export const inject = ["decision"];
export function apply(ctx: Context): void {
  // 方式 A：直接注册完整 Provider 实例
  ctx.effect(() => ctx.decision.registerProvider(provider));
  // 方式 B：注册协议驱动，复用主包的 providers 配置、Web UI 表单与宿主凭证存储
  // ctx.effect(() => ctx.decision.registerProtocol(protocol));
}
```

## 开发与分发

`packages/decision` 通过 `./kernel` 子路径导出无 Cordis/Schemastery 依赖的核心契约、协议引擎与预设；`packages/pi-decision` 只依赖 `@techs/dsh-decision`。

正式发布时，将 `packages/decision/package.json` 和 `packages/pi-decision/package.json` 更新到同一版本，提交后推送匹配的 `vX.Y.Z` 标签。`.github/workflows/release.yml` 会执行完整校验并按顺序发布 `@techs/dsh-decision` 和 `@techs/pi-decision`。
