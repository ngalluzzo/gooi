import type { Value } from "@gooi/kernel/types";
import { ensure } from "./read.js";
import type { Binding } from "./types.js";

export function evaluate(
  binding: Binding,
  input: Value,
  settings: Readonly<Record<string, Value>>,
  outputs: ReadonlyMap<string, Value>,
): Value {
  if (binding.kind === "literal") return binding.value;
  if (binding.kind === "object")
    return Object.fromEntries(
      Object.entries(binding.fields).map(([key, child]) => [
        key,
        evaluate(child, input, settings, outputs),
      ]),
    );
  let value =
    binding.from === "step"
      ? outputs.get(binding.step)
      : binding.from === "input"
        ? input
        : settings;
  for (const part of binding.path) {
    ensure(
      value !== null &&
        typeof value === "object" &&
        Object.hasOwn(value, part) &&
        (!Array.isArray(value) || /^(0|[1-9][0-9]*)$/u.test(part)),
      "missing-value",
      `Cannot read member ${JSON.stringify(part)} from ${binding.from}`,
    );
    value = (value as Record<string, Value>)[part];
  }
  ensure(value !== undefined, "missing-value", "Binding source is unavailable");
  return value;
}
