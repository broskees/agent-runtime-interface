// Pi's slash commands: the list before a thread runs. Pi runs `/name` itself
// when a prompt starts with it, so the driver sends the text as it is.

import assert from "node:assert/strict";
import { test } from "node:test";
import { openPiTestRig } from "./rig.ts";

test("workspace.snapshot lists the folder's commands from a Pi with no session, MCP server or bridge", async () => {
  const rig = await openPiTestRig();
  try {
    assert.deepEqual((await rig.instance.workspace!.snapshot(rig.cwd)).commands, [{ name: "fix-tests", description: "Fix failing tests", source: "prompt" }]);
    const spawn = rig.host.spawns.at(-1)!;
    assert.deepEqual([spawn.args, spawn.cwd], [["--mode", "rpc", "--no-session", "--no-mcp"], rig.cwd]);
  } finally {
    await rig.close();
  }
});
