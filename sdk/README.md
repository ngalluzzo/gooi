# GOOI SDK workspaces

| Package                                              | Purpose                                                                                                                                                                                                     |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [@gooi/authoring](authoring/README.md)               | Save operation requests and examples, review their results against the published app, and release exact output artifacts.                                                            |
| [@gooi/use-discovery](use-discovery/README.md)       | Discover installed operations and artifacts and pin a request to its executable and input. |
| [@gooi/sequence-builder](sequence-builder/README.md) | Build configured sequences, load installed contributions, and enforce native capability grants.                                                                         |
| [@gooi/dialect](dialect/README.md)                   | Define a vocabulary with a typed reader and expose ordinary functions as installable operations.                                                                                                            |

Bun registers packages under `sdk/*`. The current SDK uses versioned kernel contracts at composition boundaries. Each dialect owns its reader and native representation. Operations can live in separately authored packages. Apps retain pinned operation requests and examples in the [authoring SDK](authoring/README.md).

## General SDK and bootstrap

Providers define domain checks, operations, resource requirements and effects. The operation catalog exposes provider registrations and pinned artifacts. The [sequence routes provider](../operations/sequence-routes/README.md) matches stages, checks resource requirements and records configured uses. Bootstrap selects trusted packages and supplies resource catalogs, persistence and authority. Two catalog implementations produced identical rack bindings. With only B listed at execution time, the saved invocation for A still filed its card in A. [Rack replay](../old/experiments/rack-resource-binding/README.md) · [Bootstrap responsibilities](../core/host/README.md#what-bootstrap-owns)

## Publication status

The dialect SDK builds locally. The general SDKs are local release candidates. The compiler-host helper currently opens SQLite artifact and attempt stores. The grant store also selects SQLite and uses an environment-based operator session. The published general SDK boundary must allow bootstrap to supply these services. [Compiler host](sequence-builder/host.ts) · [Grant store](sequence-builder/grant-store.ts)
