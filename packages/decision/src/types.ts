/**
 * Shared decision state and error contracts.
 * @module dsh-decision/types
 */

/** Lossless-JSON value accepted as decision state. */
export type DecisionState =
  | string
  | number
  | boolean
  | null
  | readonly DecisionState[]
  | { readonly [key: string]: DecisionState };

/** Provider failure (network, timeout, non-2xx, malformed response). */
export class DecisionError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "DecisionError";
  }
}

/** A provider returned an answer that violates the requested question contract. */
export class ProviderValidationError extends DecisionError {
  constructor(message: string) {
    super(message);
    this.name = "ProviderValidationError";
  }
}

/**
 * The provider reported input usage at or above its per-question context cap, so it
 * silently dropped the tail of the state. The judgment may not have seen the pending
 * action and must not be trusted.
 */
export class ContextTruncatedError extends DecisionError {
  constructor(message: string) {
    super(message);
    this.name = "ContextTruncatedError";
  }
}
