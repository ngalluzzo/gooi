import type { Artifact, Contract, Digest } from "@gooi/kernel/types";

/** Structurally identical to the sequence language's exact references. */
export interface ArtifactRef {
  readonly contract: Contract;
  readonly digest: Digest;
}

/** Storage access sufficient to construct getArtifact. Null means absent. */
export interface ArtifactSource {
  read(digest: Digest): Promise<string | null>;
}

/** Storage access sufficient to construct putArtifact. This operation must be
 * atomic and must never replace an existing entry. Return null after a committed
 * insertion, or return the existing text unchanged. An error may follow a commit.
 * Text is the kernel's canonical JSON encoding of the artifact envelope. */
export interface ArtifactSink {
  putIfAbsent(digest: Digest, text: string): Promise<string | null>;
}

export type PutArtifact = (artifact: unknown) => Promise<ArtifactRef>;
export type GetArtifact = (ref: unknown) => Promise<Artifact>;

export class ArtifactStoreError extends Error {
  override readonly name = "ArtifactStoreError";
  constructor(
    readonly code: "not-found" | "integrity",
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}
