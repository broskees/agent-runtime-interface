// Every vendor SDK a first-party driver loads is compiled into the standalone
// `ari-driver` (scripts/build-binary.ts), so its driver runs with nothing
// installed beside the binary. With a PATH that holds no `node` and no `bun`
// (only, where a case says so, a fake `opencode` that answers `--version`),
// an environment of nothing but a temp HOME, and no SDK on disk:
//   - cursor reports ready, with the version of the pinned @cursor/sdk;
//   - opencode reports ready against a fake OpenCode 1.x and a fake 2.x, so
//     @opencode-ai/sdk and @opencode/client each load;
//   - muse loads @muse-code/sdk and reports only that the `muse` CLI is
//     missing;
//   - the binary names none of the SDKs' paths on this machine, so it cannot
//     load them from disk.
// No case reaches the network or starts an agent.
//
// The gate runs it after the binary build (`pnpm run test:binary`).

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { pinnedSdks } from "../../scripts/build-binary.ts";
import { OPENCODE_V1_MINIMUM_VERSION, OPENCODE_V2_MINIMUM_VERSION } from "../../src/drivers/opencode/config.ts";
import type { InstanceStatus } from "../../src/index.ts";
import { MUSE_SDK_PACKAGE } from "../../src/meta/muse.ts";
import { createCoordination, createNodeHostServices } from "../../src/node/index.ts";
import { startAriDriver } from "../../src/wire/index.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const ARI_DRIVER = path.join(ROOT, "build", "standalone", "linux-x64", "ari-driver");
const SDKS = pinnedSdks(ROOT);

const temporary: string[] = [];
after(() => {
  for (const directory of temporary) fs.rmSync(directory, { recursive: true, force: true });
});

function requireBinary(): void {
  assert.ok(fs.existsSync(ARI_DRIVER), `${path.relative(ROOT, ARI_DRIVER)} is missing; run \`pnpm run build:binary\` first`);
}

/** A temp root with an empty `bin/` (the whole PATH), `home/`, `project/` and the host's directory. */
function nodeFreeRoot(): { root: string; bin: string; project: string; env: { [name: string]: string } } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ari-standalone-sdks-")));
  temporary.push(root);
  const bin = path.join(root, "bin");
  const home = path.join(root, "home");
  const project = path.join(root, "project");
  for (const directory of [bin, home, project]) fs.mkdirSync(directory);
  const env = {
    PATH: bin,
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    XDG_STATE_HOME: path.join(home, ".local", "state"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
  };
  return { root, bin, project, env };
}

type Where = ReturnType<typeof nodeFreeRoot>;

/** Every file under `directory`, as paths relative to it. */
function filesUnder(directory: string): string[] {
  return fs.readdirSync(directory, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => path.relative(directory, path.join(entry.parentPath, entry.name)));
}

/** The status of one instance of `kind`, with its default config, served by the standalone ari-driver in `where`. */
async function statusOver(kind: string, where: Where): Promise<InstanceStatus> {
  const connection = await startAriDriver({ driver: kind, command: [ARI_DRIVER], env: where.env, cwd: where.project, envPolicy: { stripAmbient: [] } });
  const config = connection.driver.defaultConfig();
  const host = await createNodeHostServices<typeof config>({
    hostRoot: path.join(where.root, "host"),
    instanceId: `${kind}-standalone`,
    config: { get: async () => ({ config }) },
    attachments: { resolve: async () => null },
    hostTools: {},
    callbacks: { register: async (flowId) => ({ url: `http://127.0.0.1:9/${flowId}` }) },
    coordination: createCoordination(),
    writeDiagnostic: () => undefined,
    baseEnv: where.env,
  });
  try {
    const instance = await connection.driver.create(host, { instanceId: `${kind}-standalone`, config, environment: {} });
    try {
      return await instance.status();
    } finally {
      await instance.dispose();
    }
  } finally {
    await connection.close();
    await host.dispose();
  }
}

test("the standalone ari-driver names none of the vendor SDKs' paths on this machine", () => {
  requireBinary();
  const binary = fs.readFileSync(ARI_DRIVER);
  for (const sdk of Object.values(SDKS)) {
    assert.equal(binary.includes(sdk.directory), false, `${path.relative(ROOT, ARI_DRIVER)} names ${sdk.directory}`);
  }
});

test(`the standalone ari-driver's cursor driver reports ready with ${SDKS.cursor.name} ${SDKS.cursor.version} compiled in`, async () => {
  requireBinary();
  const where = nodeFreeRoot();
  assert.deepEqual(filesUnder(where.root), [], "no SDK on disk where the binary runs");
  const status = await statusOver("cursor", where);
  assert.equal(status.state, "ready", JSON.stringify(status));
  assert.equal(status.installed, true);
  assert.equal(status.version, SDKS.cursor.version);
});

for (const { version, sdk } of [
  { version: OPENCODE_V1_MINIMUM_VERSION, sdk: SDKS.opencodeV1 },
  { version: OPENCODE_V2_MINIMUM_VERSION, sdk: SDKS.opencodeV2 },
]) {
  test(`the standalone ari-driver's opencode driver reports ready against OpenCode ${version}, with ${sdk.name} ${sdk.version} compiled in`, async () => {
    requireBinary();
    const where = nodeFreeRoot();
    fs.writeFileSync(path.join(where.bin, "opencode"), `#!/bin/sh
case "$1" in
  --version) echo '${version}'; exit;;
esac
exit 1
`, { mode: 0o755 });
    assert.deepEqual(filesUnder(where.root), ["bin/opencode"], "no SDK on disk where the binary runs");
    const status = await statusOver("opencode", where);
    assert.equal(status.state, "ready", JSON.stringify(status));
    assert.equal(status.version, version);
  });
}

test(`the standalone ari-driver's muse driver loads ${SDKS.muse.name} ${SDKS.muse.version} and reports only the muse CLI missing`, async () => {
  requireBinary();
  const where = nodeFreeRoot();
  const status = await statusOver("muse", where);
  assert.equal(status.state, "unavailable", JSON.stringify(status));
  assert.equal(status.error?.code, "driver_unavailable");
  const message = status.error?.message ?? "";
  assert.ok(message.startsWith("Muse Code (muse) is not installed."), message);
  assert.equal(message.includes(MUSE_SDK_PACKAGE), false, message);
});
