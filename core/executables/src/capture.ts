import type { Implementation } from "@gooi/exchange";
import { readOperation } from "@gooi/kernel/evidence";
import { snapshot } from "@gooi/kernel/value";
import { readExecutableRef, sameRef } from "./reference.js";
import {
  ExecutableError,
  type ExecutableRef,
  type ResolvedExecutable,
} from "./types.js";

/** Registrations contain trusted live code; only their metadata is JSON data.
 * Capturing preserves the original method receiver, not the immutability of its
 * state. Installed code and native getters remain part of the trusted boundary. */
export function captureExecutable(
  raw: unknown,
  expected?: ExecutableRef,
): ResolvedExecutable {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw))
    throw new ExecutableError(
      "invalid-registration",
      "Expected an executable registration",
    );
  const registration = raw as Record<string, unknown>;
  let ref: ExecutableRef;
  try {
    ref = readExecutableRef(registration.ref);
  } catch (cause) {
    throw new ExecutableError(
      "invalid-registration",
      "The installed registration has an invalid executable reference",
      { cause },
    );
  }
  // Check identity before inspecting any implementation supplied by the source.
  if (expected && !sameRef(ref, expected))
    throw new ExecutableError(
      "identity-mismatch",
      "The source returned a different executable reference",
    );
  try {
    const candidate = registration.implementation;
    if (
      candidate === null ||
      typeof candidate !== "object" ||
      Array.isArray(candidate)
    )
      throw new TypeError("Expected an implementation object");
    const source = candidate as Implementation;
    const operation = readOperation(source.operation);
    const schema = source.inputSchema;
    const inputSchema = schema === undefined ? undefined : snapshot(schema);
    if (
      inputSchema !== undefined &&
      (inputSchema === null ||
        typeof inputSchema !== "object" ||
        Array.isArray(inputSchema))
    )
      throw new TypeError("An input schema must be a JSON Schema object");
    const run = source.run;
    if (typeof run !== "function")
      throw new TypeError("The implementation must have a callable run method");
    const implementation: Implementation = Object.freeze({
      operation,
      ...(inputSchema === undefined ? {} : { inputSchema }),
      run: run.bind(source),
    });
    return Object.freeze({ ref, implementation });
  } catch (cause) {
    throw new ExecutableError(
      "invalid-implementation",
      "The installed implementation has invalid metadata or no callable run method",
      { cause },
    );
  }
}
