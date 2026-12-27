// Claude Code's slash commands: the list before a thread runs, and the
// descriptions of the list a thread reports.

import assert from "node:assert/strict";
import { test } from "node:test";
import { openClaudeRig, until } from "./rig.ts";

const SHIP = { name: "ship", description: "Ship the change", argumentHint: "<branch>" };
const COMPACT = { name: "compact", description: "Compact the conversation" };

test("workspace.snapshot lists the folder's commands from a query with no prompt, hook, tool or MCP server, closed at once", async () => {
  const rig = await openClaudeRig();
  try {
    const snapshot = await rig.instance.workspace!.snapshot(rig.cwd);
    assert.deepEqual(snapshot, { commands: [COMPACT, SHIP], skills: [], options: [] });
    const query = rig.world.queries.at(-1)!;
    assert.equal(query.alive, false);
    const { cwd, settings, settingSources, tools, mcpServers, strictMcpConfig, persistSession } = query.options;
    assert.deepEqual({ cwd, settings, settingSources, tools, mcpServers, strictMcpConfig, persistSession }, { cwd: rig.cwd, settings: { disableAllHooks: true }, settingSources: undefined, tools: [], mcpServers: {}, strictMcpConfig: true, persistSession: false });
  } finally {
    await rig.cleanup();
  }
});

test("workspace.snapshot keeps the instance's settingSources", async () => {
  const rig = await openClaudeRig({ config: { settingSources: ["user"] } });
  try {
    assert.deepEqual((await rig.instance.workspace!.snapshot(rig.cwd)).commands, [COMPACT]);
    assert.deepEqual(rig.world.queries.at(-1)!.options.settingSources, ["user"]);
  } finally {
    await rig.cleanup();
  }
});

test("a thread's commands carry the descriptions Claude Code gave at its start; a name it did not describe goes alone", async () => {
  const rig = await openClaudeRig();
  try {
    const thread = await rig.thread();
    await rig.simpleTurn(thread.id, "/compact");
    const event = await until(() => rig.log.find((candidate) => candidate.body.type === "commands.updated"), "commands.updated");
    assert.deepEqual(event.body, { type: "commands.updated", commands: [COMPACT, { name: "goal" }] });
  } finally {
    await rig.cleanup();
  }
});
