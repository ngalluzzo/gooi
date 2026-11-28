import { invoke, type Implementation } from "@gooi/exchange";
import { artifactId, readArtifact } from "@gooi/kernel/evidence";
import {
  createInterpreter,
  readUse,
  request,
  type Receipt,
} from "../src/index.js";
import { build, installed } from "./native.js";

const file = new URL("./acknowledgement.json", import.meta.url);
if (Bun.argv.includes("--save")) {
  const { exampleBundle } = await import("./definition.js");
  await Bun.write(file, `${JSON.stringify(exampleBundle(), null, 2)}\n`);
} else {
  const bundle = await Bun.file(file).json();
  const artifacts = new Map<string, unknown>(
    bundle.artifacts.map((raw: unknown) => {
      const a = readArtifact(raw);
      return [artifactId(a), a];
    }),
  );
  const interpreter = createInterpreter({
    artifact: (ref) => artifacts.get(ref.digest),
    native: ({ value }) => {
      if (value.build !== build || !Object.hasOwn(installed, value.entry))
        throw new Error("This exact native build and entry are not installed");
      return (installed as Record<string, Implementation>)[value.entry]!;
    },
  });
  const summaries: Record<string, unknown> = {};
  for (const [name, rawUse] of Object.entries(bundle.uses)) {
    const result = await invoke(
      interpreter,
      request(readUse(rawUse).value, readArtifact(bundle.input)),
    );
    const receipt = result.artifact.value as unknown as Receipt;
    summaries[name] = {
      status: receipt.status,
      output: receipt.output?.value,
      issue: receipt.issue,
    };
  }
  console.log(JSON.stringify(summaries, null, 2));
}
