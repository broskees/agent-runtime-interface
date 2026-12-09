// A Claude subagent's own transcript (its text, thinking and tool calls,
// each frame carrying the spawning Agent call's id as `parent_tool_use_id`)
// reaches the host as items under that call, never inside the parent's
// message, and a thread read from history yields the same tree.

import assert from "node:assert/strict";
import { test } from "node:test";
import { EventGrammar } from "../../../src/host/event-grammar.ts";
import { reduceEvents } from "../../../src/host/reducer.ts";
import type { AriEvent, Item, Subagent } from "../../../src/index.ts";
import { openClaudeRig, until } from "./rig.ts";

/** Where a subagent's record sits in the tree. */
function recordShape(subagent: Subagent): { [field: string]: unknown } {
  return { id: subagent.id, parentThreadId: subagent.parentThreadId, parentTurnId: subagent.parentTurnId, parentItemId: subagent.parentItemId };
}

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
    assert.equal(spawn.subagentId, undefined, "subagentId names an item's owner: the parent's own Agent call has none, and only the record's parentItemId links the call to its subagent");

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
    assert.equal(spawn.subagentId, undefined, "a task_started before the call never puts the subagent on the call");
    assert.equal(
      rig.log.events.some((event) => event.body.type === "item.upsert" && event.body.item.id === spawn.id && event.body.item.subagentId !== undefined),
      false,
      "no event ever names a subagent on the spawn call",
    );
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

test("a subagent's own Agent call nests: the call is the subagent's item, the nested subagent's items and record point to it, and history reads the same tree", async () => {
  const rig = await openClaudeRig();
  try {
    const thread = await rig.thread();
    const { turnId, native } = await rig.turn(thread.id, "Lead a team.");
    const lead = await native.startSubagent({ name: "lead" });
    await lead.say("LEAD_TEXT");
    const helper = await lead.startSubagent({ name: "helper" });
    await helper.say("HELPER_TEXT", "HELPER_THINKING");
    await helper.runTool("Read", { file_path: `${rig.cwd}/notes.txt` }, "HELPER_READ");
    await helper.finish("HELPER_REPORT");
    await lead.say("LEAD_AFTER");
    await lead.finish("LEAD_REPORT");
    await native.say("PARENT_TEXT");
    await native.complete();
    await rig.terminal(turnId);

    strictGrammar(rig.log.events);
    const live = reduceEvents(rig.log.events);
    const items = [...live.items.values()];
    const spawn = items.find((item) => item.kind === "subagent_spawn" && item.parentItemId === undefined)!;
    assert.equal(spawn.subagentId, undefined, "the root's spawn call has no owner");
    const leadRecord = [...live.subagents.values()].find((subagent) => subagent.parentItemId === spawn.id)!;
    const nested = items.find((item) => item.kind === "subagent_spawn" && item.parentItemId === spawn.id)!;
    assert.equal(nested.native.id, helper.toolUseId);
    assert.equal(nested.subagentId, leadRecord.id, "a spawn call inside a subagent carries that subagent, its owner");
    const helperRecord = [...live.subagents.values()].find((subagent) => subagent.parentItemId === nested.id)!;
    assert.ok(helperRecord !== undefined, "the nested subagent's record points to the lead's Agent call");
    assert.equal(helperRecord.parentTurnId, turnId);

    assert.deepEqual(
      items.filter((item) => item.parentItemId === spawn.id).map((item) => [item.kind, item.text ?? item.output, item.subagentId]),
      [
        ["assistant_message", "LEAD_TEXT", leadRecord.id],
        ["subagent_spawn", "HELPER_REPORT", leadRecord.id],
        ["assistant_message", "LEAD_AFTER", leadRecord.id],
      ],
    );
    assert.deepEqual(
      items.filter((item) => item.parentItemId === nested.id).map((item) => [item.kind, item.reasoning ?? item.text ?? item.output, item.subagentId, item.turnId, item.status]),
      [
        ["reasoning", "HELPER_THINKING", helperRecord.id, turnId, "completed"],
        ["assistant_message", "HELPER_TEXT", helperRecord.id, turnId, "completed"],
        ["file_read", "HELPER_READ", helperRecord.id, turnId, "completed"],
      ],
    );

    const snapshot = await rig.session.readSnapshot!(thread.id);
    assert.deepEqual(snapshot.items.map(shape), items.map(shape));
    assert.deepEqual(snapshot.subagents?.map(recordShape), [...live.subagents.values()].map(recordShape));

    const other = await rig.openAnother();
    const resumed = await other.session.resumeThread({ native: { handle: thread.handle! }, purpose: "history", policy: rig.policy() });
    const history = await other.session.readSnapshot!(resumed.id);
    assert.deepEqual(history.items.map(shape), items.map(shape));
  } finally {
    await rig.cleanup();
  }
});

test("a subagent whose frames come before its task_started waits for it, then lands under its call with its own id", async () => {
  const rig = await openClaudeRig();
  try {
    const thread = await rig.thread();
    const { turnId, native } = await rig.turn(thread.id, "Research the codebase.");
    const subagent = await native.startSubagent({ name: "researcher", startedLate: true });
    await subagent.say("EARLY_TEXT");
    await subagent.announce();
    await subagent.say("LATE_TEXT");
    await subagent.finish("CHILD_REPORT");
    await native.complete();
    await rig.terminal(turnId);

    strictGrammar(rig.log.events);
    const state = reduceEvents(rig.log.events);
    const items = [...state.items.values()];
    const spawn = items.find((item) => item.kind === "subagent_spawn")!;
    const record = [...state.subagents.values()][0]!;
    assert.equal(record.parentItemId, spawn.id);
    assert.deepEqual(
      items.filter((item) => item.parentItemId === spawn.id).map((item) => [item.kind, item.text, item.subagentId]),
      [
        ["assistant_message", "EARLY_TEXT", record.id],
        ["assistant_message", "LATE_TEXT", record.id],
      ],
    );
    assert.equal(deltas(rig.log.events).get(items.find((item) => item.text === "EARLY_TEXT")!.id), "EARLY_TEXT");
  } finally {
    await rig.cleanup();
  }
});
