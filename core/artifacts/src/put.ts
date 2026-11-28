import { artifactId, readArtifact } from "@gooi/kernel/evidence";
import { canonical } from "@gooi/kernel/value";
import {
  ArtifactStoreError,
  type ArtifactSink,
  type PutArtifact,
} from "./types.js";

/** Own the input, then publish it using only atomic insert-if-absent authority. */
export function createPutArtifact(sink: ArtifactSink): PutArtifact {
  const insert = sink.putIfAbsent.bind(sink);
  return async function putArtifact(raw: unknown) {
    const a = readArtifact(raw);
    const ref = Object.freeze({ contract: a.contract, digest: artifactId(a) });
    const text = canonical(a);
    const existing = await insert(ref.digest, text);
    if (existing !== null && existing !== text)
      throw new ArtifactStoreError(
        "integrity",
        `Different stored content exists at ${ref.digest}`,
      );
    return ref;
  };
}
