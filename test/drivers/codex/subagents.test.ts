// A Codex child agent runs on its own native thread. Its items and deltas
// (carrying the child's thread and turn ids) reach the host as items under
// the spawnAgent call that started it, never inside the parent's message;
// the subagent points to that call, even after later collab calls name it;
// and a resumed thread's replay and its snapshot yield the same tree.

import assert from "node:assert/strict";
import { test } from "node:test";
import { EventGrammar } from "../../../src/host/event-grammar.ts";
import { reduceEvents } from "../../../src/host/reducer.ts";
import type { AriEvent, Item, Subagent } from "../../../src/index.ts";
import type { CodexChildAgent, CodexNativeTurn } from "./fake-app-server.ts";
import { codexRig, policy } from "./rig.ts";
import type { CodexTestRig, OpenedCodexSession } from "./rig.ts";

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

let keys = 0;

async function startTurn(rig: CodexTestRig, opened: OpenedCodexSession, threadId: string, text: string): Promise<{ turnId: string; native: CodexNativeTurn }> {
  keys += 1;
  const started = await opened.session.startTurn({ threadId, clientTurnKey: `subagents-${keys}`, intent: "start", content: [{ type: "text", text }] });
  if (started.status !== "accepted") throw new Error(`startTurn answered ${JSON.stringify(started)}`);
  return { turnId: started.turnId, native: await rig.nextTurn() };
}

/** The child's own work: reasoning, a message and a command, then its turn ends. */
async function childWorks(child: CodexChildAgent): Promise<void> {
  await child.turn.reason("CHILD_REASONING");
  await child.turn.say("CHILD_TEXT");
  await child.turn.runTool({ name: "cat", input: { file: "notes.txt" }, output: "CHILD_OUTPUT" });
  await child.turn.complete();
}

test("a spawned agent's reasoning, message and command arrive as items under the spawnAgent call, the subagent keeps that link after a wait, and none of its text reaches the parent's message", async () => {
  const rig = await codexRig();
  try {
    const opened = await rig.open();
    const thread = await opened.session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd) });
    const { turnId, native } = await startTurn(rig, opened, thread.id, "Research the codebase.");
    const child = await native.spawnAgent("researcher");
    await childWorks(child);
    await native.waitAgent(child);
    await native.say("PARENT_TEXT");
    await native.complete();
    await opened.until(() => opened.bodies("turn.terminal").find((body) => body.turnId === turnId), "the turn's terminal");

    strictGrammar(opened.events);
    const state = reduceEvents(opened.events);
    const items = [...state.items.values()];
    const spawn = items.find((item) => item.kind === "subagent_spawn")!;
    assert.equal(state.subagents.size, 1);
    const record = [...state.subagents.values()][0]!;
    assert.equal(record.parentItemId, spawn.id, "the subagent points to the spawnAgent call, also after the wait call named it");
    assert.equal(record.parentTurnId, turnId);
    assert.equal(spawn.subagentId, undefined, "subagentId names an item's owner: the parent's own spawn call has none, and only the record's parentItemId links the call to its child");
    const linked = opened.bodies("subagent.upsert").flatMap((body) => (body.subagent.parentItemId === undefined ? [] : [body.subagent.parentItemId]));
    assert.deepEqual([...new Set(linked)], [spawn.id], "no collab call but the spawn ever becomes the subagent's parent");
    const wait = items.find((item) => item.tool?.name === "agents.wait")!;
    assert.equal(wait.parentItemId, undefined, "the wait call is the parent's own item");

    const children = items.filter((item) => item.parentItemId === spawn.id);
    assert.deepEqual(
      children.map((item) => [item.kind, item.reasoning ?? item.text ?? item.output, item.subagentId, item.turnId, item.status]),
      [
        ["reasoning", "CHILD_REASONING", record.id, turnId, "completed"],
        ["assistant_message", "CHILD_TEXT", record.id, turnId, "completed"],
        ["command_execution", "CHILD_OUTPUT", record.id, turnId, "completed"],
      ],
    );
    const streamed = deltas(opened.events);
    assert.deepEqual(
      children.map((item) => streamed.get(item.id)),
      ["CHILD_REASONING", "CHILD_TEXT", "CHILD_OUTPUT"],
      "the child's deltas stream into its own items",
    );

    const parentMessages = items.filter((item) => item.kind === "assistant_message" && item.parentItemId === undefined);
    assert.deepEqual(parentMessages.map((item) => item.text), ["PARENT_TEXT"]);
    for (const message of parentMessages) assert.doesNotMatch(streamed.get(message.id) ?? "", /CHILD/);
  } finally {
    await rig.cleanup();
  }
});

