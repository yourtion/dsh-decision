/** Shared HTTP request execution, timeout/abort race, and header assembly. */
import { DecisionError, ProviderValidationError } from "../types.js";
import type { ProtocolConnection } from "./types.js";

export function buildProtocolHeaders(connection: ProtocolConnection): Record<string, string> {
  const headers: Record<string, string> = {};
  if (connection.headers) {
    for (const [name, value] of Object.entries(connection.headers)) {
      headers[name] = value;
    }
  }
  if (connection.apiKey !== undefined && connection.apiKey !== "") {
    headers.authorization = `Bearer ${connection.apiKey}`;
  }
  headers["content-type"] = "application/json";
  return headers;
}

export function createTimeoutGate(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export async function raceWithSignal<T>(gate: AbortSignal, run: () => Promise<T>): Promise<T> {
  gate.throwIfAborted();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(gate.reason);
    if (gate.aborted) onAbort();
    else gate.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([run(), aborted]);
  } finally {
    if (onAbort) gate.removeEventListener("abort", onAbort);
  }
}

export async function postJsonProtocol(
  label: string,
  url: string,
  connection: ProtocolConnection,
  body: string,
  fetchImpl: typeof fetch,
  gate: AbortSignal,
  options?: {
    readonly retryableStatuses?: ReadonlySet<number>;
    readonly retryDelayMs?: number;
  },
): Promise<unknown> {
  const headers = buildProtocolHeaders(connection);
  const send = async (): Promise<Response> => {
    try {
      return await fetchImpl(url, {
        method: "POST",
        headers,
        body,
        signal: gate,
      });
    } catch {
      gate.throwIfAborted();
      throw new DecisionError(`${label}: decision request failed.`);
    }
  };

  let response = await send();
  if (options?.retryableStatuses?.has(response.status)) {
    await delayWithSignal(options.retryDelayMs ?? 500, gate);
    response = await send();
  }
  if (!response.ok) {
    // Provider error bodies can echo secrets or tool arguments; expose status only.
    throw new DecisionError(`${label}: HTTP ${response.status}.`, response.status);
  }
  try {
    return await response.json();
  } catch {
    gate.throwIfAborted();
    throw new ProviderValidationError(`${label}: response is not JSON.`);
  }
}

function delayWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
