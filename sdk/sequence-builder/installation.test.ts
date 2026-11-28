import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openInstallation } from "./installation";

test("only explicitly exported install hooks from direct deployment dependencies run", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gooi-install-scope-"));
  try {
    const modules = join(dir, "node_modules");
    for (const name of ["ordinary", "indirect"])
      await mkdir(join(modules, name), { recursive: true });
    await writeFile(
      join(modules, "ordinary/package.json"),
      JSON.stringify({
        name: "ordinary",
        dependencies: { indirect: "*" },
        main: "./main.js",
      }),
    );
    await writeFile(
      join(modules, "ordinary/main.js"),
      'throw new Error("ordinary package imported")',
    );
    await writeFile(
      join(modules, "indirect/package.json"),
      JSON.stringify({
        name: "indirect",
        type: "module",
        exports: { "./gooi-install": "./hook.js" },
      }),
    );
    await writeFile(
      join(modules, "indirect/hook.js"),
      `
      export const contribution = { compilers() { throw new Error("compiler hook called"); } };
    `,
    );
    const config = join(dir, "package.json");
    await writeFile(
      config,
      JSON.stringify({ dependencies: { ordinary: "*" } }),
    );
    const put = async () => {
      throw new Error("unexpected publication");
    };
    expect(
      (await (await openInstallation(dir)).buildTools(put)).compilerRefs,
    ).toEqual([]);

    await writeFile(
      config,
      JSON.stringify({ dependencies: { ordinary: "*", indirect: "*" } }),
    );
    const enabled = await openInstallation(dir);
    // A read-only host can open the installation without constructing any compilers.
    expect(typeof enabled.resolveRuntime).toBe("function");
    await expect(enabled.buildTools(put)).rejects.toThrow(
      "compiler hook called",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("an explicitly selected resource catalog supplies the discovery snapshot", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gooi-resource-catalog-"));
  const config = join(dir, "package.json");
  const put = async () => {
    throw Error("Unexpected publication");
  };
  try {
    const pkg = join(dir, "node_modules", "catalog");
    await mkdir(pkg, { recursive: true });
    await writeFile(
      join(pkg, "package.json"),
      JSON.stringify({
        name: "catalog",
        type: "module",
        exports: { "./gooi-install": "./index.js" },
      }),
    );
    await writeFile(
      join(pkg, "index.js"),
      `
      export const contribution = {
        resourceCatalog({directory}) { return {origin: {contract: {id: "urn:test:location", version: 1}, value: directory}}; }
      };
    `,
    );
    async function inspect(gooi: object) {
      await writeFile(
        config,
        JSON.stringify({ dependencies: { catalog: "*" }, gooi }),
      );
      return (await openInstallation(dir)).resourceTools(put);
    }
    expect((await inspect({})).catalog).toEqual({});
    expect((await inspect({ resourceCatalog: "catalog" })).catalog).toEqual({
      origin: { contract: { id: "urn:test:location", version: 1 }, value: dir },
    });
    await expect(inspect({ resourceCatalog: "absent" })).rejects.toThrow(
      "not an installed catalog provider",
    );
    await expect(
      inspect({ resources: {}, resourceCatalog: "catalog" }),
    ).rejects.toThrow("Select one resource catalog");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
