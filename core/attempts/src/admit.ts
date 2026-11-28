import { KernelError } from "@gooi/kernel/errors";
import { snapshot } from "@gooi/kernel/value";
import type { Value } from "@gooi/kernel/types";

export function ensure(condition: unknown, message: string): asserts condition {
  if (!condition) throw new KernelError("invalid-envelope", message);
}
export function fields(
  raw: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): Record<string, Value> {
  const value = snapshot(raw);
  ensure(
    value !== null && typeof value === "object" && !Array.isArray(value),
    "Expected a record",
  );
  ensure(
    required.every((key) => Object.hasOwn(value, key)) &&
      Object.keys(value).every(
        (key) => required.includes(key) || optional.includes(key),
      ),
    `Expected fields: ${required.join(", ")}`,
  );
  return value as Record<string, Value>;
}
export function readAttemptId(raw: unknown): string {
  const value = snapshot(raw);
  ensure(
    typeof value === "string" && value.trim().length > 0 && value.length <= 256,
    "Attempt IDs must be nonblank strings of at most 256 UTF-16 code units",
  );
  return value;
}
export function position(value: unknown): asserts value is number {
  ensure(
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0,
    "Expected a nonnegative safe position",
  );
}
