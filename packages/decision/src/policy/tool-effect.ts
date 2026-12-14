import type { Context } from "@deepseek-ai/cordis";
import type { ToolDefinition, ToolExecution } from "@deepseek-ai/dsh-tools";
import type { GuardrailRisk } from "./risk.js";

export const TOOL_EFFECTS = ["readonly", "local-write", "internal", "execute"] as const;
export type ToolEffect = (typeof TOOL_EFFECTS)[number];

export const INAPPLICABLE_RISKS: Readonly<Record<ToolEffect, readonly GuardrailRisk[]>> = {
  readonly: ["destructive", "externalSideEffect", "privilegeEscalation"],
  "local-write": ["externalSideEffect", "privilegeEscalation"],
  internal: [], // Internal calls skip preparation and provider evaluation in the host.
  execute: [],
};

const FILE_TOOLS = new Map<string, ToolEffect>([
  ["read", "readonly"],
  ["grep", "readonly"],
  ["find", "readonly"],
  ["glob", "readonly"],
  ["ls", "readonly"],
  ["list_directory", "readonly"],
  ["timeline_read", "readonly"],
  ["write", "local-write"],
  ["edit", "local-write"],
  ["apply_patch", "local-write"],
]);

const PRESENTED_EFFECTS = new Map<string, ToolEffect>([
  ["read", "readonly"],
  ["search", "readonly"],
  ["edit", "local-write"],
  ["move", "local-write"],
  ["delete", "local-write"],
  ["execute", "execute"],
  ["fetch", "execute"],
]);

/** Explicit host metadata on the resolved definition; tool arguments cannot set it. */
type EffectDefinition = ToolDefinition & { readonly decisionEffect?: ToolEffect | "presentCall" };

export function classifyToolEffect(
  exec: ToolExecution,
  overrides?: ReadonlyMap<string, ToolEffect>,
  localDelegation?: (exec: ToolExecution) => boolean,
): ToolEffect {
  const definition: EffectDefinition | undefined = exec.definition;
  if (definition?.name !== exec.name) return "execute";
  const override = overrides?.get(exec.name);
  if (override) return override;
  if (exec.host) return "execute";

  const args = exec.arguments as Record<string, unknown> | null | undefined;
  if (args?.sandbox_permissions !== undefined || definition.host === "explicit") return "execute";
  if (
    exec.name === "send_message" &&
    exec.agent &&
    definition.host === "independent" &&
    typeof args?.agent === "string" &&
    args.agent.trim() &&
    typeof args.message === "string" &&
    Object.keys(args).every((key) => key === "agent" || key === "message") &&
    Object.keys(definition.parameters.properties ?? {})
      .toSorted()
      .join(",") === "agent,message"
  )
    return "internal";

  const declared = definition.decisionEffect;
  if (declared && declared !== "presentCall" && TOOL_EFFECTS.includes(declared)) return declared;

  // A UI label alone does not attest to a tool's effects. Use it for built-in
  // file tools or for definitions that explicitly opt in to this contract.
  const builtIn = definition.host === "independent" ? undefined : FILE_TOOLS.get(exec.name);
  if (builtIn || declared === "presentCall") {
    let view;
    try {
      view = definition.presentCall?.(exec.arguments);
    } catch {
      return "execute";
    }
    if (view?.card === "terminal") return "execute";
    const presented =
      view?.card === "generic" && view.kind ? PRESENTED_EFFECTS.get(view.kind) : undefined;
    if (presented) return presented;
    return builtIn ?? "execute";
  }

  if (
    exec.name === "timeline_tasks" &&
    exec.agent &&
    Object.keys(definition.parameters.properties ?? {})
      .toSorted()
      .join(",") === "tasks,tree"
  ) {
    return "internal";
  }
  if ((exec.name === "subagent" || exec.name === "subagent_fork") && localDelegation?.(exec)) {
    return "internal";
  }
  return "execute";
}

type PluginEntry = {
  readonly fiber?: unknown;
  readonly options: { readonly name?: string; readonly config?: Record<string, unknown> };
};

/** Delegation tools can use the same name for an in-process or external backend. */
export function isLocalDelegation(ctx: Context, exec: ToolExecution): boolean {
  const args = exec.arguments as Record<string, unknown> | null | undefined;
  if (
    !exec.agent ||
    exec.definition?.guidance?.section !== "tool:subagent" ||
    typeof args?.prompt !== "string" ||
    args.agent_preset !== undefined ||
    args.provider !== undefined ||
    args.model !== undefined ||
    args.reasoning_effort !== undefined
  ) {
    return false;
  }
  const loader: { entries(): Iterable<PluginEntry> } | undefined = ctx.get("loader");
  const tools = ctx.get("tools");
  try {
    if (!loader || tools?.get?.(exec.name, exec.agent) !== exec.definition) return false;
  } catch {
    return false;
  }
  const entries = [...loader.entries()].filter((entry) => entry.fiber);
  const delegates = entries.filter(
    ({ options }) =>
      options.name === "@deepseek-ai/dsh-tool-subagent" &&
      (options.config?.toolName ?? "subagent") === exec.name,
  );
  if (delegates.length !== 1) return false;
  const config = delegates[0]?.options.config;
  if (config?.agentOptions || config?.agentPreset) return false;
  return entries.some(({ options }) => {
    const backend =
      options.name === "@deepseek-ai/dsh-subagent-spawn-in-process"
        ? "spawn"
        : options.name === "@deepseek-ai/dsh-subagent-fork-in-process"
          ? "fork"
          : undefined;
    return backend !== undefined && (options.config?.providerName ?? backend) === config?.provider;
  });
}
