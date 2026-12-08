// Builds the standalone `ari-driver`: one executable file that serves every
// first-party driver over ari/wire and needs no Node or Bun installed
// (proposal §17.11, rule 1). It is made with `bun build --compile`.
//
//   node scripts/build-binary.ts                      linux-x64, into build/standalone/linux-x64/
//   node scripts/build-binary.ts --target darwin-arm64
//   node scripts/build-binary.ts --target all         the five release platforms
//   node scripts/build-binary.ts --fakes              also the fake Pi and ACP agents, for the host platform
//   node scripts/build-binary.ts --out <dir>          another output root
//
// Targets: linux-x64, linux-arm64, darwin-x64, darwin-arm64, windows-x64.
// Each lands in `<out>/<target>/ari-driver` (`ari-driver.exe` on Windows).
//
// The bundler cannot follow `ari-driver`'s import of a driver by a computed
// name (`../drivers/${name}/index.ts`), so this script writes an entry file
// that imports every directory under src/drivers/ by a literal path and hands
// `runAriDriver` a loader over that table. A driver directory added later is
// picked up without editing anything. A module path (`ari-driver
// ./my-driver.js`) still loads from disk at run time.
//
// The executable cannot import a package by name at run time, so every
// vendor SDK a first-party driver loads is compiled in (BUNDLED_SDKS): the
// Claude Agent SDK for `claude`, the Cursor SDK for `cursor`, both OpenCode
// SDKs for `opencode` (`@opencode-ai/sdk` for 1.x servers, `@opencode/client`
// for 2.x) and the Muse SDK for `muse`. The entry hands each of those drivers
// a loader that imports the pinned SDK (the lockfile's install under
// node_modules) by its file path, so Bun bundles that module and every
// package it imports (`@cursor/sdk` brings `@bufbuild/protobuf` and `zod`),
// with the SDK's version as a literal. `effect` stays out: no SDK module the
// drivers load imports it. The file is the one Bun picks for the package name:
// its package.json `exports` under the conditions bun, import and default,
// else its `main`. Each SDK loads on first use.
//
// Only JavaScript goes in. The SDKs' platform packages (their
// optionalDependencies, native code) stay out and are `--external`, so no SDK
// release that imports one by name could pull it in:
// - Claude's 8 (`@anthropic-ai/claude-agent-sdk-<platform>`), each a copy of
//   Claude Code. The SDK's sdk.mjs resolves one at run time, with
//   `createRequire(import.meta.url).resolve()` of a template string and only
//   when `pathToClaudeCodeExecutable` is unset, which the driver never leaves
//   it, so the bundler cannot see them. The driver runs the user's own
//   `claude`.
// - Cursor's 5 (`@cursor/sdk-<platform>`): ripgrep, Cursor's sandbox and the
//   tree-sitter addons. The SDK looks for one on disk under a node_modules
//   above the executable, and without it uses the `rg` on PATH and turns its
//   shell command analysis off.
// THIRD-PARTY-NOTICES.md states the terms of every package compiled in; the
// build fails when it does not name one at its version, and the release
// attaches it beside the binaries. ARI installs nothing: compiling an SDK in
// at build time is not installing it.
//
// `--fakes` also compiles the fake native agents the end-to-end tests use,
// test/drivers/pi/fake-pi.ts as `pi` and test/drivers/acp/standalone-agent.ts
// as `standalone-acp-agent`, into `<out>/<host target>/fakes/`, so those
// tests run with no Node or Bun on PATH at all.

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { CURSOR_SDK_PACKAGE } from "../src/drivers/cursor/config.ts";
import { OPENCODE_V1_SDK_PACKAGE, OPENCODE_V2_SDK_PACKAGE } from "../src/drivers/opencode/config.ts";
import { CLAUDE_SDK_PACKAGE } from "../src/meta/claude.ts";
import { MUSE_SDK_PACKAGE } from "../src/meta/muse.ts";

export const BINARY_TARGETS = ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64", "windows-x64"] as const;
export type BinaryTarget = (typeof BINARY_TARGETS)[number];

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Every first-party driver: the directories under src/drivers/ that hold an index.ts. */
export function firstPartyDrivers(repositoryRoot: string = root): string[] {
  const directory = path.join(repositoryRoot, "src", "drivers");
  return fs
    .readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(directory, entry.name, "index.ts")))
    .map((entry) => entry.name)
    .sort();
}

