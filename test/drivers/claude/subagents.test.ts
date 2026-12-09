// A Claude subagent's own transcript (its text, thinking and tool calls,
// each frame carrying the spawning Agent call's id as `parent_tool_use_id`)
// reaches the host as items under that call, never inside the parent's
// message, and a thread read from history yields the same tree.

import assert from "node:assert/strict";
import { test } from "node:test";
import { EventGrammar } from "../../../src/host/event-grammar.ts";
import { reduceEvents } from "../../../src/host/reducer.ts";
import type { AriEvent, Item } from "../../../src/index.ts";
import { openClaudeRig, until } from "./rig.ts";

/** Where an item sits in the tree, and what it says. */
function shape(item: Item): { [field: string]: unknown } {
  return {
    id: item.id,
    kind: item.kind,
    status: item.status,
    turnId: item.turnId,
    parentItemId: item.parentItemId,
    subagentId: item.subagentId,
    text: item.text,
    reasoning: item.reasoning,
    output: item.output,
  };
}

function strictGrammar(events: readonly AriEvent[]): void {
  const grammar = new EventGrammar({ mode: "strict" });
  for (const event of events) grammar.observe(event);
}

/** The chunks streamed into each item, by item id. */
function deltas(events: readonly AriEvent[]): Map<string, string> {
  const streamed = new Map<string, string>();
  for (const event of events) if (event.body.type === "item.delta") streamed.set(event.body.itemId, (streamed.get(event.body.itemId) ?? "") + event.body.chunk);
  return streamed;
}

test("a foreground subagent's thinking, text and tool call arrive as items under its Agent call, and none of it reaches the parent's message", async () => {
  const rig = await openClaudeRig();
  try {
    const thread = await rig.thread();
    const { turnId, native } = await rig.turn(thread.id, "Research the codebase.");
    const subagent = await native.startSubagent({ name: "researcher" });
    await subagent.say("CHILD_TEXT", "CHILD_THINKING");
    await subagent.runTool("Read", { file_path: `${rig.cwd}/notes.txt` }, "CHILD_READ");
    await subagent.finish("CHILD_REPORT");
    await native.say("PARENT_TEXT");
    await native.complete();
    await rig.terminal(turnId);

    const query = rig.world.calls.find((call) => call.kind === "query");
    assert.ok(query?.kind === "query" && query.options.forwardSubagentText === true, "the driver asks Claude Code to forward subagent text");
    strictGrammar(rig.log.events);
    const state = reduceEvents(rig.log.events);
    const items = [...state.items.values()];
    const spawn = items.find((item) => item.kind === "subagent_spawn")!;
    assert.equal(spawn.native.id, subagent.toolUseId);
    assert.equal(state.subagents.size, 1);
    const record = [...state.subagents.values()][0]!;
    assert.equal(record.parentItemId, spawn.id, "the subagent points to the Agent call that spawned it");
    assert.equal(record.parentTurnId, turnId);
    assert.equal(spawn.subagentId, record.id, "the Agent call names its subagent");

    const children = items.filter((item) => item.parentItemId === spawn.id);
    assert.deepEqual(
      children.map((item) => [item.kind, item.reasoning ?? item.text ?? item.output, item.subagentId, item.turnId, item.status]),
      [
        ["reasoning", "CHILD_THINKING", record.id, turnId, "completed"],
        ["assistant_message", "CHILD_TEXT", record.id, turnId, "completed"],
        ["file_read", "CHILD_READ", record.id, turnId, "completed"],
      ],
    );
    const streamed = deltas(rig.log.events);
    assert.equal(streamed.get(children[0]!.id), "CHILD_THINKING", "the subagent's thinking streams into its own item");
    assert.equal(streamed.get(children[1]!.id), "CHILD_TEXT", "the subagent's text streams into its own item");

    const parentMessages = items.filter((item) => item.kind === "assistant_message" && item.parentItemId === undefined);
    assert.deepEqual(parentMessages.map((item) => item.text), ["PARENT_TEXT"]);
    for (const message of parentMessages) assert.doesNotMatch(streamed.get(message.id) ?? "", /CHILD/);
  } finally {
    await rig.cleanup();
  }
});

