# Sequence builder

Build a saved sequence from an artifact, the available native compiler manifests and configured stages, and the desired runtime input and output contracts.

```ts
const builder = createBuilder({ get, put, resolve });
const request = buildRequest(planRef, compilerManifestRefs, {
  input: recordContract,
  output: viewContract,
});
const result = await invoke(builder, request);
const use = readUse(result.artifact);
```

The host supplies artifact storage and an installed executable resolver. The builder invokes compilers whose input matches a reached artifact and whose output can lead to a native manifest or configured use. It checks exact signatures and requires passing claims. Each distinct product is stored and considered as input to the next compiler. Compiler references and artifact identities are deduplicated. Expansion is limited to 128 invocations per build.

Emitted native manifests advertise their runtime signature directly. For a configured use supplied by the deployment or emitted by a compiler, the builder reads its pinned definition. Contributors publishing uses store their dependencies before returning. The builder chooses a unique shortest runtime path, returns a matching single use directly, or saves a sequence that calls the selected stages in order. Missing and ambiguous paths fail. The host installs the native code needed for execution. Stored artifacts are immutable, so a failed build can leave reusable intermediate products.

For source-based route discovery, resource selection and release assembly, install the [sequence routes provider](../../operations/sequence-routes/README.md).

## Installed contributions

A Bun deployment enables a provider by adding its package to the deployment's direct `dependencies`. A provider opts in by exporting `./gooi-install` in its package.json. That module exports a named `contribution` object. Its optional `runtime()` and `compilers({ put, runtimeManifest })` hooks return arrays of ordinary Gooi executable registrations. The provider supplies each implementation and its exact build and entry.

A compiler that emits a configured sequence or native stage can publish its exact runtime output contract alongside its executable registration.

```ts
return [{ ...executable, runtimeOutput: viewer.operation.output }];
```

The installer stores this declaration in a builder manifest alongside the native executable manifest. The builder starts from the requested output and follows known runtime signatures backwards. A generated stage can reveal an intermediate contract and enable another compiler on an already reached build artifact. Compilers with undeclared runtime outputs retain ordinary discovery. A compiler can also run when another eligible compiler needs its product as a build input. The builder checks each declared output against the actual generated stage before routing.

A contributor with a known operation signature can implement `stages({ put, runtimeManifest })` and return configured sequence uses. The installer's `compilerRefs` list accepts builder manifests, ordinary native compiler manifests, and ready uses. Ready uses join the runtime path search through their declared operations.

```ts
const installed = await openInstallation(deploymentDirectory);
const { compilerRefs, resolveCompiler } = await installed.buildTools(put);
const builder = createBuilder({ get, put, resolve: resolveCompiler });
const result = await invoke(
  builder,
  buildRequest(planRef, compilerRefs, target),
);
```

`openInstallation` reads the deployment's package.json on each open and loads participating direct dependencies in name order. It collects runtime registrations first. A compiler can use `runtimeManifest(operation)` to pin a dependency when exactly one installed runtime advertises that signature. The read-only execution host uses `installed.resolveRuntime` and never calls the compiler hooks. Compiler packages may therefore be absent from an execution-only deployment when the saved use's runtime dependencies are installed.

The install modules run as trusted local code. The workspace demo fingerprints local implementation sources. Packages can supply build identities for their deployed bundles through the same registration interface.

## Equipment Returns

From the repository root:

```sh
bun examples/sequence-builder/build-detail.ts
bun test contributions/sequence-builder examples/sequence-builder
```

The demo reads a saved sample from the two-file Equipment Returns app. It creates a temporary deployment and uses offline `bun add` with locally linked workspace packages.

1. Install `@gooi/desk-launcher` (desk schema compiler) and `@gooi/record-detail` (runtime formatter). Building a public case to a detail view reports no runtime path.
2. Install `@gooi/schema-detail-compiler`. Its install hook binds the projection compiler to artifact storage and the installed formatter.
3. Repeat the same build, then open the saved use and execute it through the core interpreter. The integration test also executes that use in a fresh Bun process with only the baseline deployment.

The deployment fixture selects packages as an operator would. The build and execution host contains no package names or compiler list. The demo removes its temporary deployment and databases on exit.

The desk compiler emits a JSON Schema artifact for the decoded public case. Its root `$id` ends in `:v<positive integer>`, field labels use `title`, and the plan's heading selection uses the `x-gooi-heading` path annotation. The independent record-detail compiler handles required, labeled scalar fields and arrays of scalars under nested object properties. It compiles member paths into sequence reads and emits a configured use under the existing sequence contract. The output for the sample is titled **Drill D-017**, with **Condition** set to **Worn** and **Queue** set to **Ready for issue**.

## Two-stage Equipment Returns build

