import { readContract, readOperation } from "@gooi/kernel/evidence";
import type { Contract, Operation, Value } from "@gooi/kernel/types";
import { snapshot } from "@gooi/kernel/value";

type MaybePromise<T> = T | PromiseLike<T>;

/** The same endpoint shape works for a dialect or an ordinary result contract. */
export interface TypedContract<T> {
  readonly contract: Contract;
  readonly read: (input: unknown) => MaybePromise<T>;
  /** Encode a native result when its stored representation differs. */
  readonly write?: (value: T) => unknown;
}

export class DialectReadError extends Error {
  override readonly name = "DialectReadError";

  constructor(
    readonly contract: Contract,
    cause: unknown,
  ) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`Cannot read ${contract.id} v${contract.version}: ${detail}`, {
      cause,
    });
  }
}

type ReadResult<T> = T extends PromiseLike<unknown> ? Promise<Awaited<T>> : T;

// Preserve a synchronous reader's call site, and attach the same diagnostic
// to rejections from asynchronous readers (including foreign thenables).
function checkedRead<T>(contract: Contract, read: () => T): ReadResult<T>;
function checkedRead(contract: Contract, read: () => unknown): unknown {
  try {
    const value = read();
    if (
      value !== null &&
      (typeof value === "object" || typeof value === "function") &&
      "then" in value &&
      typeof value.then === "function"
    ) {
      return Promise.resolve(value).catch((cause) => {
        throw new DialectReadError(contract, cause);
      });
    }
    return value;
  } catch (cause) {
    throw new DialectReadError(contract, cause);
  }
}

export function dialect<T>({
  id,
  version = 1,
  read,
  write,
}: {
  readonly id: string;
  readonly version?: number;
  readonly read: (input: unknown) => T;
  readonly write?: (value: NoInfer<Awaited<T>>) => unknown;
}) {
  const contract = readContract({ id, version });
  if (
    typeof read !== "function" ||
    (write !== undefined && typeof write !== "function")
  ) {
    throw new TypeError("Expected a dialect reader and an optional writer");
  }
  return Object.freeze({
    contract,
    read: (input: unknown) => checkedRead(contract, () => read(input)),
    ...(write === undefined ? {} : { write }),
  });
}

/** The artifact-facing side of a callable operation. */
export interface ArtifactOperation {
  readonly id: string;
  readonly signature: Operation;
  runValue(input: unknown): Promise<Value>;
}

export function operation<
  Input,
  Output,
  Result extends MaybePromise<NoInfer<Output>>,
>(
  {
    id,
    from,
    to,
  }: {
    readonly id: string;
    readonly from: TypedContract<Input>;
    readonly to: TypedContract<Output>;
  },
  apply: (input: NoInfer<Input>) => Result,
): ((input: Input) => Result) & ArtifactOperation {
  const signature = readOperation({
    input: from.contract,
    output: to.contract,
  });
  const readInput = from.read;
  const readOutput = to.read;
  const writeOutput = to.write;
  const adapter: ArtifactOperation = {
    id,
    signature,
    async runValue(raw) {
      const pending: MaybePromise<Output> = apply(await readInput(raw));
      const result = await pending;
      const encoded = snapshot(
        writeOutput ? await writeOutput(result) : result,
      );
      await readOutput(encoded);
      return encoded;
    },
  };
  // Wrap instead of adding registration metadata to the author's own function.
  return Object.freeze(Object.assign((input: Input) => apply(input), adapter));
}
