import {
  EXAMPLE_CHECK,
  EXAMPLE_VERDICT,
  OUTPUT_COMPARISON,
  type ExampleCheckInput,
  type OutputComparisonInput,
} from "@gooi/authoring";
import { edge } from "@gooi/exchange";
import {
  localExecutable,
  type Contribution,
} from "@gooi/sequence-builder/installation";

const report = { id: "urn:test:text-comparison", version: 1 };

export const contribution: Contribution = {
  async compilers({ get }) {
    const check = edge(
      {
        operation: { input: EXAMPLE_CHECK, output: EXAMPLE_VERDICT },
        claim: EXAMPLE_VERDICT,
        scope:
          "Check text ignoring case, or match the expected diagnostic name.",
      },
      async ({ value }) => {
        const { expect, output, diagnostic } =
          value as unknown as ExampleCheckInput;
        const expected = (await get(expect)).value;
        if (diagnostic)
          return {
            passed: expected === diagnostic.name,
            reason: diagnostic.name,
          };
        const actual = (await get(output)).value;
        return {
          passed:
            String(actual).toLowerCase() === String(expected).toLowerCase(),
          actual,
        };
      },
    );
    const compare = edge(
      {
        operation: { input: OUTPUT_COMPARISON, output: report },
        claim: report,
        scope: "Report the old and proposed text.",
      },
      async ({ value }) => {
        const { before, after } = value as unknown as OutputComparisonInput;
        return {
          previous: before && (await get(before)).value,
          proposed: (await get(after)).value,
        };
      },
    );
    return Promise.all(
      Object.entries({ check, compare }).map(([name, implementation]) =>
        localExecutable(name, implementation, new URL(import.meta.url)),
      ),
    );
  },
};
