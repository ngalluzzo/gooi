# @gooi/artifacts

Two independently usable capabilities: preserve an artifact and retrieve an exact
artifact. Their only runtime dependency is the kernel. They do not interpret
domain values, validate language semantics, discover dependencies, or execute code.

```ts
import { artifact } from "@gooi/kernel/evidence";
import { createPutArtifact, createGetArtifact } from "@gooi/artifacts";
import { openSqliteArtifactStore } from "@gooi/artifacts/sqlite";

const storage = openSqliteArtifactStore("./artifacts.sqlite");
const putArtifact = createPutArtifact(storage.sink);
const getArtifact = createGetArtifact(storage.source);

try {
  const ref = await putArtifact(
    artifact(
      { id: "urn:example:message", version: 1 },
      { text: "Available to the next program" },
    ),
  );
  const restored = await getArtifact(ref);
} finally {
  storage.close();
}
```

## Capability boundaries

| Capability                                  | Input → output                                      | Required authority      | Guarantee                                                                                          |
| ------------------------------------------- | --------------------------------------------------- | ----------------------- | -------------------------------------------------------------------------------------------------- |
| `createPutArtifact(sink)` → `putArtifact`   | Decoded artifact → immutable `{ contract, digest }` | Atomic insert-if-absent | Admits and owns input before I/O; writes canonical content; refuses conflicting existing content   |
| `createGetArtifact(source)` → `getArtifact` | Decoded exact reference → immutable artifact        | Read by digest          | Admits and owns the reference before I/O; verifies stored encoding, envelope, contract, and digest |

The constructors capture the supplied methods. Consumers receive the returned
functions, with no access to the underlying database or other storage powers.
`PutArtifact` and `GetArtifact` are exported function types for composing these
capabilities into a larger operation.

References have the same structural shape and meaning as sequence `ExactRef`:
the digest is `artifactId(artifact)`, which includes the contract and its version.
`readArtifactRef` admits and freezes a decoded reference. There is no dependency
on sequence or exchange in the implementation.

Unknown domain contracts are allowed. A retrieved sequence still needs
`readSequence` before a consumer treats it as a valid sequence. Storing a definition
does not store its dependency closure or make its implementations available.

## Storage interfaces

```ts
interface ArtifactSource {
  read(digest: Digest): Promise<string | null>;
}

interface ArtifactSink {
  putIfAbsent(digest: Digest, text: string): Promise<string | null>;
}
```

The source returns stored text, or exactly `null` when absent. Storage failures
reject. The sink atomically inserts only when the key is absent and returns `null`
after committing; if already present, it returns the existing text unchanged.
The capability compares that text with the candidate and refuses a conflict.

An adapter must implement the atomic operation itself. A read followed by an
unconditional write does not satisfy this interface. The sink can observe existing
content at the attempted key; it does not expose an arbitrary read operation.

Both interfaces use the kernel's **canonical JSON encoding of the artifact
envelope** as their storage format. `getArtifact` requires a canonical round trip.
This rejects duplicate JSON names, alternate encodings, malformed envelopes, and
invalid values rather than allowing `JSON.parse` to silently select one duplicate
member. Ordinary JSON files can be decoded and supplied to `putArtifact`; adapters
must preserve the canonical text supplied to them.

The capability checks identity and content, but trusts the adapter to uphold its
commit and atomicity promises. Read-after-write verification would not prove
durability and is not performed.

## Failures and ownership

| Condition                                                                 | Result                                        |
| ------------------------------------------------------------------------- | --------------------------------------------- |
| Malformed caller artifact or reference                                    | Kernel admission error, before storage access |
| No stored entry                                                           | `ArtifactStoreError` with `code: "not-found"` |
| Invalid stored text, wrong contract/digest, or conflicting existing entry | `ArtifactStoreError` with `code: "integrity"` |
| Storage unavailable, closed, or otherwise failing                         | Adapter error propagates unchanged            |

Invalid stored envelopes retain their admission error as `cause`. Neither
capability overwrites, repairs, deletes, or automatically retries anything.

A rejected put may have committed before its acknowledgement was lost. Repeating
the same put will check the existing content and return the same reference when
it matches. It never authorizes replacing content under that identity.

Artifacts, references, and nested values are detached and deeply frozen using
kernel readers. Kernel value limits apply; every artifact admitted at the byte
limit remains storable. Reads bound stored text before JSON decoding.

## Local SQLite adapter

The separate `@gooi/artifacts/sqlite` import requires Bun. The default package
entry has no SQLite or filesystem imports.

- `openSqliteArtifactStore(filename)` exposes separate `source` and `sink` ports,
  plus a connection lifecycle method `close()`.
- `openSqliteArtifactReader(filename)` opens an existing database in SQLite
  read-only mode, exposes only `source` and `close()`, and cannot create a store.

The caller chooses the database location and creates any parent directories. The
writer uses a digest primary key and an immediate transaction around insert and
existing-content retrieval. Successful insertions commit before the capability
returns. File databases use WAL with `synchronous=FULL`; durability depends on
SQLite and the underlying local filesystem honoring those synchronization calls.
The adapter is synchronous SQLite I/O behind asynchronous capability interfaces.
`:memory:` may be used for ephemeral storage and provides no restart durability.

Tests exercise concurrent processes, process restart, and writer exit without an
explicit connection close. They do not simulate power loss or storage hardware
failure. The ports scope access to one store; per-caller access policy and process
isolation belong to the eventual host.

## Run the handoff

From the workspace root:

```sh
bun run --cwd core/artifacts example
bun run --cwd core/artifacts typecheck
bun run --cwd core/artifacts test
```

The example constructs a saved sequence definition, publishes it in a child
process, waits for that process to exit, and retrieves it in a new read-only
process. The consumer applies the sequence reader and verifies the same identity.
The temporary database is cleaned up afterward.

For manual use, the same script accepts a database path and JSON on stdin:

```sh
bun core/artifacts/examples/handoff.ts put ./artifacts.sqlite < definition.json > ref.json
bun core/artifacts/examples/handoff.ts get ./artifacts.sqlite < ref.json
```

These commands print the exact reference and restored artifact respectively. No
named-reference service, executable catalog, run journal, or UI is required.
