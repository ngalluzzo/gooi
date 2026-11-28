import { captureExecutable } from "./capture.js";
import { readExecutableRef } from "./reference.js";
import {
  ExecutableError,
  type ExecutableSource,
  type ResolveExecutable,
} from "./types.js";

/** Resolve exactly one installed entry through supplied lookup authority.
 * No operation execution, imports, fallback selection, retries, or caching. */
export function createResolveExecutable(
  source: ExecutableSource,
): ResolveExecutable {
  const lookup = source.lookup.bind(source);
  return async function resolveExecutable(raw: unknown) {
    const ref = readExecutableRef(raw);
    const found = await lookup(ref);
    if (found === null)
      throw new ExecutableError(
        "unavailable",
        `Executable ${ref.build} entry ${JSON.stringify(ref.entry)} is unavailable`,
      );
    return captureExecutable(found, ref);
  };
}
