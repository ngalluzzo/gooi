import { captureExecutable } from "./capture.js";
import { readExecutableRef, referenceKey } from "./reference.js";
import {
  ExecutableError,
  type ExecutableRef,
  type ExecutableSource,
  type ResolvedExecutable,
} from "./types.js";

/** Build a private immutable lookup table from trusted, already bound code.
 * Duplicate identities are refused even when their implementations are equal. */
export function createInstalledCatalog(
  registrations: readonly ResolvedExecutable[],
): ExecutableSource {
  const entries = new Map<string, ResolvedExecutable>();
  for (const raw of registrations) {
    const entry = captureExecutable(raw);
    const key = referenceKey(entry.ref);
    if (entries.has(key))
      throw new ExecutableError(
        "duplicate-registration",
        `Executable ${entry.ref.build} entry ${JSON.stringify(entry.ref.entry)} is registered more than once`,
      );
    entries.set(key, entry);
  }
  return Object.freeze({
    async lookup(raw: ExecutableRef) {
      return entries.get(referenceKey(readExecutableRef(raw))) ?? null;
    },
  });
}
