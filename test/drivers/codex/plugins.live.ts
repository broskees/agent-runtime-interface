// The Codex driver's `plugins` choice against the real `codex`, so a Codex
// that changes `plugin/installed`, `config/read` or the `plugins` override
// fails here; the gate's fake Codex cannot show it. Run it with
//
//   ARI_CODEX_BINARY=/path/to/codex pnpm run test:codex-live
//
// (`codex` on PATH by default). The "Codex plugins" workflow runs it each day;
// the gate does not. Everything is in a temp folder that is also Codex's home:
// it reads nobody's Codex setup, the API key is a made-up one, and no thread
// is started and no prompt sent. Each plugin brings one MCP server, and which
// servers Codex names shows which plugins it loaded.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { CodexConnection } from "../../../src/drivers/codex/connection.ts";
import { codexDriver } from "../../../src/drivers/codex/index.ts";
import type { CodexDriverConfig } from "../../../src/drivers/codex/index.ts";
import { CODEX_API_KEY_SECRET, CODEX_SECRET_NAMESPACE } from "../../../src/drivers/codex/instance.ts";
import type { SpawnRequest } from "../../../src/index.ts";
import { createCoordination, createNodeHostServices } from "../../../src/node/index.ts";

const CODEX = process.env["ARI_CODEX_BINARY"] ?? "codex";
const BOARD = "board@acme";
const ROTATE = "rotate@acme";

interface LiveCodex {
  /** The marketplace the two plugins were installed from. */
  readonly market: string;
  /** Rewrites the marketplace's file to offer `names`. */
  offer(names: readonly string[]): void;
  /** The plugins `plugins.list` gives, by id. */
  listed(): Promise<{ [id: string]: boolean }>;
  /** The plugins an app-server loads that starts as the driver starts a session's; `plugins` is the driver's config. */
  loaded(plugins: readonly string[] | undefined): Promise<string[]>;
}

/** Runs `check` with a Codex home that has `board@acme` and `rotate@acme` installed and on. */
async function withCodex(check: (codex: LiveCodex) => Promise<void>): Promise<void> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ari-codex-live-")));
  const market = path.join(root, "market");
  const cleanups: Array<() => Promise<void>> = [];
  const baseEnv = { PATH: process.env["PATH"] ?? "", HOME: root };

  const offer = (names: readonly string[]): void => {
    const plugins = names.map((name) => ({ name, source: { source: "local", path: `./plugins/${name}` }, policy: { installation: "AVAILABLE", authentication: "ON_USE" }, category: "Productivity" }));
    fs.writeFileSync(path.join(market, ".agents/plugins/marketplace.json"), JSON.stringify({ name: "acme", plugins }));
  };

  /** A driver instance whose managed profile makes the instance's state directory Codex's home. */
  const start = async (plugins: readonly string[] | undefined) => {
    const config: CodexDriverConfig = { ...codexDriver.defaultConfig(), binaryPath: CODEX, ...(plugins === undefined ? {} : { plugins: [...plugins] }) };
    const unused = async (): Promise<never> => Promise.reject(new Error("not used by this test"));
    const services = await createNodeHostServices<CodexDriverConfig>({
      hostRoot: path.join(root, "host"),
      instanceId: "codex-live",
      config: { get: async () => ({ config }) },
      attachments: { resolve: async () => null },
      hostTools: { mcpServerFor: unused },
      callbacks: { register: unused },
      coordination: createCoordination(),
      writeDiagnostic: () => undefined,
      baseEnv,
    });
    cleanups.push(() => services.dispose());
    const spawns: SpawnRequest[] = [];
    const host = { ...services, process: { ...services.process, spawn: (request: SpawnRequest) => (spawns.push(request), services.process.spawn(request)) } };
    await host.secrets.set(CODEX_SECRET_NAMESPACE, CODEX_API_KEY_SECRET, new TextEncoder().encode("sk-ari-live-test-not-a-key"));
    const instance = await codexDriver.create(host, { instanceId: "codex-live", config, environment: baseEnv });
    cleanups.push(() => instance.dispose());
    return { host, instance, spawns };
  };

  try {
    for (const name of ["board", "rotate"]) {
      const plugin = path.join(market, "plugins", name);
      fs.mkdirSync(path.join(plugin, ".codex-plugin"), { recursive: true });
      fs.writeFileSync(path.join(plugin, ".codex-plugin/plugin.json"), JSON.stringify({ name, version: "0.1.0", description: name, mcpServers: "./.mcp.json" }));
      fs.writeFileSync(path.join(plugin, ".mcp.json"), JSON.stringify({ mcpServers: { [`${name}-server`]: { command: "false" } } }));
    }
    fs.mkdirSync(path.join(market, ".agents/plugins"), { recursive: true });
    offer(["board", "rotate"]);
    const { host } = await start(undefined);
    const codex = (...args: string[]) => execFileSync(CODEX, args, { cwd: root, env: { ...baseEnv, CODEX_HOME: host.paths.stateDir }, stdio: "pipe" });
    codex("plugin", "marketplace", "add", market);
    codex("plugin", "add", BOARD);
    codex("plugin", "add", ROTATE);

    await check({
      market,
      offer,
      async listed() {
        const { instance } = await start([]);
        return Object.fromEntries((await instance.plugins!.list()).plugins.map(({ id, enabled }) => [id, enabled]));
      },
      async loaded(plugins) {
        const { host, instance, spawns } = await start(plugins);
        const session = await instance.openSession({});
        const spawn = spawns.filter((request) => request.args?.[0] === "app-server").at(-1)!;
        const connection = await CodexConnection.start(host, {
          spawn,
          optOutNotificationMethods: [],
          handshakeTimeoutMs: 60_000,
          handlers: { onNotification: () => undefined, onRequest: unusedRequest, onExit: () => undefined },
        });
        try {
          const { data } = await connection.client.mcpServerStatusList({});
          return data.map(({ name }) => name).filter((name) => name === "board-server" || name === "rotate-server").map((name) => name.replace("-server", "@acme")).sort();
        } finally {
          await connection.close();
          await session.close();
        }
      },
    });
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const unusedRequest = async (method: string): Promise<never> => Promise.reject(new Error(`unexpected request ${method}`));

test("Codex lists the installed plugins, and a session loads only the chosen ones", async () => {
  await withCodex(async (codex) => {
    assert.deepEqual(await codex.listed(), { [BOARD]: true, [ROTATE]: true });
    assert.deepEqual(await codex.loaded(undefined), [BOARD, ROTATE], "without the config Codex loads both");
    assert.deepEqual(await codex.loaded([ROTATE]), [ROTATE]);
    assert.deepEqual(await codex.loaded([]), []);
  });
});

for (const [what, breakMarket] of [
  ["is broken", ({ market }) => fs.writeFileSync(path.join(market, ".agents/plugins/marketplace.json"), "{")],
  ["is gone", ({ market }) => fs.rmSync(market, { recursive: true })],
  ["no longer offers it", ({ offer }) => offer(["rotate"])],
] as ReadonlyArray<readonly [string, (codex: LiveCodex) => void]>) {
  test(`a plugin left out stays off when its marketplace ${what}`, async () => {
    await withCodex(async (codex) => {
      breakMarket(codex);
      assert.equal((await codex.listed())[BOARD], undefined, "Codex does not list it");
      assert.deepEqual(await codex.loaded(undefined), [BOARD, ROTATE], "Codex still loads it on its own");
      assert.deepEqual(await codex.loaded([ROTATE]), [ROTATE]);
      assert.deepEqual(await codex.loaded([]), []);
    });
  });
}
