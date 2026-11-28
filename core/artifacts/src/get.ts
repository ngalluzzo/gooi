import { artifactId, readArtifact } from "@gooi/kernel/evidence";
import { canonical, VALUE_LIMITS } from "@gooi/kernel/value";
import type { Artifact } from "@gooi/kernel/types";
import { readArtifactRef } from "./reference.js";
import {
  ArtifactStoreError,
  type ArtifactSource,
  type GetArtifact,
} from "./types.js";

const utf8 = new TextEncoder();

/** Own the reference, then verify the stored envelope and its exact identity. */
export function createGetArtifact(source: ArtifactSource): GetArtifact {
  const read = source.read.bind(source);
  return async function getArtifact(raw: unknown) {
    const ref = readArtifactRef(raw);
    const text = await read(ref.digest);
    if (text === null)
      throw new ArtifactStoreError(
        "not-found",
        `Artifact ${ref.digest} was not found`,
      );
    let a: Artifact;
    try {
      // Bound decoding before JSON.parse. Canonical round-tripping also rejects
      // duplicate JSON names, which JSON.parse alone would silently discard.
      if (
        typeof text !== "string" ||
        text.length > VALUE_LIMITS.bytes ||
        utf8.encode(text).length > VALUE_LIMITS.bytes
      )
        throw new Error(
          "Stored text exceeds the artifact byte limit or is not text",
        );
      a = readArtifact(JSON.parse(text));
      if (canonical(a) !== text)
        throw new Error("Stored text is not a canonical artifact envelope");
    } catch (cause) {
      throw new ArtifactStoreError(
        "integrity",
        `Invalid stored artifact at ${ref.digest}`,
        { cause },
      );
    }
    if (
      a.contract.id !== ref.contract.id ||
      a.contract.version !== ref.contract.version ||
      artifactId(a) !== ref.digest
    )
      throw new ArtifactStoreError(
        "integrity",
        `Stored artifact differs from the requested reference ${ref.digest}`,
      );
    return a;
  };
}
