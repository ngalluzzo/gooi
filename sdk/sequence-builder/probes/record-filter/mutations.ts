import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const packageDir = resolve(import.meta.dir, "../..");
const scratch = await mkdtemp(join(tmpdir(), "gooi-filter-mutants-"));
const probe = "probes/record-filter";
const tests = probe + "/composition.test.ts";
const stages = probe + "/stages.ts";
const mutants = [
  {
    file: stages,
    from: "record(row)[column] === text",
    to: "record(row)[column] !== text",
    test: "compiled row selections agree",
    assertion: "expect(receipt.output).toEqual",
  },
  {
    file: stages,
    from: 'column.type !== "TEXT"',
    to: "false",
    test: "checker rejects missing and non-text",
    assertion: 'rejects.toThrow("Text equality requires',
  },
  {
    file: stages,
    from: "canonical(readArtifactRef(batch.schema)) !== canonical(readArtifactRef(filter.schema))",
    to: "false",
    test: "a batch with a different schema pin",
    assertion: 'expect(receipt.status).toBe("stopped")',
  },
  {
    file: "route.ts",
    from: "JSON.stringify([contract.id, contract.version])",
    to: "JSON.stringify(contract.id)",
    test: "a missing version adapter",
    assertion: "expect(probe.build(binding, withoutAdapter)).rejects",
  },
];

function run(pattern?: string) {
  return Bun.spawnSync(
    [
      process.execPath,
      "test",
      "./" + tests,
      ...(pattern ? ["-t", pattern] : []),
    ],
    {
      cwd: scratch,
      env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
}

try {
  await mkdir(join(scratch, probe), { recursive: true });
  for (const file of [
    "builder.ts",
    "manifest.ts",
    "installation.ts",
    "route.ts",
    tests,
    stages,
  ])
    await copyFile(join(packageDir, file), join(scratch, file));
  await symlink(
    join(packageDir, "node_modules"),
    join(scratch, "node_modules"),
    "dir",
  );
  const baseline = run();
  if (baseline.exitCode !== 0)
    throw new Error("Unmodified copy failed:\n" + baseline.stderr.toString());
  for (const mutant of mutants) {
    const file = join(scratch, mutant.file);
    const source = await readFile(file, "utf8");
    if (source.split(mutant.from).length !== 2)
      throw new Error("Mutation site must be unique: " + mutant.from);
    await writeFile(file, source.replace(mutant.from, mutant.to));
    const result = run(mutant.test);
    const log = result.stdout.toString() + result.stderr.toString();
    if (
      result.exitCode !== 1 ||
      !log.includes("(fail)") ||
      !log.includes(mutant.assertion)
    )
      throw new Error(
        "Expected the named assertion to catch " + mutant.from + "\n" + log,
      );
    console.log(
      "Caught mutation in " + mutant.file + " by “" + mutant.test + "”",
    );
    await writeFile(file, source);
  }
} finally {
  await rm(scratch, { recursive: true, force: true });
}
