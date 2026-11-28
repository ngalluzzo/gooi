import { edge } from "@gooi/exchange";
import { digest } from "@gooi/kernel/value";
import type { Value } from "@gooi/kernel/types";
import { native } from "../src/index.js";

export const REQUEST_DATA = { id: "urn:example:request", version: 1 };
export const NORMALIZED = { id: "urn:example:normalized-request", version: 1 };
export const FORMAT_INPUT = {
  id: "urn:example:acknowledgement-input",
  version: 1,
};
export const ACK = { id: "urn:example:acknowledgement", version: 1 };
const CLAIM = { id: "urn:example:applied", version: 1 };

// This demo pins the installed module's source. A production host pins its full
// deployed build, including dependencies, and enforces its own authorization.
export const build = digest(await Bun.file(import.meta.path).text());
const requestSchema: Value = {
  type: "object",
  properties: { description: { type: "string" } },
  required: ["description"],
  additionalProperties: false,
};
const formatter = (friendly: boolean) =>
  edge(
    {
      operation: { input: FORMAT_INPUT, output: ACK },
      claim: CLAIM,
      scope: "Prepared an acknowledgement",
      inputSchema: {
        type: "object",
        required: ["request", "recipient"],
        additionalProperties: false,
        properties: {
          request: requestSchema,
          recipient: { type: "string", minLength: 1 },
        },
      },
    },
    ({ value }) => {
      const { request, recipient } = value as {
        request: { description: string };
        recipient: string;
      };
      return {
        recipient,
        message: `${friendly ? "Thanks! " : ""}Received: ${request.description}`,
      };
    },
  );

export const installed = {
  normalize: edge(
    {
      operation: { input: REQUEST_DATA, output: NORMALIZED },
      inputSchema: requestSchema,
      claim: CLAIM,
      scope: "Trimmed request whitespace",
    },
    ({ value }) => ({
      description: (value as { description: string }).description.trim(),
    }),
  ),
  standard: formatter(false),
  friendly: formatter(true),
};
export const manifests = Object.fromEntries(
  Object.entries(installed).map(([entry, implementation]) => [
    entry,
    native({ operation: implementation.operation, build, entry }),
  ]),
);
