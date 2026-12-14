import { Context } from "@deepseek-ai/cordis";
import type { ToolExecution } from "@deepseek-ai/dsh-tools";
import { describe, expect, it } from "vitest";
import { classifyToolEffect, isLocalDelegation } from "./tool-effect.js";

const exec = (name: string, definition = {}, args = {}) =>
  ({
    name,
    definition: { name, parameters: {}, ...definition },
    arguments: args,
    agent: {},
  }) as unknown as ToolExecution;
const presentRead = () => ({ card: "generic", kind: "read" });

describe("tool effects", () => {
  it("gives overrides priority and only trusts opted-in UI classifiers for new tools", () => {
    expect(classifyToolEffect(exec("remote_list", { presentCall: presentRead }))).toBe("execute");
    const declared = exec("local_list", {
      presentCall: presentRead,
      decisionEffect: "presentCall",
    });
    expect(classifyToolEffect(declared)).toBe("readonly");
    expect(classifyToolEffect(declared, new Map([["local_list", "execute"]]))).toBe("execute");
    expect(classifyToolEffect(exec("write"))).toBe("local-write");
    expect(classifyToolEffect(exec("read", { host: "independent" }))).toBe("execute");
    expect(
      classifyToolEffect(exec("write", {}, { sandbox_permissions: "require_escalated" })),
    ).toBe("execute");
    expect(classifyToolEffect({ ...exec("read"), host: {} } as ToolExecution)).toBe("execute");
    expect(
      classifyToolEffect(
        exec("read", {
          presentCall() {
            throw new Error("broken presenter");
          },
        }),
      ),
    ).toBe("execute");
  });

  it("recognizes harness task updates and excludes external message destinations", () => {
    const args = { agent: "lead", message: "Release CI" };
    const definition = {
      host: "independent",
      parameters: { properties: { agent: {}, message: {} } },
    };
    expect(classifyToolEffect(exec("send_message", definition, args))).toBe("internal");
    expect(
      classifyToolEffect(exec("send_message", definition, { ...args, channel: "general" })),
    ).toBe("execute");
    expect(classifyToolEffect(exec("session_send_message", definition, args))).toBe("execute");
    expect(
      classifyToolEffect(
        exec("timeline_tasks", { parameters: { properties: { tasks: {}, tree: {} } } }),
      ),
    ).toBe("internal");
    expect(classifyToolEffect(exec("timeline_read"))).toBe("readonly");
  });

  it("only short-circuits a default delegation bound to an active in-process backend", () => {
    const ctx = new Context();
    const call = exec(
      "subagent",
      { guidance: { section: "tool:subagent" } },
      { prompt: "Read files" },
    );
    const config = { provider: "spawn" };
    ctx.provide("tools", { get: () => call.definition });
    ctx.provide("loader", {
      entries: () => [
        { fiber: {}, options: { name: "@deepseek-ai/dsh-tool-subagent", config } },
        { fiber: {}, options: { name: "@deepseek-ai/dsh-subagent-spawn-in-process" } },
      ],
    });
    const classify = (execution: ToolExecution) =>
      classifyToolEffect(execution, undefined, (selected) => isLocalDelegation(ctx, selected));
    expect(classify(call)).toBe("internal");
    expect(classify({ ...call, arguments: { prompt: "Read files", provider: "external" } })).toBe(
      "execute",
    );
    config.provider = "acp";
    expect(classify(call)).toBe("execute");
  });
});
