import { edge } from "@gooi/exchange";
import { artifact } from "@gooi/kernel/evidence";
import { digest } from "@gooi/kernel/value";
import type { Contribution } from "@gooi/sequence-builder/installation";

const text = { id: "urn:test:text", version: 1 };
export function provider(revision: number) {
  function build(version: number) {
    return {
      ref: { build: digest(["echo", version]), entry: "echo" },
      implementation: edge(
        {
          operation: { input: text, output: text },
          inputSchema: { type: "string" },
          claim: text,
          scope: "Echo a value",
        },
        ({ value }) => version + "/" + value,
      ),
    };
  }
  return {
    runtime: () => (revision === 1 ? [build(1)] : [build(1), build(revision)]),
    async definitions({ put }) {
      return { selection: await put(artifact(text, "v" + revision)) };
    },
  } satisfies Contribution;
}
