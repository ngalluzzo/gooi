import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  readArtifactRef,
  type ArtifactRef,
  type GetArtifact,
  type PutArtifact,
} from "@gooi/artifacts";
import type { Implementation } from "@gooi/exchange";
import {
  createInstalledCatalog,
  createResolveExecutable,
  readExecutableRef,
  type ExecutableRef,
  type ResolvedExecutable,
  type ResolveExecutable,
} from "@gooi/executables";
import { readOperation } from "@gooi/kernel/evidence";
import type { Artifact, Contract, Digest, Operation } from "@gooi/kernel/types";
import { canonical, digest } from "@gooi/kernel/value";
import {
  native,
  readUse,
  reference,
  type ExactRef,
  type NativeArtifact,
  type NativeDefinition,
  type Resolver,
  type UseArtifact,
} from "@gooi/sequence";
import { compilerManifest } from "./manifest";
import {
  guardExecutable,
  readCapabilities,
  type NativeCapability,
  type GrantPolicy,
} from "./capabilities";
import { deploymentGrants, decideGrant } from "./grant-store";
export type { NativeCapability } from "./capabilities";

type Registrations = readonly (ResolvedExecutable & {
  readonly capabilities?: readonly NativeCapability[];
})[];
type Provides = Registrations | Promise<Registrations>;
type CompilerRegistration = ResolvedExecutable & {
  readonly runtimeOutput?: Contract;
};
type BuildContext = {
  put: PutArtifact;
  runtimeManifest(operation: Operation): NativeArtifact;
};
/** Host capabilities for installed compiler operations. Grant administration stays with bootstrap. */
export interface CompilerContext extends BuildContext {
  get: GetArtifact;
  resolveRuntime: ResolveExecutable;
  currentPolicy(): Promise<GrantPolicy>;
  protectedEntries(): ReadonlyMap<Digest, readonly NativeCapability[]>;
  installedStages(): Promise<{
    uses: ExactRef[];
    templates: ResourceStage[];
    catalog: unknown;
  }>;
}
/** An unbound stage. Each resource slot fills one named setting when selected. */
export interface ResourceStage {
  readonly use: UseArtifact;
  readonly resources: Readonly<Record<string, Contract>>;
}
export interface Contribution {
  /** Advertise provider-local names for exact artifacts available to an empty app. */
  definitions?(
    context: BuildContext,
  ):
    | Readonly<Record<string, ArtifactRef>>
    | Promise<Readonly<Record<string, ArtifactRef>>>;
  /** Enumerate this bootstrap's named resource artifacts when the operator selects this catalog. */
  resourceCatalog?(context: {
    readonly directory: string;
  }):
    | Readonly<Record<string, Artifact>>
    | Promise<Readonly<Record<string, Artifact>>>;
  runtime?(): Provides;
  compilers?(
    context: CompilerContext,
  ): readonly CompilerRegistration[] | Promise<readonly CompilerRegistration[]>;
  stages?(
    context: BuildContext,
  ): readonly UseArtifact[] | Promise<readonly UseArtifact[]>;
  resourceStages?(
    context: BuildContext,
  ): readonly ResourceStage[] | Promise<readonly ResourceStage[]>;
}

/** Local workspace providers may fingerprint source files. Other providers supply their own build identity. */
export async function localExecutable(
  entry: string,
  implementation: Implementation,
  source: URL,
  ...dependencies: URL[]
) {
  const texts = await Promise.all(
    [source, ...dependencies].map((file) => readFile(file, "utf8")),
  );
  const build = digest(texts.length === 1 ? texts[0] : texts);
  return { ref: { build, entry }, implementation };
}