test("a subagent first seen in a subAgentActivity item is linked to the spawnAgent call once the call names it", async () => {
  const rig = await codexRig();
  try {
    const opened = await rig.open();
    const thread = await opened.session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd) });
    const { turnId, native } = await startTurn(rig, opened, thread.id, "Research the codebase.");
    const child = await native.spawnAgent("researcher", { activityFirst: true });
    await child.turn.say("CHILD_TEXT");
    await child.turn.complete();
    await native.waitAgent(child);
    await native.complete();
    await opened.until(() => opened.bodies("turn.terminal").find((body) => body.turnId === turnId), "the turn's terminal");

    strictGrammar(opened.events);
    const state = reduceEvents(opened.events);
    const items = [...state.items.values()];
    const spawn = items.find((item) => item.kind === "subagent_spawn")!;
    const record = [...state.subagents.values()][0]!;
    assert.equal(state.subagents.size, 1);
    assert.equal(record.parentItemId, spawn.id);
    assert.deepEqual(
      items.filter((item) => item.parentItemId === spawn.id).map((item) => [item.kind, item.text, item.subagentId]),
      [["assistant_message", "CHILD_TEXT", record.id]],
    );
  } finally {
    await rig.cleanup();
  }
});

test("a resumed thread's replay and its snapshot yield the same tree as the live events", async () => {
  const rig = await codexRig();
  try {
    const opened = await rig.open();
    const thread = await opened.session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd) });
    const { turnId, native } = await startTurn(rig, opened, thread.id, "Research the codebase.");
    const child = await native.spawnAgent("researcher");
    await childWorks(child);
    await native.waitAgent(child);
    await native.say("PARENT_TEXT");
    await native.complete();
    await opened.until(() => opened.bodies("turn.terminal").find((body) => body.turnId === turnId), "the turn's terminal");
    const live = [...reduceEvents(opened.events).items.values()].map(shape);
    assert.ok(live.some((item) => item["parentItemId"] !== undefined), "the live tree has the child's items");

    const snapshot = await opened.session.readSnapshot!(thread.id);
    assert.deepEqual(snapshot.items.map(shape), live);

    // Another session replays the thread once the first lets it go: Codex lets one process write a thread.
    await opened.session.close();
    const second = await rig.open();
    const resumed = await second.session.resumeThread({ native: { handle: thread.handle! }, policy: policy(rig.cwd) });
    await second.until(() => (reduceEvents(second.events).items.size >= live.length ? true : undefined), "the replayed items");
    strictGrammar(second.events);
    assert.equal(resumed.id, thread.id);
    assert.deepEqual([...reduceEvents(second.events).items.values()].map(shape), live);
  } finally {
    await rig.cleanup();
  }
});

test("a child's own spawnAgent call nests: the call is the child's item, the grandchild's items and record point to it, and replay and snapshot read the same tree", async () => {
  const rig = await codexRig();
  try {
    const opened = await rig.open();
    const thread = await opened.session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd) });
    const { turnId, native } = await startTurn(rig, opened, thread.id, "Lead a team.");
    const child = await native.spawnAgent("lead");
    await child.turn.say("CHILD_TEXT");
    const grandchild = await child.turn.spawnAgent("helper");
    await grandchild.turn.reason("GRANDCHILD_REASONING");
    await grandchild.turn.say("GRANDCHILD_TEXT");
    await grandchild.turn.complete();
    await child.turn.waitAgent(grandchild);
    await child.turn.complete();
    await native.waitAgent(child);
    await native.say("PARENT_TEXT");
    await native.complete();
    await opened.until(() => opened.bodies("turn.terminal").find((body) => body.turnId === turnId), "the turn's terminal");

    strictGrammar(opened.events);
    const state = reduceEvents(opened.events);
    const items = [...state.items.values()];
    const spawn = items.find((item) => item.kind === "subagent_spawn" && item.parentItemId === undefined)!;
    assert.equal(spawn.subagentId, undefined, "the root's spawn call has no owner");
    const childRecord = [...state.subagents.values()].find((subagent) => subagent.parentItemId === spawn.id)!;
    const nested = items.find((item) => item.kind === "subagent_spawn" && item.parentItemId === spawn.id)!;
    assert.ok(nested !== undefined, "the child's spawnAgent call is an item of the child's transcript");
    assert.equal(nested.subagentId, childRecord.id, "a spawn call inside a subagent carries that subagent, its owner");
    const grandRecord = [...state.subagents.values()].find((subagent) => subagent.parentItemId === nested.id);
    assert.ok(grandRecord !== undefined, "the grandchild's record points to the child's spawn call");
    assert.equal(grandRecord.parentTurnId, turnId);
    assert.equal(state.subagents.size, 2);

    assert.deepEqual(
      items.filter((item) => item.parentItemId === spawn.id).map((item) => [item.kind, item.text ?? item.tool?.name, item.subagentId]),
      [
        ["assistant_message", "CHILD_TEXT", childRecord.id],
        ["subagent_spawn", "agents.spawnAgent", childRecord.id],
        ["tool_call", "agents.wait", childRecord.id],
      ],
    );
    const grandItems = items.filter((item) => item.parentItemId === nested.id);
    assert.deepEqual(
      grandItems.map((item) => [item.kind, item.reasoning ?? item.text, item.subagentId, item.turnId, item.status]),
      [
        ["reasoning", "GRANDCHILD_REASONING", grandRecord.id, turnId, "completed"],
        ["assistant_message", "GRANDCHILD_TEXT", grandRecord.id, turnId, "completed"],
      ],
    );
    const streamed = deltas(opened.events);
    assert.deepEqual(grandItems.map((item) => streamed.get(item.id)), ["GRANDCHILD_REASONING", "GRANDCHILD_TEXT"], "the grandchild's deltas stream into its own items");

    const live = items.map(shape);
    const liveRecords = [...state.subagents.values()].map(recordShape);
    const snapshot = await opened.session.readSnapshot!(thread.id);
    assert.deepEqual(snapshot.items.map(shape), live);
    assert.deepEqual(snapshot.subagents?.map(recordShape), liveRecords);

    await opened.session.close();
    const second = await rig.open();
    await second.session.resumeThread({ native: { handle: thread.handle! }, policy: policy(rig.cwd) });
    await second.until(() => (reduceEvents(second.events).items.size >= live.length ? true : undefined), "the replayed items");
    strictGrammar(second.events);
    const replayed = reduceEvents(second.events);
    assert.deepEqual([...replayed.items.values()].map(shape), live);
    assert.deepEqual([...replayed.subagents.values()].map(recordShape), liveRecords);
  } finally {
    await rig.cleanup();
  }
});

