# @gooi/executables

Resolve an exact `{ build, entry }` reference to a live exchange implementation
through explicitly supplied lookup authority. Installed code can be a native
operation or an interpreter with its dependencies already bound.

```ts
import {
  createInstalledCatalog,
  createResolveExecutable,
} from "@gooi/executables";
import { invoke } from "@gooi/exchange";

// Trusted bootstrap supplies the build identity and already loaded implementation.
const ref = { build: installedBuildDigest, entry: "normalize" };
const resolveExecutable = createResolveExecutable(
  createInstalledCatalog([{ ref, implementation: normalize }]),
);

const resolved = await resolveExecutable(ref);
const result = await invoke(resolved.implementation, inputArtifact);
```

The variables in this excerpt are supplied by bootstrap and the caller. The
[runnable example](examples/resolve.ts) defines them explicitly.

## Capability boundaries

| Component                 | Input → output                                | Responsibility                                                               |
| ------------------------- | --------------------------------------------- | ---------------------------------------------------------------------------- |
| `readExecutableRef`       | Decoded reference → owned, frozen reference   | Admit an exact code identity                                                 |
| `createInstalledCatalog`  | Trusted registrations → lookup source         | Capture an immutable installation scope; reject duplicate identities         |
| `createResolveExecutable` | Lookup source → `resolveExecutable` function  | Resolve the exact requested identity and capture its implementation metadata |
| `resolveExecutable`       | Decoded reference → live `ResolvedExecutable` | Consult the supplied source once; reject absent or substituted entries       |

The portable reference contains exactly `build` and `entry`. `build` is a
lowercase SHA-256 digest. `entry` is a nonblank string of at most 1024 UTF-16 code
units, preserved literally. Entry names are keys; they are never normalized,
interpreted as paths, or used for imports. Both fields must match.

```ts
interface ResolvedExecutable {
  readonly ref: ExecutableRef;
  readonly implementation: Implementation;
}

interface ExecutableSource {
  lookup(ref: ExecutableRef): Promise<ResolvedExecutable | null>;
}
```

`ResolvedExecutable` is a runtime handle containing a function and bound resources;
it is not an artifact that can be stored with `putArtifact`. The source returns
exactly `null` when an entry is unavailable in its scope. Source failures reject
unchanged. Sources must perform lookup without invoking the executable operation.

## Installation and ownership

`createInstalledCatalog` builds a private map from registrations. It exposes only
lookup. Duplicate references are rejected even when they name the same object.
There is no replacement, registration mutation, global catalog, or fallback to a
different build.

Bootstrap imports or loads code, establishes its build identity, binds the
resources it needs, and installs it in an appropriate catalog. Separate catalogs
may bind the same code reference to different resources. A build identity does
not identify a database, credential, tenant, mutable state, or execution policy.

At catalog construction, references, operation signatures, and optional input
schemas are detached and frozen, and the run method is captured. The resolver
captures the lookup method at construction, snapshots each caller reference before
lookup, and captures each returned implementation before giving it to the caller.
A substituted reference is rejected before inspecting the supplied implementation.

Method receivers are preserved, including class instances with private fields.
This intentionally preserves their live state. Capturing a function cannot freeze
its closures, receiver state, external resources, or behavior. Native code and
native metadata getters belong to the trusted installation boundary.

Input schemas must be JSON objects. Their semantic compilation, input validation,
invocation, and result admission remain exchange responsibilities. Resolution
does not execute code to test it. Matching an advertised operation to a consumer's
expected operation remains that consumer's responsibility.

The resolver does not cache: a custom source may change availability between
calls. Removing availability does not revoke a handle already returned. Code that
needs revocation must enforce it at invocation or resource access.

## Failures

| Condition                                                    | Result                                              |
| ------------------------------------------------------------ | --------------------------------------------------- |
| Malformed caller reference                                   | Kernel admission error before source lookup         |
| Exact entry unavailable                                      | `ExecutableError`, `code: "unavailable"`            |
| Source returns a different valid reference                   | `ExecutableError`, `code: "identity-mismatch"`      |
| Malformed registration or registered reference               | `ExecutableError`, `code: "invalid-registration"`   |
| Invalid operation/schema data or missing callable run method | `ExecutableError`, `code: "invalid-implementation"` |
| Duplicate catalog entry                                      | `ExecutableError`, `code: "duplicate-registration"` |
| Lookup throws or rejects                                     | Original source error propagates unchanged          |

Registration and implementation admission errors retain their underlying cause.
No retries or automatic code loading occur.

## Composing with artifacts and sequence

The sequence interpreter owns its native manifest language. Its adapter extracts
the code reference and delegates resolution:

```ts
const interpreter = createInterpreter({
  artifact: getArtifact,
  async native({ value: { build, entry } }) {
    return (await resolveExecutable({ build, entry })).implementation;
  },
});
```

Sequence checks that the implementation's operation matches the manifest and its
consumer's requirement. It also owns dependency traversal, settings, bindings,
step order, and receipts. Executable resolution knows none of those concepts.

The interpreter itself is an ordinary implementation. Bootstrap can bind its
artifact reader and scoped native resolver, install it under its own executable
reference, and resolve it as the root operation. The caller then invokes its
request/receipt interface through exchange. A configured composition continues to
expose its domain interface through sequence's existing nested-composition rules.

The runtime package uses the kernel and exchange's `Implementation` type. Artifacts
and sequence are development dependencies for examples and integration tests.

## Trust boundary

Exact reference matching establishes which registration was selected. It does
**not authenticate executable bytes against the build digest**. The host's trusted
installation must establish that relationship, including the deployed build's
dependencies. Neither a stored native manifest nor a passing claim establishes it.

This package provides no loader, dependency installer, sandbox, provenance policy,
resource discovery, authorization policy, or durable run journal. Its returned
capability carries the authority explicitly bound during installation.

## Run it

From the workspace root:

```sh
bun run --cwd core/executables example
bun run --cwd core/executables typecheck
bun run --cwd core/executables test
```

The example stores a native manifest and configured sequence in SQLite, resolves
and invokes the native operation directly, then resolves and invokes the sequence
interpreter through a separate catalog. Both paths produce the same domain output.
It stores the receipt and removes the temporary database afterward. Its build
digests are explicitly marked demo placeholders, not authenticated deployed builds.

Tests cover exact identity, malformed input, substituted registrations, duplicate
entries, metadata and method capture, mutable receivers, scoped resources, source
failures, changing availability, direct invocation, and sequence integration.
