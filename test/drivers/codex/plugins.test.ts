// The Codex driver's `plugins` config: `plugin/installed`, and the `-c
// plugins={…}` override a session's app-server starts with.

import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { isAriError } from "../../../src/index.ts";
import type { PluginSummary } from "../../../src/drivers/codex/generated/protocol.ts";
import { codexRig } from "./rig.ts";
import type { CodexTestRig } from "./rig.ts";

let rig: CodexTestRig;
afterEach(() => rig.cleanup());

const plugin = (id: string, fields: Partial<PluginSummary> = {}): PluginSummary => ({ id, name: id.split("@")[0]!, installed: true, enabled: true, authPolicy: "ON_USE", installPolicy: "AVAILABLE", source: { type: "remote" }, ...fields });

/** The plugin arguments of the last app-server a session started. */
const lastArgs = (): readonly string[] | undefined => rig.host.spawns.filter((spawn) => spawn.args?.[0] === "app-server").at(-1)!.args;

async function withPlugins(plugins: readonly string[] | undefined, extraArgs?: readonly string[]): Promise<void> {
  rig = await codexRig({ config: { ...(plugins === undefined ? {} : { plugins }), ...(extraArgs === undefined ? {} : { extraArgs }) } });
  rig.world.marketplaces = [
    { name: "acme", plugins: [plugin("board@acme", { localVersion: "0.1.0" }), plugin("rotate@acme", { enabled: false }), plugin("offered@acme", { installed: false })] },
    { name: "corp", plugins: [plugin("policy@corp", { availability: "DISABLED_BY_ADMIN", enabled: false })] },
  ];
}

test("plugins.list gives the installed plugins with Codex's own setting, from an app-server without the choice", async () => {
  await withPlugins([]);
  assert.deepEqual(await rig.instance.plugins!.list({ cwd: rig.cwd }), {
    plugins: [
      { id: "board@acme", name: "board", version: "0.1.0", enabled: true },
      { id: "rotate@acme", name: "rotate", enabled: false },
      { id: "policy@corp", name: "policy", enabled: false, locked: true },
    ],
  });
  assert.deepEqual(rig.requests("plugin/installed").at(-1), { cwds: [rig.cwd] });
  assert.deepEqual(lastArgs(), ["app-server"]);
});

test("a chosen list starts a session's app-server with every switch in one table, before the config's own arguments", async () => {
  await withPlugins(["rotate@acme", "gone@acme"], ["-c", "model_reasoning_summary=detailed"]);
  await rig.open();
  assert.deepEqual(lastArgs(), ["app-server", "-c", 'plugins={_default={enabled=false}, "board@acme"={enabled=false}, "rotate@acme"={enabled=true}}', "-c", "model_reasoning_summary=detailed"]);
});

test("without the config Codex's own settings decide: no list is read and no argument is added", async () => {
  await withPlugins(undefined);
  await rig.open();
  assert.deepEqual(lastArgs(), ["app-server"]);
  assert.equal(rig.requests("plugin/installed").length, 0);
});

test("a list Codex cannot give opens no session, so no plugin outside the choice loads", async () => {
  await withPlugins([]);
  rig.world.listsPlugins = false;
  await assert.rejects(rig.open(), (error: unknown) => isAriError(error) && /plugin store cannot be read/.test(error.message));
});

for (const [what, marketplaceLoadErrors] of [
  ["whose marketplace file is broken", [{ marketplacePath: "/market/marketplace.json", message: "invalid marketplace file" }]],
  ["whose marketplace is gone or no longer offers it", []],
] as const) {
  test(`a plugin config.toml turns on, ${what}, is switched though Codex does not list it`, async () => {
    await withPlugins(["rotate@acme", "kept@lost"]);
    rig.world.marketplaceLoadErrors = [...marketplaceLoadErrors];
    rig.world.configuredPlugins = { _default: { enabled: true }, "board@acme": { enabled: true }, "policy@corp": { enabled: true }, "left@lost": { enabled: true }, "kept@lost": { enabled: true } };
    await rig.open();
    // policy@corp is the organisation's decision and gets no switch.
    assert.deepEqual(lastArgs(), ["app-server", "-c", 'plugins={_default={enabled=false}, "board@acme"={enabled=false}, "rotate@acme"={enabled=true}, "left@lost"={enabled=false}, "kept@lost"={enabled=true}}']);
  });
}

test("a config Codex cannot read opens no session, so no plugin it turns on loads", async () => {
  await withPlugins([]);
  rig.world.answersConfigRead = false;
  await assert.rejects(rig.open(), (error: unknown) => isAriError(error) && /config\/read/.test(error.message));
});

test("workspace.snapshot leaves out the skills of a plugin the choice leaves out", async () => {
  await withPlugins(["rotate@acme"]);
  rig.world.pluginSkills = [{ name: "board-status", pluginId: "board@acme" }, { name: "rotate-now", pluginId: "rotate@acme" }];
  assert.deepEqual((await rig.instance.workspace!.snapshot(rig.cwd)).commands.map(({ name }) => name), ["review", "fix-bug", "rotate-now"]);
});