test("a subagent whose task_started comes before its Agent call is still linked to that call", async () => {
  const rig = await openClaudeRig();
  try {
    const thread = await rig.thread();
    const { turnId, native } = await rig.turn(thread.id, "Research the codebase.");
    const subagent = await native.startSubagent({ name: "researcher", startedFirst: true });
    await subagent.say("CHILD_TEXT");
    await subagent.finish("CHILD_REPORT");
    await native.say("PARENT_TEXT");
    await native.complete();
    await rig.terminal(turnId);

    strictGrammar(rig.log.events);
    const state = reduceEvents(rig.log.events);
    const items = [...state.items.values()];
    const spawn = items.find((item) => item.kind === "subagent_spawn")!;
    const record = [...state.subagents.values()][0]!;
    assert.equal(record.parentItemId, spawn.id);
    assert.equal(spawn.subagentId, record.id);
    assert.deepEqual(
      items.filter((item) => item.parentItemId === spawn.id).map((item) => [item.kind, item.text, item.subagentId]),
      [["assistant_message", "CHILD_TEXT", record.id]],
    );
  } finally {
    await rig.cleanup();
  }
});

test("a background subagent streaming while the parent streams keeps its own stream, and its items after the turn stay under the spawn", async () => {
  const rig = await openClaudeRig();
  try {
    const thread = await rig.thread();
    const { turnId, native } = await rig.turn(thread.id, "Watch the build.");
    const subagent = await native.startSubagent({ name: "watcher", background: true });
    // The parent's message starts, the subagent streams a whole message, then the parent's text streams.
    await native.sayAround("PARENT_TEXT", () => subagent.say("CHILD_TEXT"));
    await native.complete();
    await rig.terminal(turnId);
    await subagent.say("CHILD_AFTER");
    await subagent.finish("CHILD_REPORT");
    await until(() => reduceEvents(rig.log.events).subagents.values().next().value?.status === "completed", "the subagent to complete");

    strictGrammar(rig.log.events);
    const state = reduceEvents(rig.log.events);
    const items = [...state.items.values()];
    const spawn = items.find((item) => item.kind === "subagent_spawn")!;
    const record = [...state.subagents.values()][0]!;
    assert.equal(record.parentItemId, spawn.id);
    assert.deepEqual([...state.turns.keys()], [turnId], "the subagent's frames after the turn start no turn of their own");
    assert.deepEqual(
      items.filter((item) => item.parentItemId === spawn.id).map((item) => [item.kind, item.text, item.subagentId, item.turnId, item.status]),
      [
        ["assistant_message", "CHILD_TEXT", record.id, turnId, "completed"],
        ["assistant_message", "CHILD_AFTER", record.id, turnId, "completed"],
      ],
    );
    const parentMessages = items.filter((item) => item.kind === "assistant_message" && item.parentItemId === undefined);
    assert.deepEqual(parentMessages.map((item) => item.text), ["PARENT_TEXT"]);
    const streamed = deltas(rig.log.events);
    assert.equal(streamed.get(parentMessages[0]!.id), "PARENT_TEXT");
  } finally {
    await rig.cleanup();
  }
});

test("a thread read for history yields the same tree as the live events, in this session and in another", async () => {
  const rig = await openClaudeRig();
  try {
    const thread = await rig.thread();
    const { turnId, native } = await rig.turn(thread.id, "Research the codebase.");
    const subagent = await native.startSubagent({ name: "researcher" });
    await subagent.say("CHILD_TEXT", "CHILD_THINKING");
    await subagent.runTool("Read", { file_path: `${rig.cwd}/notes.txt` }, "CHILD_READ");
    await subagent.finish("CHILD_REPORT");
    await native.say("PARENT_TEXT");
    await native.complete();
    await rig.terminal(turnId);

    const live = reduceEvents(rig.log.events);
    const liveItems = [...live.items.values()];
    const spawn = liveItems.find((item) => item.kind === "subagent_spawn")!;
    const snapshot = await rig.session.readSnapshot!(thread.id);
    assert.deepEqual(snapshot.items.map(shape), liveItems.map(shape));
    assert.deepEqual(
      snapshot.subagents?.map((each) => [each.id, each.parentItemId, each.parentTurnId]),
      [...live.subagents.values()].map((each) => [each.id, spawn.id, turnId]),
    );

    const other = await rig.openAnother();
    const resumed = await other.session.resumeThread({ native: { handle: thread.handle! }, purpose: "history", policy: rig.policy() });
    const history = await other.session.readSnapshot!(resumed.id);
    assert.deepEqual(history.items.map(shape), liveItems.map(shape));
  } finally {
    await rig.cleanup();
  }
});
