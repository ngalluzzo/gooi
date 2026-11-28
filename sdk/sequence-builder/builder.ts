import {
  readArtifactRef,
  type GetArtifact,
  type PutArtifact,
} from "@gooi/artifacts";
import { edge, invoke } from "@gooi/exchange";
import type { ResolveExecutable } from "@gooi/executables";
import { artifact, readOperation } from "@gooi/kernel/evidence";
import type { Artifact, Contract, Operation } from "@gooi/kernel/types";
import {
  NATIVE,
  USE,
  configure,
  readInput,
  readNative,
  readSequence,
  readStep,
  readUse,
  reference,
  sequence,
  type ExactRef,
} from "@gooi/sequence";
import { readCompilerManifest, type Compiler } from "./manifest";
import { chooseRoute, contractKey, type Stage } from "./route";

export const BUILD_REQUEST = { id: "urn:gooi:builder:request", version: 1 };
const MAX_COMPILER_CALLS = 128;

export function buildRequest(
  plan: ExactRef,
  compilers: readonly ExactRef[],
  runtime: Operation,
) {
  return artifact(BUILD_REQUEST, { plan, compilers, runtime });
}

type Host = { get: GetArtifact; put: PutArtifact; resolve: ResolveExecutable };

/** Follow the known runtime stages backwards, then find the build inputs their generators need. */
function eligibleCompilers(
  manifests: Compiler[],
  stages: Stage[],
  target: Contract,
) {
  const runtime = new Set([contractKey(target)]);
  let previous: number;
  do {
    previous = runtime.size;
    for (const { operation } of stages) {
      if (runtime.has(contractKey(operation.output)))
        runtime.add(contractKey(operation.input));
    }
  } while (runtime.size !== previous);

  const inputs = new Set<string>();
  const eligible = new Set<Compiler>();
  do {
    previous = inputs.size;
    for (const compiler of manifests) {
      const { operation } = compiler.native.value;
      const output = contractKey(operation.output);
      const callable =
        output === contractKey(NATIVE) || output === contractKey(USE);
      if (
        inputs.has(output) ||
        (callable &&
          (!compiler.runtimeOutput ||
            runtime.has(contractKey(compiler.runtimeOutput))))
      ) {
        eligible.add(compiler);
        inputs.add(contractKey(operation.input));
      }
    }
  } while (inputs.size !== previous);
  return [...eligible];
}

export function createBuilder({ get, put, resolve }: Host) {
  return edge(
    {
      operation: { input: BUILD_REQUEST, output: USE },
      inputSchema: {
        type: "object",
        required: ["plan", "compilers", "runtime"],
        additionalProperties: false,
        properties: {
          plan: { type: "object" },
          compilers: { type: "array", items: { type: "object" } },
          runtime: { type: "object" },
        },
      },
      claim: { id: "urn:gooi:builder:assembled", version: 1 },
      scope:
        "Selected a unique shortest path by exact contracts and published its configured use.",
    },
    async ({ value }) => {
      const request = value as unknown as {
        plan: ExactRef;
        compilers: ExactRef[];
        runtime: Operation;
      };
      const wanted = readOperation(request.runtime);
      const plan = readArtifactRef(request.plan);
      const manifests = new Map<string, Compiler>();
      const stages = new Map<string, Stage>();
      async function recordStage(ref: ExactRef, product: Artifact) {
        const existing = stages.get(ref.digest);
        if (existing) return existing;
        const kind = contractKey(ref.contract);
        let operation: Operation;
        if (kind === contractKey(NATIVE))
          operation = readNative(product).value.operation;
        else if (kind === contractKey(USE))
          operation = readSequence(await get(readUse(product).value.definition))
            .value.operation;
        else return;
        const stage = { ref, operation };
        stages.set(ref.digest, stage);
        return stage;
      }
      const supplied = new Set<string>();
      for (const ref of request.compilers.map(readArtifactRef)) {
        const kind = contractKey(ref.contract);
        const key = kind + ref.digest;
        if (supplied.has(key)) continue;
        supplied.add(key);
        const product = await get(ref);
        if (kind === contractKey(USE)) {
          await recordStage(ref, product);
        } else {
          const compiler = readCompilerManifest(product);
          const id = reference(compiler.native).digest;
          const previous = manifests.get(id);
          if (
            previous?.runtimeOutput &&
            compiler.runtimeOutput &&
            contractKey(previous.runtimeOutput) !==
              contractKey(compiler.runtimeOutput)
          )
            throw new Error(
              "Conflicting runtime outputs for compiler " +
                compiler.native.value.entry,
            );
          if (!previous || compiler.runtimeOutput) manifests.set(id, compiler);
        }
      }
      const seed = await get(plan);
      await recordStage(plan, seed);
      const queue = [{ input: seed, ran: new Set<Compiler>() }];
      const seen = new Set([plan.digest]);
      let calls = 0;
      async function compile(compiler: Compiler, input: Artifact) {
        if (++calls > MAX_COMPILER_CALLS)
          throw new Error("Compiler expansion limit exceeded");
        const { build, entry, operation } = compiler.native.value;
        const { implementation } = await resolve({ build, entry });
        if (
          contractKey(implementation.operation.input) !==
            contractKey(operation.input) ||
          contractKey(implementation.operation.output) !==
            contractKey(operation.output)
        )
          throw new Error(
            "Compiler signature differs from its manifest: " + entry,
          );
        const result = await invoke(implementation, input);
        if (result.claims.some((claim) => claim.verdict !== "passed"))
          throw new Error("Compiler returned a non-passing claim: " + entry);
        const product = result.artifact;
        const ref = reference(product);
        const stage = await recordStage(ref, product);
        if (
          compiler.runtimeOutput &&
          (!stage ||
            contractKey(stage.operation.output) !==
              contractKey(compiler.runtimeOutput))
        )
          throw new Error(
            "Emitted runtime output differs from compiler manifest: " + entry,
          );
        if (seen.has(ref.digest)) return;
        seen.add(ref.digest);
        await put(product);
        queue.push({ input: product, ran: new Set<Compiler>() });
      }

      // A generated stage can reveal a new required runtime input. Revisit reached build artifacts
      // when this enables more compilers, invoking each (compiler, artifact) pair only once.
      let activeCount = -1;
      while (true) {
        const eligible = eligibleCompilers(
          [...manifests.values()],
          [...stages.values()],
          wanted.output,
        );
        if (eligible.length === activeCount) break;
        activeCount = eligible.length;
        const byInput = Map.groupBy(eligible, (c) =>
          contractKey(c.native.value.operation.input),
        );
        for (const { input, ran } of queue) {
          for (const compiler of byInput.get(contractKey(input.contract)) ??
            []) {
            if (ran.has(compiler)) continue;
            ran.add(compiler);
            await compile(compiler, input);
          }
        }
      }
      const route = chooseRoute([...stages.values()], wanted);
      if (
        route.length === 1 &&
        contractKey(route[0].contract) === contractKey(USE)
      )
        return readUse(await get(route[0])).value;
      const definition = sequence({
        operation: wanted,
        settingsSchema: { type: "object", maxProperties: 0 },
        requires: {},
        steps: route.map((ref, i) => ({
          id: "step" + (i + 1),
          target: { ref },
          input: i === 0 ? readInput() : readStep("step" + i),
        })),
      });
      const use = configure({
        definition: await put(definition),
        settings: {},
        bindings: {},
      });
      await put(use);
      return use.value;
    },
  );
}
