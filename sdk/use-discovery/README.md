# Discover installed operations

```ts
import { openDiscovery } from "@gooi/use-discovery";

const catalog = await openDiscovery(deployment, { get, put });
const operation = await choose(catalog.operations);
const value = await edit(operation.inputSchema, catalog.definitions);
const request = await catalog.request(operation.ref, value);
```

`openDiscovery(deployment, { get, put })` returns an `operations` list for direct installed providers' runtime and compiler registrations. Each item includes the package name, exact executable ref, input/output contracts, and any JSON Schema the implementation declares for its input value. Listing operations reads metadata. Selecting an executable via `request(ref, value)` stores its typed input and a pinned attempt request.

A provider may also return a record of named artifact refs from its `definitions({ put, runtimeManifest })` hook. Discovery verifies each ref against the store and returns `definitions` as a list of `{ provider, name, ref, artifact }`. The provider's versioned contract describes each artifact. Package and local name are selection labels. App drafts retain exact request refs. [Author and replay an operation](../authoring/README.md#author-an-operation)

The app can save the request and replay it with `catalog.resolveExecutable`. Opening the catalog runs the installed runtime, compiler registration and definition hooks. A deployment can install a provider for route discovery, binding and release assembly. These operations use the same catalog and pinned requests. [Sequence routes provider](../../operations/sequence-routes/README.md)
