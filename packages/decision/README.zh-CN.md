# @techs/dsh-decision

[English](README.md) | 简体中文

打开 dsh Web **插件 → 已安装插件 → @techs/dsh-decision**，即可新增/切换 Provider、选择内置协议或预设、填写 API 地址与密钥、设置审查策略并查看批准率与耗时。支持[独立 Auto](https://github.com/yourtion/dsh-decision/blob/main/docs/integration.md#独立-auto-与插件页)（已在 dsh `0.3.0-rc.1` 和 Cordis `4.2.0` 上验证，请保持官方 Auto Review 关闭；Auto 使用 Full Access，先用 Shadow 验证再切 Auto 并执行 `/permission auto`）。

## 核心能力

- **宿主无关内核（`./kernel`）**：Typed Judgment（Binary / Categorical / Ordinal）、出站脱敏、JSONL 审计和版本化确定性 Policy，供 `dsh` 与 `pi` 共用，无 Cordis/Schemastery 运行时依赖。
- **内置协议与预设**：开箱内置 `systemone`（TypeSafe / Vercel AI Gateway）、`openai-decisions`、`openrouter-decisions` 和 `gemini-decisions` 四种原生决策协议，以及 `vercel-jev`、`typesafe-jev`、`openai`、`openrouter`、`gemini` 五个预设。
- **四个 dsh waterfall 切面**：工具 guardrail（`tools/pre-execute`）、模型路由（`agent/request`）、结果 judge（`tools/post-execute`）、机器审批（`approval/request`）。

## 安装与配置

只需安装这一个包即可使用全部内置协议，无需额外安装适配器包：

```sh
dsh plugin --profile web add @techs/dsh-decision
dsh web
```

未配置密钥时插件也会在 `shadow` 模式下正常启动，打开插件管理页填入 API 地址、模型与密钥即可（密钥写入 dsh 宿主凭证服务，不落明文配置）。也可在 `cordis.patch.yml` 的 `providers` 中配置多个命名连接：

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

## 外部扩展包（兜底接口）

遇到 HTTP + API Key 无法覆盖的场景（如本地模型推理、私有 SDK、SigV4/mTLS 鉴权或全新协议），可在外部 Cordis 插件中注册 Provider 或 Protocol：

```ts
export const inject = ["decision"];

export function apply(ctx: Context): void {
  // 注册自定义 Provider 实例
  ctx.effect(() => ctx.decision.registerProvider(provider));
  // 或注册新协议，复用主包的连接表单与密钥管理
  // ctx.effect(() => ctx.decision.registerProtocol(protocol));
}
```

换模型后需要重新评估阈值，不能沿用 Jev 的校准结果；默认 `shadow` 只观察记录不拦截，`enforce` 为实验特性。

- [设计文档](https://github.com/yourtion/dsh-decision/blob/main/docs/design.md) / [v2 计划](https://github.com/yourtion/dsh-decision/blob/main/docs/v2-plan.md)
- [接入与验证](https://github.com/yourtion/dsh-decision/blob/main/docs/integration.md)
- [阈值评估方法](https://github.com/yourtion/dsh-decision/blob/main/docs/eval.md)
- [仓库根 README](https://github.com/yourtion/dsh-decision#readme)
