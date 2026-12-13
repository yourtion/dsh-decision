# dsh-decision v2 实施基线

> 本文记录 v2 初始规划。0.3.0 起，Decision 可通过 dsh 的 registerAuto 独立提供 Auto，现行权限和插件页说明见[接入文档](integration.md#独立-auto-与插件页)。

## 结论

采用 `State → Judgments → deterministic Policy → Action` 作为 v2 目标。当前四个 seam 已通过统一 JudgmentRuntime 调用 provider；Guardrail 与 Machine Approval 已使用版本化纯 Policy，Routing 改为读取当前 step 最终接纳的消息。Judge 与 Routing 的判断维度和策略仍沿用 v1，后续继续扩展。

以下约束修正原提案中容易被误解的部分：

1. **Machine 不是 DSH 已存在的权限档位。** DSH 目前将审批策略 `ask | never` 与部署层权限预设结合；上游的 `auto` 名称已保留给其 Auto review。插件采用 `permission: native | machine`，让 DSH 原生预设继续管理 Auto 与 Full Access。插件不能仅凭跳过自身 guardrail 就承诺 Full Access。
2. **审批来源必须穿过真实事件边界。** 上游 `ApprovalRequestEvent` 没有 `origin` 字段。Phase 0 在本插件产生的 `ask.reason` 上加可识别标记；该标记只让机审委托人工，伪造也不会获得放行。长期应推动上游加入结构化 `origin` 或在同一调用标识上关联来源。
3. **未经验证的概率不能支撑自动放行。** 原 Jev adapter 声明 `calibrated: true`，但仓库没有相关模型、领域、样本和指标；Phase 0 将其改为 `false`。Phase 2 默认关闭自动 `allowed-once`，直到有可审计的 `provider + model + domain + policyVersion` 资格记录。阈值只作为实验配置。
4. **Shadow 必须旁路运行。** 外部模型评估不得挡住 `next()`；错误必须被记录并吞掉。严格的“除了延迟之外完全等价”还要求不改变持久状态、审批、路由、结果及取消路径；后台资源竞争需要通过集成测试和运行指标观察。
5. **Sanitizer 不能承诺识别所有秘密。** 未识别的私密数据仍可能出现在任意工具参数或结果中。Phase 3 要设默认出站数据策略、明确不支持的内容，并给检测失败定义拒发或本地回退行为。
6. **Policy 输入应固定并版本化。** 判定函数只依赖规范化 state、已验证 judgments、配置快照和 policyVersion；时间、随机数、网络调用与日志写入都在函数外。policyVersion 包含策略阈值与不确定性配置的规范化哈希，避免同名版本跨配置复用。不同风险的拒绝优先于复核，复核优先于放行。

## 实施顺序与验收

### Phase 0：现有语义正确性

- Routing 取 `agent/pre-step` 最终接受的消息，按 Agent、turn、step 隔离，在 `agent/request` 消费并清理。
- Guardrail 自己发起的复核跳过 Machine Approval；失败策略产生的 `ask` 也遵守这一规则。
- Jev 响应按原问题校验类型、概率、选项、置信度和缺失答案；故障走现有失败策略。
- Shadow 评估旁路运行，所有 seam 立即委托原链。
- Cordis `ctx.decision` 服务公开 `registerAdapter()`，让 Jev 和其他 provider 能实际注册。
- 集成测试覆盖真实 Cordis/DSH 事件链，尤其是接纳消息、审批来源和 shadow 行为。

当前进度：前五项已落地并有 Cordis waterfall 测试。独立 dsh profile 已用真实 AgentLoop/ToolRuntime 验证 shadow 下工具执行和临时 enforce 下的 guardrail 拦截；Web profile 已启动并加载插件。完整 ApprovalService/UI 交互、持久审批审计和 Web 会话级执行仍待端到端验证。上游缺少结构化审批来源时，reason 标记是当前版本的兼容方案。复现范围见 [接入与验证](integration.md)。

### Phase 1：Judgment 与 Policy 分离

- 引入 Binary、Categorical、Ordinal 中立类型，Jev 在边界映射为 Noul、Choice、Score；保留旧 `DecisionAdapter` 兼容层。
- 引入 provider 能力和结果校验；Policy 函数纯净、版本化。
- Guardrail 一次评估六维风险，使用逐维 `reviewAt/denyAt` 与 `deny > review > allow` 聚合。六维独立性先由实际 policy effect 验证，不提前增设 severity。
- 以固定 trace 回放确认同输入、同版本给出同结果。

当前进度：中立类型、provider 注册/能力/结果校验、旧 adapter 兼容、Jev 映射、六维 Guardrail 和版本化纯 Policy 已实现；四个 seam 都通过统一 JudgmentRuntime 调用 provider。Routing/Judge 的具体判断维度与策略仍沿用 v1，后续单独扩展。Score 是有序 rubric 的**期望位置**，可为小数；概率键是 rubric 索引。

### Phase 2：Machine Decision

- 插件暴露 `native | machine × shadow | enforce` 配置，Auto/Full Access 留给上游权限预设。插件的 Guardrail/Judge 在 enforce 下是独立限制，用户应按部署策略启停。
- `native` 保留原生审批链；`machine` 只接管上游实际发出的审批；`review` 交给 human 或按 `uncertain: deny` 拒绝。
- 默认不自动允许未取得领域资格的 provider/model。集成测试覆盖允许一次、拒绝、人工委托、无人值守拒绝和 shadow。

当前进度：审批接管、资格匹配、review 策略与 shadow 已实现，并有 Cordis 事件链测试；真实 AgentLoop/ToolRuntime 已验证 guardrail，完整上游权限预设/UI 切换和 ApprovalService 端到端测试仍待完成。Jev 不附带自动放行资格。

### 后续

Phase 3 本地分析和脱敏；Phase 4 可脱敏的 DecisionTrace 与实际 outcome 关联；Phase 5 基于真实样本评估和调参。UI、预设、fast path 等数据依赖较强的工作随后进行。

原文事件筛选、技能选择、参数语义验证、抽取级联和经验记忆准入的调研与开发顺序见 [新决策任务调研与迭代计划](decision-tasks-roadmap.md)。这些任务尚未实现；后续按文档中的输入规格、独立评估和宿主验证关卡推进，优先技能推荐与原文保留。

当前进度补充：

- **Phase 3 首段落地**：出站默认策略为 `redact`（`privacy.outbound`），常见密钥形态与敏感键名在离开宿主前被掩码；检测不出的私密内容仍可能发出，策略上如实声明"尽力而为"。本地分析的深度提取（先本地提取敏感信号再决定出站）仍属后续。
- **Phase 5 地基就绪并完成首次校准**：`packages/decision-jev/eval/` 有人工标注 fixtures、live/replay 两种模式、混淆矩阵与阈值 Pareto sweep；live 运行按 400ms 间隔限速。2026-09-26 首次 live 评估（22 用例）后重校了六维默认阈值：良性误阻断 75% → 0%，deny 漏放保持 0%。样本仍小，`enforce` 的实验标记在标注集扩大前不摘。
- **审计 trace 以 JSONL 先行**：每次判定（含 shadow）落一条 sanitized 记录（判定、概率、policyVersion、脱敏计数、错误类别；不含参数原文），dsh 记录带 `sessionId`，并通过 Cordis 事件 `decision/trace` 广播。写入 session 事件日志受上游限制暂缓：仓库外事件类型需要 `ignorable` 标记，而 `Session.append` 当前无法设置它（rc.2 与上游 master 一致），未标记的自定义事件会让 session 恢复拒绝。已在上游架构说明（2026-08-30-retain-ignorable-external-session-events）确认该标记是既定兼容机制；待上游提供写入 API 后迁移。

## 核心不变量

1. Judgment 只报告判断；Policy 决定行为。
2. 同样的规范化输入、judgments 和 policyVersion 得到同样的决策。
3. 决策层升级的 review 不能再次由机器批准。
4. Shadow 不能改变 Agent 的决策与执行结果。
5. 外部 provider 默认只接收明确允许出站的状态；本地可提取的敏感信号先本地提取。
6. Machine 的不确定性默认升级给 human。
7. 自动放行资格按 provider、model、domain、policyVersion 和评估证据限定。
8. 每个强制执行的机器决策都能关联可审计的判断、policyVersion 和实际结果，trace 本身必须脱敏。
