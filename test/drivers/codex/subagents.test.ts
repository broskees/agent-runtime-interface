// A Codex child agent runs on its own native thread. Its items and deltas
// (carrying the child's thread and turn ids) reach the host as items under
// the spawnAgent call that started it, never inside the parent's message;
// the subagent points to that call, even after later collab calls name it;
// and a resumed thread's replay and its snapshot yield the same tree.

import assert from "node:assert/strict";
import { test } from "node:test";
import { EventGrammar } from "../../../src/host/event-grammar.ts";
import { reduceEvents } from "../../../src/host/reducer.ts";
import type { AriEvent, Item } from "../../../src/index.ts";
import type { CodexChildAgent, CodexNativeTurn } from "./fake-app-server.ts";
import { codexRig, policy } from "./rig.ts";
import type { CodexTestRig, OpenedCodexSession } from "./rig.ts";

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
    assert.equal(spawn.subagentId, record.id, "the spawnAgent call names its subagent");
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
