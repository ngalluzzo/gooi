import {
  readArtifactRef,
  type ArtifactRef,
  type GetArtifact,
  type PutArtifact,
} from "@gooi/artifacts";
import { artifactId } from "@gooi/kernel/evidence";
import type { Contract, Value } from "@gooi/kernel/types";
import { canonical } from "@gooi/kernel/value";

export interface Heads {
  readonly draft: ArtifactRef | null;
  readonly published: ArtifactRef | null;
  readonly review: ArtifactRef | null;
}
export const emptyHeads: Heads = Object.freeze({
  draft: null,
  published: null,
  review: null,
});
export interface HeadStore {
  read(app: string): Promise<Heads>;
  compareAndSwap(app: string, expected: Heads, next: Heads): Promise<boolean>;
}
export interface Store {
  readonly get: GetArtifact;
  readonly put: PutArtifact;
  readonly heads: HeadStore;
}
export class AuthoringConflict extends Error {
  override readonly name = "AuthoringConflict";
  constructor() {
    super("The app changed. Read its current draft and review again.");
  }
}

export function name(value: unknown): asserts value is string {
  if (typeof value !== "string" || !value.trim())
    throw new Error("Expected a nonblank name");
}

export function record(
  value: Value,
  required?: readonly string[],
  optional: readonly string[] = [],
) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected a record");
  if (
    required &&
    (required.some((k) => !Object.hasOwn(value, k)) ||
      Object.keys(value).some(
        (k) => !required.includes(k) && !optional.includes(k),
      ))
  )
    throw new Error("Expected fields " + required.join(", "));
  return value as Readonly<Record<string, Value>>;
}

export function readRef(raw: unknown, contract: Contract) {
  const ref = readArtifactRef(raw);
  if (canonical(ref.contract) !== canonical(contract))
    throw new Error("Expected " + contract.id + " v" + contract.version);
  return ref;
}

export async function loadValue(
  get: GetArtifact,
  raw: unknown,
  contract: Contract,
) {
  const ref = readRef(raw, contract);
  const doc = await get(ref);
  if (
    artifactId(doc) !== ref.digest ||
    canonical(doc.contract) !== canonical(contract)
  )
    throw new Error("Artifact differs from the pinned revision: " + ref.digest);
  return doc.value;
}

export const RELEASE = Object.freeze({
  id: "urn:gooi:authoring:release",
  version: 1,
});
export interface Release {
  readonly draft: ArtifactRef;
  readonly entries: Readonly<Record<string, ArtifactRef>>;
}
export async function readRelease(get: GetArtifact, ref: ArtifactRef) {
  return (await loadValue(get, ref, RELEASE)) as unknown as Release;
}
export async function publishedResult(
  get: GetArtifact,
  release: ArtifactRef,
  key: string,
) {
  name(key);
  const { entries } = await readRelease(get, release);
  if (!Object.hasOwn(entries, key))
    throw new Error("Unknown published entry: " + key);
  return readArtifactRef(entries[key]);
}
