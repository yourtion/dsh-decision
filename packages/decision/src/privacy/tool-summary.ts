import type { ToolExecution } from "@deepseek-ai/dsh-tools";
import { redactText } from "./sanitizer.js";

const DISPLAY_FIELDS = new Set([
  "action",
  "agent",
  "cwd",
  "file",
  "file_path",
  "mode",
  "operation",
  "path",
  "preset",
]);
const FIELD_LIMIT = 6;
const SUMMARY_LIMIT = 320;

/** Approval text can be persisted by the host, even when outbound privacy is raw. */
export function summarizeToolCall({
  name,
  arguments: args,
}: Pick<ToolExecution, "name" | "arguments">): string {
  const tool = redactText(name)
    .value.slice(0, 80)
    .replace(/[\r\n\t]/g, " ");
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    return `tool=${tool} · args=${args == null ? "{}" : "[omitted]"}`;
  }
  const entries = Object.entries(args);
  const fields = entries.slice(0, FIELD_LIMIT).map(([key, value]) => {
    const label = redactText(key).value.slice(0, 48);
    // Free-form text, commands and nested values can contain unrecognizable secrets.
    const summary =
      DISPLAY_FIELDS.has(key) && typeof value === "string" && !/[?#@\s]/.test(value)
        ? redactText(value).value.slice(0, 80)
        : "[omitted]";
    return `${JSON.stringify(label)}:${JSON.stringify(summary)}`;
  });
  const summary = `{${fields.join(",")}${entries.length > FIELD_LIMIT ? ",…" : ""}}`;
  return `tool=${tool} · args=${summary.length > SUMMARY_LIMIT ? `${summary.slice(0, SUMMARY_LIMIT)}…` : summary}`;
}
