import { artifact, readArtifact } from "@gooi/kernel/evidence";
import type { Artifact, Contract } from "@gooi/kernel/types";
import { NATIVE, USE, readNative, type NativeArtifact } from "@gooi/sequence";
import { contractKey } from "./route";

export const COMPILER = { id: "urn:gooi:builder:compiler", version: 1 };
export type Compiler = { native: NativeArtifact; runtimeOutput?: Contract };

export function readCompilerManifest(raw: Artifact): Compiler {
  if (contractKey(raw.contract) === contractKey(NATIVE))
    return { native: readNative(raw) };
  if (contractKey(raw.contract) !== contractKey(COMPILER))
    throw new Error("Expected a compiler manifest");
  const value = raw.value;
  if (
    !value ||
    typeof value !== "object" ||
    !("native" in value) ||
    !("runtimeOutput" in value) ||
    Object.keys(value).length !== 2
  )
    throw new Error(
      "Expected native and runtimeOutput in the compiler manifest",
    );
  const native = readNative(value.native);
  const output = contractKey(native.value.operation.output);
  if (output !== contractKey(USE) && output !== contractKey(NATIVE))
    throw new Error(
      "Only a compiler emitting a callable stage can declare a runtime output",
    );
  const runtimeOutput = readArtifact({
    contract: value.runtimeOutput,
    value: null,
  }).contract;
  return { native, runtimeOutput };
}

export function compilerManifest(
  native: NativeArtifact,
  runtimeOutput: Contract,
) {
  const manifest = artifact(COMPILER, { native, runtimeOutput });
  readCompilerManifest(manifest);
  return manifest;
}
