import type { Implementation } from "@gooi/exchange";
import type { Digest } from "@gooi/kernel/types";

/** Portable code identity. Its correspondence to loaded code is established by
 * trusted installation, not by matching this reference during resolution. */
export interface ExecutableRef {
  readonly build: Digest;
  readonly entry: string;
}

/** A live runtime handle, not a serializable artifact. Resources and closure
 * state belong to the installation's scope and are not identified by ref. */
export interface ResolvedExecutable {
  readonly ref: ExecutableRef;
  readonly implementation: Implementation;
}

/** Null means this exact entry is unavailable in the supplied scope.
 * Sources perform lookup; they must not invoke the operation to resolve it. */
export interface ExecutableSource {
  lookup(ref: ExecutableRef): Promise<ResolvedExecutable | null>;
}

export type ResolveExecutable = (ref: unknown) => Promise<ResolvedExecutable>;

export class ExecutableError extends Error {
  override readonly name = "ExecutableError";
  constructor(
    readonly code:
      | "unavailable"
      | "identity-mismatch"
      | "invalid-registration"
      | "invalid-implementation"
      | "duplicate-registration",
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}