async function installedPackage(name: string, searchPaths: readonly string[]) {
  for (const path of searchPaths) {
    try {
      return JSON.parse(
        await readFile(join(path, name, "package.json"), "utf8"),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  throw new Error("Deployment dependency is not installed: " + name);
}

/** Only direct deployment dependencies explicitly exporting ./gooi-install participate. */
export async function openInstallation(directory: string) {
  const file = resolve(directory, "package.json");
  const require = createRequire(file);
  const deployment = JSON.parse(await readFile(file, "utf8"));
  const policyConfig = async () => {
    const { gooi } = JSON.parse(await readFile(file, "utf8"));
    return gooi?.grants;
  };
  const currentPolicy = async () => deploymentGrants(await policyConfig());
  const contributions = new Map<string, Contribution>();
  for (const name of Object.keys(deployment.dependencies ?? {}).sort()) {
    if (!/^(?:@[a-z0-9_-][a-z0-9._-]*\/)?[a-z0-9_-][a-z0-9._-]*$/i.test(name))
      throw new Error("Invalid deployment dependency name: " + name);
    const pkg = await installedPackage(name, require.resolve.paths(name) ?? []);
    if (!pkg.exports || !Object.hasOwn(pkg.exports, "./gooi-install")) continue;
    const entry = Bun.resolveSync(name + "/gooi-install", resolve(directory));
    const { contribution } = await import(pathToFileURL(entry).href);
    const hooks = [
      contribution?.runtime,
      contribution?.compilers,
      contribution?.stages,
      contribution?.resourceStages,
      contribution?.resourceCatalog,
      contribution?.definitions,
    ].filter((hook) => hook !== undefined);
    if (!hooks.length || hooks.some((hook) => typeof hook !== "function"))
      throw new Error("Invalid gooi-install contribution: " + name);
    contributions.set(name, contribution);
  }

  const manifest = ({ ref, implementation }: ResolvedExecutable) =>
    native({ ...ref, operation: implementation.operation });
  const runtimePins: {
    definition: NativeDefinition;
    capabilities?: readonly NativeCapability[];
  }[] = [];
  const runtimes: ResolvedExecutable[] = [];
  const runtimeEntries: { provider: string; ref: ExecutableRef }[] = [];
  const registered = new Set<string>();
  for (const [provider, contributor] of contributions) {
    for (const entry of (await contributor.runtime?.()) ?? []) {
      const key = canonical(entry.ref);
      if (registered.has(key))
        throw new Error("Duplicate runtime registration: " + key);
      registered.add(key);
      const capabilities =
        entry.capabilities === undefined
          ? undefined
          : readCapabilities(entry.capabilities);
      const runtime = capabilities
        ? guardExecutable(entry, capabilities, currentPolicy)
        : entry;
      const ref = readExecutableRef(runtime.ref);
      runtimePins.push({
        definition: {
          ...ref,
          operation: readOperation(runtime.implementation.operation),
        },
        capabilities,
      });
      runtimeEntries.push({ provider, ref });
      runtimes.push(runtime);
    }
  }
  const resolveRuntime = createResolveExecutable(
    createInstalledCatalog(runtimes),
  );
  const resolveNative: Resolver["native"] = async ({
    value: { build, entry },
  }) => (await resolveRuntime({ build, entry })).implementation;
  function runtimeManifest(operation: Operation) {
    const key = canonical(operation);
    const matches = runtimePins.filter(
      ({ definition }) => canonical(definition.operation) === key,
    );
    if (matches.length !== 1)
      throw new Error(
        "Expected one installed runtime for " +
          key +
          ", found " +
          matches.length,
      );
    return native(matches[0].definition);
  }

  function protectedEntries() {
    const entries = new Map<Digest, readonly NativeCapability[]>();
    for (const { definition, capabilities } of runtimePins) {
      if (capabilities)
        entries.set(reference(native(definition)).digest, capabilities);
    }
    return entries;
  }
  async function resourceTools(put: PutArtifact) {
    const stages: ResourceStage[] = [];
    for (const contributor of contributions.values()) {
      if (contributor.resourceStages)
        stages.push(
          ...(await contributor.resourceStages({ put, runtimeManifest })),
        );
    }
    const selected = deployment.gooi?.resourceCatalog;
    let catalog: unknown =
      deployment.gooi?.resources === undefined ? {} : deployment.gooi.resources;
    if (selected !== undefined) {
      if (deployment.gooi.resources !== undefined)
        throw new Error(
          "Select one resource catalog or supply inline resources",
        );
      const provider = contributions.get(selected);
      if (!provider?.resourceCatalog)
        throw new Error(
          "Resource catalog is not an installed catalog provider: " + selected,
        );
      catalog = await provider.resourceCatalog({
        directory: resolve(directory),
      });
    }
    return { stages, catalog, protectedEntries: protectedEntries() };
  }

  async function stageRefs(put: PutArtifact) {
    const refs: ExactRef[] = [];
    for (const contributor of contributions.values()) {
      const stages = await contributor.stages?.({ put, runtimeManifest });
      for (const stage of stages ?? []) refs.push(await put(readUse(stage)));
    }
    return refs;
  }

  async function registerCompilers(
    put: PutArtifact,
    get: GetArtifact = async () => {
      throw Error("This build host did not supply artifact reads");
    },
  ) {
    const context: CompilerContext = Object.freeze({
      put,
      get,
      runtimeManifest,
      resolveRuntime,
      protectedEntries,
      currentPolicy,
      async installedStages() {
        const uses = await stageRefs(put);
        const { stages: templates, catalog } = await resourceTools(put);
        return { uses, templates, catalog };
      },
    });
    const entries: CompilerRegistration[] = [];
    const compilerEntries: { provider: string; ref: ExecutableRef }[] = [];
    for (const [provider, contributor] of contributions) {
      for (const entry of (await contributor.compilers?.(context)) ?? []) {
        entries.push(entry);
        compilerEntries.push({ provider, ref: entry.ref });
      }
    }
    const resolveCompiler = createResolveExecutable(
      createInstalledCatalog(entries),
    );
    return { entries, compilerEntries, resolveCompiler };
  }

  return {
    runtimeEntries,
    resolveRuntime,
    native: resolveNative,
    currentPolicy,
    async compilerCatalog(put: PutArtifact, get?: GetArtifact) {
      const { compilerEntries, resolveCompiler } = await registerCompilers(
        put,
        get,
      );
      return { compilerEntries, resolveCompiler };
    },
    async definitionRefs(put: PutArtifact) {
      const refs: { provider: string; name: string; ref: ArtifactRef }[] = [];
      for (const [provider, contributor] of contributions) {
        if (!contributor.definitions) continue;
        const named = await contributor.definitions({ put, runtimeManifest });
        if (!named || typeof named !== "object" || Array.isArray(named))
          throw new Error(
            "Expected named definition revisions from " + provider,
          );
        for (const name of Object.keys(named).sort()) {
          if (!name.trim())
            throw new Error("Empty definition name from " + provider);
          refs.push({ provider, name, ref: readArtifactRef(named[name]) });
        }
      }
      return refs;
    },
    async setGrant(action: Contract, resource: ExactRef, allowed: boolean) {
      decideGrant(await policyConfig(), action, resource, allowed);
    },
    resourceTools,
    async buildTools(put: PutArtifact, get?: GetArtifact) {
      const { entries, compilerEntries, resolveCompiler } =
        await registerCompilers(put, get);
      const compilerRefs = await Promise.all(
        entries.map((item) => {
          const executable = manifest(item);
          return put(
            item.runtimeOutput === undefined
              ? executable
              : compilerManifest(executable, item.runtimeOutput),
          );
        }),
      );
      compilerRefs.push(...(await stageRefs(put)));
      return { resolveCompiler, compilerRefs, compilerEntries };
    },
  };
}