/**
 * The vendor SDKs the executable compiles in: each module a first-party
 * driver imports by name, under the name the generated entry uses for it.
 */
export const BUNDLED_SDKS = {
  claude: CLAUDE_SDK_PACKAGE,
  cursor: CURSOR_SDK_PACKAGE,
  opencodeV1: `${OPENCODE_V1_SDK_PACKAGE}/v2`,
  opencodeV2: OPENCODE_V2_SDK_PACKAGE,
  muse: MUSE_SDK_PACKAGE,
} as const;

/** A vendor SDK the executable compiles in, as the lockfile installed it under node_modules. */
export interface PinnedSdk {
  readonly name: string;
  readonly version: string;
  /** The absolute path of its package directory. */
  readonly directory: string;
  /** The absolute path of the module its driver imports. */
  readonly entry: string;
  /** Its platform packages, the optionalDependencies that hold native code. They stay out. */
  readonly platformPackages: readonly string[];
  /** Its package.json. */
  readonly manifest: { readonly [field: string]: unknown };
}

export type PinnedSdks = { readonly [key in keyof typeof BUNDLED_SDKS]: PinnedSdk };

/** The file an `exports` entry names under the conditions Bun's bundler uses: bun, then import, then default. */
function exportTarget(entry: unknown): string | undefined {
  if (typeof entry === "string") return entry;
  if (typeof entry !== "object" || entry === null) return undefined;
  for (const condition of ["bun", "import", "default"]) {
    const target = exportTarget((entry as { [condition: string]: unknown })[condition]);
    if (target !== undefined) return target;
  }
  return undefined;
}

/** The pinned install of `specifier` (a package name, or a name and a subpath) under node_modules. */
function pinnedSdk(specifier: string, repositoryRoot: string): PinnedSdk {
  const parts = specifier.split("/");
  const nameParts = specifier.startsWith("@") ? 2 : 1;
  const name = parts.slice(0, nameParts).join("/");
  const subpath = [".", ...parts.slice(nameParts)].join("/");
  const directory = fs.realpathSync(path.join(repositoryRoot, "node_modules", ...name.split("/")));
  const manifestFile = path.join(directory, "package.json");
  const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8")) as { [field: string]: unknown };
  const exports = manifest["exports"] as { [subpath: string]: unknown } | undefined;
  const target = exports === undefined ? (subpath === "." ? manifest["main"] : undefined) : exportTarget(exports[subpath]);
  if (typeof target !== "string" || typeof manifest["version"] !== "string") {
    throw new Error(`${manifestFile} lacks a version, or a module for ${subpath} under the conditions bun, import or default`);
  }
  const optional = (manifest["optionalDependencies"] ?? {}) as { [name: string]: string };
  return { name, version: manifest["version"], directory, entry: path.join(directory, target), platformPackages: Object.keys(optional).sort(), manifest };
}

export function pinnedSdks(repositoryRoot: string = root): PinnedSdks {
  return Object.fromEntries(Object.entries(BUNDLED_SDKS).map(([key, specifier]) => [key, pinnedSdk(specifier, repositoryRoot)])) as unknown as PinnedSdks;
}

/**
 * The entry file's source: a literal import of each driver module and a
 * loader over them. The entry of each driver that loads a vendor SDK is its
 * module with the driver exports replaced by one whose loader imports the
 * pinned SDK's file, so the SDK is compiled in and loads on first use.
 */
