import type { ArtifactRef } from "@gooi/artifacts";
import type { Artifact, Digest } from "@gooi/kernel/types";

export const RECORD = Object.freeze({
  id: "urn:gooi:attempt:record",
  version: 1,
});
export const JOURNAL_LIMITS = Object.freeze({ page: 128, recordBytes: 16_384 });

export interface AttemptCursor {
  readonly attempt: string;
  readonly position: number;
  readonly digest: Digest;
}
export type AttemptEntry =
  | { readonly kind: "opened"; readonly request: ArtifactRef }
  | { readonly kind: "event"; readonly event: ArtifactRef };
export interface AttemptRecord extends Artifact {
  readonly value: Artifact["value"] & {
    readonly attempt: string;
    readonly position: number;
    readonly previous: Digest | null;
    readonly entry: AttemptEntry;
  };
}
export interface BeginInput {
  readonly attempt: string;
  readonly request: ArtifactRef;
}
export interface AppendInput {
  readonly after: AttemptCursor;
  readonly event: ArtifactRef;
}
export interface ReadInput {
  readonly attempt: string;
  readonly after?: AttemptCursor;
  readonly through?: AttemptCursor;
  readonly limit?: number;
}
export interface AttemptPage {
  readonly head: AttemptCursor;
  readonly records: readonly AttemptRecord[];
  /** Carry this complete query forward to preserve the first page's head. */
  readonly next: ReadInput | null;
}
export type BeginAttempt = (
  input: unknown,
) => Promise<{ readonly created: boolean; readonly cursor: AttemptCursor }>;
export type AppendAttemptEvent = (
  input: unknown,
) => Promise<{ readonly appended: boolean; readonly cursor: AttemptCursor }>;
export type ReadAttempt = (input: unknown) => Promise<AttemptPage>;

/** Commit the first canonical record iff this ID is absent. Null means committed;
 * otherwise return the existing first record unchanged. Errors may follow commit. */
export interface AttemptCreator {
  createIfAbsent(attempt: string, text: string): Promise<string | null>;
}
export type AppendCommit =
  | { readonly kind: "appended" }
  | { readonly kind: "existing"; readonly text: string }
  | { readonly kind: "conflict" };
/** Atomically inspect the next slot before comparing the current head. Return
 * existing text for an occupied slot (even after later appends); never replace it.
 * A new slot requires the exact current head. Errors may follow commit. */
export interface AttemptAppender {
  appendIfHead(after: AttemptCursor, text: string): Promise<AppendCommit>;
}
export interface AttemptSource {
  /** Read one consistent snapshot. through=null chooses the current head;
   * after=-1 starts before the opening record. Include the after-position anchor. */
  read(
    attempt: string,
    after: number,
    through: number | null,
    limit: number,
  ): Promise<{
    readonly head: string | null;
    readonly anchor: string | null;
    readonly records: readonly string[];
  }>;
}
export class AttemptJournalError extends Error {
  override readonly name = "AttemptJournalError";
  constructor(
    readonly code: "conflict" | "not-found" | "cursor-mismatch" | "integrity",
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}
