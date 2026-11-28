import { KernelError } from "@gooi/kernel/errors";
import type { Value } from "@gooi/kernel/types";
import { snapshot } from "@gooi/kernel/value";
import type { ExecutableRef } from "./types.js";

/** Own portable input before consulting installed code. Entry names are literal
 * keys, never paths to load, expressions to evaluate, or names to normalize. */
export function readExecutableRef(raw: unknown): ExecutableRef {
  const v = snapshot(raw);
  if (
    v === null ||
    typeof v !== "object" ||
    Array.isArray(v) ||
    Object.keys(v).length !== 2 ||
    !Object.hasOwn(v, "build") ||
    !Object.hasOwn(v, "entry")
  )
    throw new KernelError(
      "invalid-envelope",
      "An executable reference requires exactly build and entry",
    );
  const record = v as Record<string, Value>;
  if (
    typeof record.build !== "string" ||
    !/^sha256:[a-f0-9]{64}$/u.test(record.build)
  )
    throw new KernelError(
      "invalid-envelope",
      "An executable reference requires a SHA-256 build digest",
    );
  if (
    typeof record.entry !== "string" ||
    record.entry.trim().length === 0 ||
    record.entry.length > 1024
  )
    throw new KernelError(
      "invalid-envelope",
      "An executable entry must be a nonempty name of at most 1024 characters",
    );
  return v as unknown as ExecutableRef;
}

export const sameRef = (a: ExecutableRef, b: ExecutableRef) =>
  a.build === b.build && a.entry === b.entry;

// The validated build has fixed length and contains no slash. Entries are never
// split or interpreted, so arbitrary literal entry names cannot collide.
export const referenceKey = (ref: ExecutableRef) => `${ref.build}/${ref.entry}`;