Run `bun test examples/sequence-builder/multi-stage.test.ts`. The deployment omits the direct schema-to-detail compiler. Instead, `@gooi/labeled-record` specializes the source schema into a sequence that emits a primary labeled value and an ordered list of additional fields. Independently, `@gooi/labeled-record-detail` publishes a configured stage from that shared record contract to the viewer. Its runtime converts the labeled fields to the formatter's published input.

The test builds each half in a separate deployment, installs both, and requests only the public case and detail-view endpoints. It checks the selected references in the saved sequence, the intermediate artifact in the execution receipt, and the final detail view.

## Build-time layout handoff

Run `bun test examples/sequence-builder/build-time-layout.test.ts`. The request starts with the Equipment Returns plan and asks for a sequence from its public case contract to the detail-view contract. The builder discovers three compiler calls on the path to that sequence.

| Compiler             | Consumes               | Emits                                                                     |
| -------------------- | ---------------------- | ------------------------------------------------------------------------- |
| Desk schema compiler | Equipment Returns plan | Public case JSON Schema with labels and a heading path                    |
| Layout producer      | JSON Schema            | Labeled layout with the source contract, ordered fields, and heading path |
| Viewer compiler      | Labeled layout         | Configured sequence that reads those paths and calls the detail formatter |

The test records each compiler invocation and compares the exact artifact references across both handoffs. Changing only the plan’s heading from `assetTag` to `condition` changes the heading read in the saved sequence definition. The two definitions render the same saved return as **Drill D-017** and **Worn**, respectively.

With the viewer compiler installed and the layout producer absent, building from the plan yields no runtime path and zero viewer compiler calls. Giving that same installation the emitted layout directly reproduces the exact configured sequence in one viewer compiler call.

The same test file installs the detail and print viewer compilers together. Both consume the same labeled layout and emit a configured sequence. A DetailView request invokes only `compileDetailLayout` after the layout producer. A PrintView request invokes only `compilePrintLayout` after that producer. Running the resulting sequences on the saved return produces a structured detail view and a plain-text print view, respectively. Requesting an unavailable PrintView version runs neither viewer.

## Discovering DetailView while building PrintView

Run `bun test examples/sequence-builder/print-via-detail.test.ts`. The first test installs `@gooi/print-from-detail` as the sole print compiler. Its manifest advertises PrintView. When it receives the labeled layout, it emits a sequence with the runtime signature `DetailView → PrintView` and takes the print caption from the layout’s heading label.

The request names only `PublicCase → PrintView`. The test records the builder reading the print sequence definition before it invokes the detail compiler on the same layout. The saved route executes in the opposite order. Its receipt shows the detail stage’s output entering the print stage, which prints **Asset tag: Drill D-017**, the condition, and the queue.

With only the detail compiler available, the PrintView request invokes neither viewer. With only the print compiler available, it emits its sequence and the build reports a missing runtime path.

The second test installs both print compilers. Both run on the same layout, and the print-from-detail sequence’s input causes the detail compiler to run once too. After both routes are available, the builder returns the direct `PublicCase → PrintView` sequence. Reversing the compiler manifest order yields the same sequence. At runtime the saved return invokes only `formatPrint`.

## Stages that need operator resources

A contributor can export `resourceStages({ put, runtimeManifest })` from its install module. Each returned template has a base sequence use and a map from settings slots to versioned resource contracts.

```ts
return [
  {
    use: configure({ definition, settings: {}, bindings: {} }),
    resources: {
      database: {
        id: "urn:frictionless-sqlite-create:database-target",
        version: 1,
      },
    },
  },
];
```

Leave each declared slot absent from the base settings. The sequence routes provider supplies `{ ref, value }` at that slot when the operator binds the choice. A step can consume the selected value with `readSetting("database", "value")`. The sequence definition owns the settings schema. Other settings and executable bindings stay with the template. Only configured uses enter route assembly. Slots on different stages can share a local name. [Resource selection](../../operations/sequence-routes/README.md)

## Declaring a capability on a native entry

Attach `capabilities` to the runtime registration. The declaration names the versioned action, the resource contract and the path to the resource value in the native input.

```js
return [
  {
    ...entry,
    capabilities: [
      {
        action: { id: "urn:sqlite:create-table", version: 1 },
        resource: databaseContract,
        inputPath: ["target"],
      },
    ],
  },
];
```

Wire that input to the resource stage's `readSetting(slot, "value")`. Discovery traces the step input back to the slot, including through nested sequence inputs. It rejects a resource template whose protected target cannot be traced to a slot of the declared type. Runtime dispatch derives the exact resource ref from the native input and requires every declared grant before entering the implementation. The protected executable pin includes its underlying code identity and capability declarations. A grant change preserves the pin. [Operator policy and binding](../../operations/sequence-routes/README.md#host-grants)
