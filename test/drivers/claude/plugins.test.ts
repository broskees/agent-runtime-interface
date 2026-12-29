// The Claude driver's `plugins` config: Claude Code's own list, and the
// `enabledPlugins` each query starts with.

import assert from "node:assert/strict";
import { test } from "node:test";
import { isAriError } from "../../../src/index.ts";
import { claudePlugins } from "../../../src/drivers/claude/plugins.ts";
import { openClaudeRig } from "./rig.ts";

// The rows Claude Code 2.1.358 prints: one per scope, and its own built-in ones.
const BOARD = { id: "board@acme", version: "0.1.0", scope: "user", enabled: true, installPath: "/plugins/board" };
const ROTATE = { id: "rotate@acme", version: "0.5.0", scope: "user", enabled: false, installPath: "/plugins/rotate" };
const POLICY = { id: "policy@corp", version: "unknown", scope: "managed", enabled: true, installPath: "/plugins/policy", displayName: "Corp policy", summary: "Guards your organization's policy" };
const SYNCED = { id: "audit@synced", version: "2", scope: "synced", enabled: true, installPath: "/plugins/audit", requiredByOrganization: true };
const BUILT_IN = { id: "cc-plugin-verbs@builtin", version: "unknown", scope: "user", enabled: true, displayName: "Spinner verbs" };
const ROWS = [BOARD, { ...BOARD, scope: "project", projectPath: "/w" }, ROTATE, POLICY, SYNCED, BUILT_IN];

test("plugins.list gives each installed plugin once, with Claude Code's own setting; what the organisation requires is locked", async () => {
  const rig = await openClaudeRig({ config: { plugins: ["rotate@acme"] } });
  try {
    rig.world.plugins = ROWS;
    assert.deepEqual(await rig.instance.plugins!.list({ cwd: rig.cwd }), {
      plugins: [
        { id: "board@acme", name: "board", version: "0.1.0", enabled: true },
        { id: "rotate@acme", name: "rotate", version: "0.5.0", enabled: false },
        { id: "policy@corp", name: "Corp policy", description: "Guards your organization's policy", enabled: true, locked: true },
        { id: "audit@synced", name: "audit", version: "2", enabled: true, locked: true },
      ],
    });
    assert.deepEqual(rig.world.pluginListCwds.at(-1), rig.cwd);
  } finally {
    await rig.cleanup();
  }
});

test("a chosen list is every query's enabledPlugins, read in the thread's directory; the commands list keeps it", async () => {
  const rig = await openClaudeRig({ config: { plugins: ["rotate@acme", "gone@acme"] } });
  try {
    rig.world.plugins = ROWS;
    const enabledPlugins = { "board@acme": false, "rotate@acme": true };
    const thread = await rig.thread();
    await rig.simpleTurn(thread.id, "hello");
    assert.deepEqual(rig.world.queries.at(-1)!.options.settings, { enabledPlugins });
    assert.deepEqual(rig.world.pluginListCwds.at(-1), rig.cwd);
    await rig.instance.workspace!.snapshot(rig.cwd);
    assert.deepEqual(rig.world.queries.at(-1)!.options.settings, { disableAllHooks: true, enabledPlugins });
  } finally {
    await rig.cleanup();
  }
});

test("without the config Claude Code's own settings decide: no list is read and no setting is sent", async () => {
  const rig = await openClaudeRig();
  try {
    rig.world.plugins = ROWS;
    const thread = await rig.thread();
    await rig.simpleTurn(thread.id, "hello");
    assert.equal(rig.world.queries.at(-1)!.options.settings, undefined);
    assert.deepEqual(rig.world.pluginListCwds, []);
  } finally {
    await rig.cleanup();
  }
});

for (const [what, answer] of [["fails", { code: 1, stdout: "" }], ["prints something else", { code: 0, stdout: "No plugins installed." }]] as const) {
  test(`a list that ${what} starts no query, so no plugin outside the choice loads`, async () => {
    const rig = await openClaudeRig({ config: { plugins: [] } });
    try {
      rig.world.plugins = answer;
      const before = rig.world.queries.length;
      await assert.rejects(rig.thread().then((thread) => rig.simpleTurn(thread.id, "hello")), (error: unknown) => isAriError(error) && /plugins cannot be read/.test(error.message));
      assert.equal(rig.world.queries.length, before);
    } finally {
      await rig.cleanup();
    }
  });
}

test("a row without the documented fields is not a list", () => {
  assert.equal(claudePlugins(JSON.stringify([{ name: "board" }])), null);
  assert.equal(claudePlugins("{}"), null);
  assert.deepEqual(claudePlugins("[]"), []);
});