export function entrySource(repositoryRoot: string, drivers: readonly string[], sdks: PinnedSdks): string {
  const source = (relative: string): string => JSON.stringify(path.join(repositoryRoot, relative));
  const literal = (value: string): string => JSON.stringify(value);
  const load = (sdk: PinnedSdk): string => `await import(${literal(sdk.entry)})`;
  const claudeCodeVersion = sdks.claude.manifest["claudeCodeVersion"];
  if (typeof claudeCodeVersion !== "string") throw new Error(`${sdks.claude.name} ${sdks.claude.version}'s package.json lacks claudeCodeVersion`);
  // Per driver: its export, the SDKs it gets, and the call that builds it with them.
  const bundled: { readonly [driver: string]: { readonly exportName: string; readonly sdks: readonly PinnedSdk[]; readonly create: (module: string) => string } } = {
    claude: {
      exportName: "claudeDriver",
      sdks: [sdks.claude],
      create: (module) => `${module}.createClaudeDriver({
  loadSdk: async () => ({ sdk: ${load(sdks.claude)}, version: ${literal(sdks.claude.version)}, claudeCodeVersion: ${literal(claudeCodeVersion)} }),
})`,
    },
    cursor: {
      exportName: "cursorDriver",
      sdks: [sdks.cursor],
      create: (module) => `${module}.createCursorDriver({
  loadSdk: async () => ({ sdk: ${load(sdks.cursor)}, version: ${literal(sdks.cursor.version)} }),
})`,
    },
    opencode: {
      exportName: "opencodeDriver",
      sdks: [sdks.opencodeV1, sdks.opencodeV2],
      create: (module) => `${module}.createOpencodeDriver({
  loadSdk: { v1: async () => ${load(sdks.opencodeV1)}, v2: async () => ${load(sdks.opencodeV2)} },
})`,
    },
    muse: {
      exportName: "museDriver",
      sdks: [sdks.muse],
      create: (module) => `${module}.createMuseDriver({
  loadSdk: async () => ({ sdk: ${load(sdks.muse)}, version: ${literal(sdks.muse.version)} }),
})`,
    },
  };
  const imports = drivers.map((name, index) => `import * as driver${index} from ${source(`src/drivers/${name}/index.ts`)};`);
  const withSdks = drivers.flatMap((name, index) => {
    const driver = bundled[name];
    if (driver === undefined) return [];
    return [`// The ${name} driver with ${driver.sdks.map((sdk) => `${sdk.name} ${sdk.version}`).join(" and ")} compiled in.
const bundled${index} = ${driver.create(`driver${index}`)};`];
  });
  const table = drivers.map((name, index) => {
    const driver = bundled[name];
    return driver === undefined ? `  ${literal(name)}: driver${index},` : `  ${literal(name)}: { ...driver${index}, ${driver.exportName}: bundled${index}, default: bundled${index} },`;
  });
  return `// Written by scripts/build-binary.ts for one build. Do not edit.
import { runAriDriver } from ${source("src/wire/cli.ts")};
import { isModulePath, loadDriver, pickDriver } from ${source("src/wire/load-driver.ts")};
${imports.join("\n")}

${withSdks.join("\n\n")}

const FIRST_PARTY: { readonly [name: string]: { readonly [name: string]: unknown } } = {
${table.join("\n")}
};

async function loadBundledDriver(spec: string, options: { readonly exportName?: string }) {
  if (isModulePath(spec)) return loadDriver(spec, options);
  const module = FIRST_PARTY[spec];
  if (module === undefined) throw new Error(\`No first-party driver named \${JSON.stringify(spec)} in this ari-driver. It holds: \${Object.keys(FIRST_PARTY).join(", ")}\`);
  return pickDriver(module, \`The first-party driver module ari/drivers/\${spec}\`, { ...options, name: spec });
}

process.exit(await runAriDriver(process.argv.slice(2), { loadDriver: loadBundledDriver }));
`;
}

/** The target this machine runs, when it is one of the five. */
export function hostTarget(): BinaryTarget | undefined {
  const os = process.platform === "win32" ? "windows" : process.platform;
  const candidate = `${os}-${process.arch}`;
  return (BINARY_TARGETS as readonly string[]).includes(candidate) ? (candidate as BinaryTarget) : undefined;
}

export function executableName(name: string, target: BinaryTarget): string {
  return target.startsWith("windows-") ? `${name}.exe` : name;
}

/** What stays out of the bundle: the bundled SDKs' platform packages. */
function externalPackages(sdks: PinnedSdks): string[] {
  return [...new Set(Object.values(sdks).flatMap((sdk) => sdk.platformPackages))].sort();
}

/**
 * Every package a build compiled in, from the inputs of Bun's metafile: the
 * package.json name and version of each input's innermost
 * `node_modules/<name>` directory.
 */
