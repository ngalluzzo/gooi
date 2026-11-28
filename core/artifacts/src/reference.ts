import { readArtifact } from "@gooi/kernel/evidence";
import { KernelError } from "@gooi/kernel/errors";
import { snapshot } from "@gooi/kernel/value";
import type { Value } from "@gooi/kernel/types";
import type { ArtifactRef } from "./types.js";

/** Admit and own a reference before any storage access. */
export function readArtifactRef(raw: unknown): ArtifactRef {
  const v = snapshot(raw);
  if (
    v === null ||
    typeof v !== "object" ||
    Array.isArray(v) ||
    Object.keys(v).length !== 2 ||
    !Object.hasOwn(v, "contract") ||
    !Object.hasOwn(v, "digest")
  )
    throw new KernelError(
      "invalid-envelope",
      "An artifact reference requires exactly contract and digest",
    );
  const record = v as Record<string, Value>;
  readArtifact({ contract: record.contract, value: null });
  if (
    typeof record.digest !== "string" ||
    !/^sha256:[a-f0-9]{64}$/u.test(record.digest)
  )
    throw new KernelError(
      "invalid-envelope",
      "An artifact reference requires a SHA-256 digest",
    );
  return v as unknown as ArtifactRef;
}
