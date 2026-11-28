# @gooi/host

The Host is a composition of existing capabilities with a small public interface.
It assembles recorded execution and exposes artifact access and attempt reading.
The implementation contains no storage adapter, catalog installation, language
interpreter, domain policy, or resource lifecycle.

```ts
import { createHost } from "@gooi/host";

const host = createHost({
  putArtifact,
  getArtifact,
  resolveExecutable,
  beginAttempt,
  appendAttemptEvent,
  readAttempt,
});
```

All six requirements are already constructed capabilities. Bootstrap chooses
their resource scopes and implementations. Construction captures their methods,
preserves method receivers, and performs no I/O or invocation.

## Required and provided interfaces

| Required capability  | Used by                                          | Exported? |
| -------------------- | ------------------------------------------------ | --------- |
| `putArtifact`        | Caller publication and runner evidence recording | Yes       |
| `getArtifact`        | Caller retrieval and runner preparation          | Yes       |
| `resolveExecutable`  | Runner preparation                               | No        |
| `beginAttempt`       | Runner opening                                   | No        |
| `appendAttemptEvent` | Runner observations                              | No        |
| `readAttempt`        | Caller inspection                                | Yes       |

The fourth exported capability, `runAttempt`, is built by the existing
`createRunAttempt`. The Host's frozen interface is:

```ts
interface Host {
  readonly putArtifact: PutArtifact;
  readonly getArtifact: GetArtifact;
  readonly runAttempt: RunAttempt;
  readonly readAttempt: ReadAttempt;
}
```

Callers receive recorded execution without receiving raw executable handles or
journal writing methods. The underlying capability packages remain independently
usable by bootstrap and other authorized consumers. Hiding these methods is API
authority scoping, not an isolation boundary against untrusted JavaScript.

`HostRequirements` is the explicit required interface; `Host` is the provided
interface. This is an ordinary TypeScript composition. It is not a serialized
sequence definition. The sequence language's current stop-on-nonpassing-claims
semantics cannot express the runner's obligation to preserve every returned
result and its recording failures.

## Use it

```ts
import { attemptRequest } from "@gooi/attempts/run";

const input = await host.putArtifact(inputArtifact);
const request = await host.putArtifact(attemptRequest({ executor, input }));
const outcome = await host.runAttempt({ attempt: "attempt-42", request });
const history = await host.readAttempt({ attempt: "attempt-42" });
```

The request pins the root executable's `{ build, entry }` and exact input artifact.
An interpreter is an ordinary installed executable at this boundary. Its input
may describe a configured composition; interpreting that input remains the
interpreter's responsibility.

The Host preserves the runner's `existing`, `result`, and `error` outcomes. It
does not promote a returned result to business success, discard non-passing
claims, or wrap `AttemptRecordingError`. Its original observation, cause, last
acknowledged cursor, and any stored result reference remain accessible. Existing
attempts never automatically resume. See [attempts](../attempts/README.md) for
the complete uncertainty and recording guarantees.

## Participate in another composition

Pass the specific exported capabilities a consumer requires:

```ts
await publishProgram({ putArtifact: host.putArtifact });
await inspectAttempt(
  {
    getArtifact: host.getArtifact,
    readAttempt: host.readAttempt,
  },
  "attempt-42",
);
```

These consumers require no database, installed catalog, or concrete Host type.
Construct the actual narrow object: a TypeScript `Pick<Host, ...>` annotation on
the full host object does not remove its other runtime methods.

An independent executable can likewise bind `host.putArtifact` as its publication
dependency and run in a different Host. Tests demonstrate this: the second Host
journals a native operation that publishes into the first Host's artifact store.
The contribution receives only publication authority; the stores and journals
remain independently scoped. Publishing an artifact does not itself create an
execution attempt in the destination Host.

## What bootstrap owns

Bootstrap opens and closes resources, constructs artifact/journal capabilities,
authenticates and loads installed code, binds its dependencies, and supplies the
root executable resolver. It must choose coherent storage scopes: the reader must
be able to read published artifacts and the matching attempt journal.

For a sequence interpreter, bootstrap gives it an artifact reader and a scoped
native resolver. It then installs the bound interpreter in the root catalog. The
native catalog and root catalog can differ; the Host does not infer dependencies
or install anything from stored manifests. No circular Host reference is needed.

The Host does not choose paths, tenant boundaries, credentials, build verification,
acceptance policy, retries, schedules, request IDs, timestamps, or cleanup. Code
references do not identify bound resource state. Store atomicity, durability, and
executable identity guarantees remain those of the supplied capabilities.

## Complete example

From the workspace root:

```sh
bun run --cwd core/host example
bun run --cwd core/host typecheck
bun run --cwd core/host test
```

- [program.ts](examples/program.ts) authors and publishes a configurable greeting
  with TEXT → TEXT interface, then uses it inside another sequence. Its only
  capability dependency is `putArtifact`.
- [bootstrap.ts](examples/bootstrap.ts) owns SQLite connections, native operations,
  the sequence adapter, separate native/root catalogs, and cleanup.
- [inspect.ts](examples/inspect.ts) reads recorded observations using only artifact
  and journal readers.
- [local.ts](examples/local.ts) drives those consumers manually. Its default demo
  prints `Hello, Maya`, refuses a repeated attempt, closes execution resources,
  and reads the durable history through read-only connections.

For separate publishing, execution, and inspection processes:

```sh
bun core/host/examples/local.ts publish ./host.sqlite > request.json
bun core/host/examples/local.ts run ./host.sqlite hello-1 < request.json
bun core/host/examples/local.ts read ./host.sqlite hello-1
```

The default demo removes its temporary database; explicit database paths persist.
The example's build digests are demo labels, not authenticated deployed-build
identities. The runner and journal retain their documented limits, including no
automatic recovery of interrupted effects or per-step crash recovery.
