import { artifact } from "@gooi/kernel/evidence";
import {
  configure,
  object,
  readInput,
  readSetting,
  readStep,
  reference,
  sequence,
} from "../src/index.js";
import { ACK, FORMAT_INPUT, REQUEST_DATA, manifests } from "./native.js";

/** Authoring constructs data. No executable closures are saved in this bundle. */
export function exampleBundle() {
  const definition = sequence({
    operation: { input: REQUEST_DATA, output: ACK },
    settingsSchema: {
      type: "object",
      properties: { recipient: { type: "string", minLength: 1 } },
      required: ["recipient"],
      additionalProperties: false,
    },
    requires: { formatter: { input: FORMAT_INPUT, output: ACK } },
    steps: [
      {
        id: "normalize",
        target: { ref: reference(manifests.normalize!) },
        input: readInput(),
      },
      {
        id: "prepare",
        target: { requirement: "formatter" },
        input: object({
          request: readStep("normalize"),
          recipient: readSetting("recipient"),
        }),
      },
    ],
  });
  const dispatch = configure({
    definition: reference(definition),
    settings: { recipient: "dispatch" },
    bindings: { formatter: reference(manifests.standard!) },
  });
  const maintenance = configure({
    ...dispatch.value,
    settings: { recipient: "maintenance" },
  });
  const friendly = configure({
    ...dispatch.value,
    bindings: { formatter: reference(manifests.friendly!) },
  });
  const outer = sequence({
    operation: definition.value.operation,
    settingsSchema: { type: "object", additionalProperties: false },
    requires: {},
    steps: [
      {
        id: "acknowledge",
        target: { ref: reference(maintenance) },
        input: readInput(),
      },
    ],
  });
  const nested = configure({
    definition: reference(outer),
    settings: {},
    bindings: {},
  });
  return {
    artifacts: [
      ...Object.values(manifests),
      definition,
      dispatch,
      maintenance,
      friendly,
      outer,
      nested,
    ],
    uses: { dispatch, maintenance, friendly, nested },
    input: artifact(REQUEST_DATA, {
      description: "  Repair the lobby light  ",
    }),
  };
}