export function compiledPackages(metafile: string, repositoryRoot: string = root): Array<{ readonly name: string; readonly version: string }> {
  const { inputs } = JSON.parse(fs.readFileSync(metafile, "utf8")) as { inputs: { readonly [file: string]: unknown } };
  const found = new Map<string, { name: string; version: string }>();
  for (const input of Object.keys(inputs)) {
    const directory = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(input.split(path.sep).join("/"))?.[1];
    if (directory === undefined) continue;
    const manifest = JSON.parse(fs.readFileSync(path.resolve(repositoryRoot, directory, "package.json"), "utf8")) as { name: string; version: string };
    found.set(`${manifest.name}@${manifest.version}`, { name: manifest.name, version: manifest.version });
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

/** Each of `packages` that THIRD-PARTY-NOTICES.md does not name as `` `<name>` <version> ``, as `<name> <version>`. */
export function packagesMissingFromNotices(packages: ReadonlyArray<{ readonly name: string; readonly version: string }>, repositoryRoot: string = root): string[] {
  const notices = fs.readFileSync(path.join(repositoryRoot, "THIRD-PARTY-NOTICES.md"), "utf8");
  return packages.filter(({ name, version }) => !notices.includes(`\`${name}\` ${version}`)).map(({ name, version }) => `${name} ${version}`);
}

/** `file` relative to the repository when it is inside it, else as it is. */
function shown(file: string): string {
  const relative = path.relative(root, file);
  return relative.startsWith("..") ? file : relative;
}

function compile(entry: string, outfile: string, target: BinaryTarget, externals: readonly string[], metafile?: string): void {
  const bun = process.env["BUN"] ?? "bun";
  fs.mkdirSync(path.dirname(outfile), { recursive: true });
  const args = ["build", entry, "--compile", `--target=bun-${target}`, `--outfile=${outfile}`, ...externals.map((name) => `--external=${name}`)];
  if (metafile !== undefined) args.push(`--metafile=${metafile}`);
  const result = spawnSync(bun, args, { cwd: root, stdio: "inherit" });
  if (result.error !== undefined) throw new Error(`could not run ${bun}: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`${bun} ${args.join(" ")} exited with ${result.status ?? result.signal}`);
}

interface BuildOptions {
  readonly targets: readonly BinaryTarget[];
  readonly out: string;
  readonly fakes: boolean;
}

function parseArguments(argv: readonly string[]): BuildOptions {
  let targets: BinaryTarget[] = ["linux-x64"];
  let out = path.join(root, "build", "standalone");
  let fakes = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (argument === "--fakes") fakes = true;
    else if (argument === "--out") {
      out = path.resolve(argv[index + 1] ?? "");
      index += 1;
    } else if (argument === "--target") {
      const value = argv[index + 1] ?? "";
      index += 1;
      if (value === "all") targets = [...BINARY_TARGETS];
      else if ((BINARY_TARGETS as readonly string[]).includes(value)) targets = [value as BinaryTarget];
      else throw new Error(`unknown target ${JSON.stringify(value)}; use one of ${BINARY_TARGETS.join(", ")} or all`);
    } else throw new Error(`unknown argument ${JSON.stringify(argument)}`);
  }
  return { targets, out, fakes };
}

function main(argv: readonly string[]): void {
  const options = parseArguments(argv);
  const drivers = firstPartyDrivers();
  const sdks = pinnedSdks();
  fs.mkdirSync(options.out, { recursive: true });
  const work = fs.mkdtempSync(path.join(options.out, ".entry-"));
  try {
    const entry = path.join(work, "ari-driver.ts");
    fs.writeFileSync(entry, entrySource(root, drivers, sdks));
    for (const target of options.targets) {
      const outfile = path.join(options.out, target, executableName("ari-driver", target));
      const metafile = path.join(work, `${target}.json`);
      compile(entry, outfile, target, externalPackages(sdks), metafile);
      const packages = compiledPackages(metafile);
      const missing = packagesMissingFromNotices(packages);
      if (missing.length > 0) throw new Error(`${shown(outfile)} compiles in ${missing.join(", ")}, which THIRD-PARTY-NOTICES.md does not name; add each with its version and licence`);
      process.stdout.write(`build-binary: ${shown(outfile)} (${target}) serves ${drivers.join(", ")}, with ${packages.map(({ name, version }) => `${name} ${version}`).join(", ")} compiled in\n`);
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
  if (!options.fakes) return;
  const target = hostTarget();
  if (target === undefined) throw new Error(`--fakes needs a host platform among ${BINARY_TARGETS.join(", ")}; this is ${process.platform}-${process.arch}`);
  const fakes = [
    { source: "test/drivers/pi/fake-pi.ts", name: "pi" },
    { source: "test/drivers/acp/standalone-agent.ts", name: "standalone-acp-agent" },
  ];
  for (const fake of fakes) {
    const outfile = path.join(options.out, target, "fakes", executableName(fake.name, target));
    compile(path.join(root, fake.source), outfile, target, []);
    process.stdout.write(`build-binary: ${shown(outfile)} from ${fake.source}\n`);
  }
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`build-binary failed: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