test("a child whose first frames come before the spawnAgent call names it waits for the call, then lands under it", async () => {
  const rig = await codexRig();
  try {
    const opened = await rig.open();
    const thread = await opened.session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd) });
    const { turnId, native } = await startTurn(rig, opened, thread.id, "Research the codebase.");
    const child = await native.spawnAgent("eager", { beforeCall: (early) => early.turn.say("EARLY_TEXT") });
    await child.turn.say("LATE_TEXT");
    await child.turn.complete();
    await native.complete();
    await opened.until(() => opened.bodies("turn.terminal").find((body) => body.turnId === turnId), "the turn's terminal");

    strictGrammar(opened.events);
    const state = reduceEvents(opened.events);
    const items = [...state.items.values()];
    const spawn = items.find((item) => item.kind === "subagent_spawn")!;
    const record = [...state.subagents.values()][0]!;
    assert.equal(record.parentItemId, spawn.id);
    assert.deepEqual(
      items.filter((item) => item.subagentId === record.id).map((item) => [item.text, item.parentItemId, item.turnId]),
      [
        ["EARLY_TEXT", spawn.id, turnId],
        ["LATE_TEXT", spawn.id, turnId],
      ],
      "nothing of the child is lost or left outside its call",
    );
    assert.equal(deltas(opened.events).get(items.find((item) => item.text === "EARLY_TEXT")!.id), "EARLY_TEXT");
  } finally {
    await rig.cleanup();
  }
});

test("one spawnAgent call that starts two children: each has a record pointing to the call and its own items under it, live and in a snapshot", async () => {
  const rig = await codexRig();
  try {
    const opened = await rig.open();
    const thread = await opened.session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd) });
    const { turnId, native } = await startTurn(rig, opened, thread.id, "Split the work.");
    const [first, second] = await native.spawnAgents(["one", "two"]);
    await first!.turn.say("ONE_TEXT");
    await second!.turn.say("TWO_TEXT");
    await first!.turn.complete();
    await second!.turn.complete();
    await native.complete();
    await opened.until(() => opened.bodies("turn.terminal").find((body) => body.turnId === turnId), "the turn's terminal");

    strictGrammar(opened.events);
    const state = reduceEvents(opened.events);
    const items = [...state.items.values()];
    const spawn = items.find((item) => item.kind === "subagent_spawn")!;
    assert.equal(spawn.subagentId, undefined);
    const records = [...state.subagents.values()];
    assert.deepEqual(records.map((record) => record.parentItemId), [spawn.id, spawn.id]);
    assert.deepEqual(
      items.filter((item) => item.parentItemId === spawn.id).map((item) => [item.text, item.subagentId]),
      [
        ["ONE_TEXT", records[0]!.id],
        ["TWO_TEXT", records[1]!.id],
      ],
    );
    const snapshot = await opened.session.readSnapshot!(thread.id);
    assert.deepEqual(snapshot.items.map(shape), items.map(shape));
    assert.deepEqual(snapshot.subagents?.map(recordShape), records.map(recordShape));
  } finally {
    await rig.cleanup();
  }
});
