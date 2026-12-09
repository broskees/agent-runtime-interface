// Muse's subagents as nested transcripts (docs/subagents.md). A `subagent`
// item names the child's own session (`childSessionId`), which the driver
// reads with `session/read`: it takes no lease and attaches nothing. The
// child's items go under the `subagent` item that spawned it; that item names
// no subagent (`item.subagentId` is always the owner's). A spawn inside a
// subagent is that subagent's item. The parent's view also shows a nested
// spawn as a row with `parentSubagentId`: the driver nests that child under
// the subagent it names, and links it to a call only when the spawning
// subagent's transcript holds the call.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { AriEvent, Item, Subagent, Thread } from "../../../src/index.ts";
import { museRig, policy, until } from "./rig.ts";
import type { MuseTestRig, OpenedMuseSession } from "./rig.ts";
import type { FakeMuseTurn } from "./fake-muse.ts";

function itemsOf(events: readonly AriEvent[]): Map<string, Item> {
  const items = new Map<string, Item>();
  for (const event of events) if (event.body.type === "item.upsert") items.set(event.body.item.id, { ...items.get(event.body.item.id), ...event.body.item } as Item);
  return items;
}

function subagentsOf(events: readonly AriEvent[]): Map<string, Subagent> {
  const subagents = new Map<string, Subagent>();
  for (const event of events) if (event.body.type === "subagent.upsert") subagents.set(event.body.subagent.id, { ...subagents.get(event.body.subagent.id), ...event.body.subagent } as Subagent);
  return subagents;
}

function place(item: Item): { id: string; kind: string; parentItemId: string | undefined; subagentId: string | undefined; turnId: string | undefined } {
  return { id: item.id, kind: item.kind, parentItemId: item.parentItemId, subagentId: item.subagentId, turnId: item.turnId };
}

function byId<T extends { id: string }>(values: Iterable<T>): T[] {
  return [...values].sort((a, b) => a.id.localeCompare(b.id));
}

function openedAt(events: readonly AriEvent[], itemId: string): number {
  return events.findIndex((event) => event.body.type === "item.upsert" && event.body.item.id === itemId);
}

function textsOf(items: Iterable<Item>, subagentId: string): string[] {
  return [...items].filter((item) => item.subagentId === subagentId && item.kind === "assistant_message").map((item) => item.text ?? "");
}

/** The record of the subagent with Muse id `nativeId`, once it is out (and `ready` holds for it). */
function recordOf(opened: OpenedMuseSession, nativeId: string, ready: (subagent: Subagent) => boolean = () => true): Promise<Subagent> {
  return until(() => [...subagentsOf(opened.events).values()].find((subagent) => subagent.native.id === nativeId && ready(subagent)), `the subagent ${nativeId}`);
}

async function startTurn(rig: MuseTestRig): Promise<{ opened: OpenedMuseSession; thread: Thread; threadId: string; turnId: string; native: FakeMuseTurn }> {
  const opened = await rig.open();
  const thread = await opened.session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd) });
  const result = await opened.session.startTurn({ threadId: thread.id, clientTurnKey: `delegate-${Math.random()}`, intent: "start", content: [{ type: "text", text: "Delegate." }] });
  assert.equal(result.status, "accepted");
  return { opened, thread, threadId: thread.id, turnId: (result as { turnId: string }).turnId, native: await rig.nextTurn() };
}

/** A fresh session that resumes the thread replays its history: the same tree, children read from their sessions again. */
async function assertReplayMatches(rig: MuseTestRig, opened: OpenedMuseSession, thread: Thread): Promise<void> {
  await opened.session.unloadThread!(thread.id);
  const fresh = await rig.open();
  await fresh.session.resumeThread({ native: thread.native, policy: policy(rig.cwd) });
  const live = byId([...itemsOf(opened.events).values()].map(place));
  const subagents = byId([...subagentsOf(opened.events).values()].map((subagent) => ({ id: subagent.id, parentTurnId: subagent.parentTurnId, parentItemId: subagent.parentItemId, status: subagent.status })));
  await until(() => (JSON.stringify(byId([...subagentsOf(fresh.events).values()].map((subagent) => ({ id: subagent.id, parentTurnId: subagent.parentTurnId, parentItemId: subagent.parentItemId, status: subagent.status })))) === JSON.stringify(subagents) ? true : undefined), "the replay to settle every subagent");
  assert.deepEqual(byId([...itemsOf(fresh.events).values()].map(place)), live, "the replay places every item where live events placed it");
}

async function ended(opened: OpenedMuseSession, turnId: string): Promise<void> {
  await until(() => opened.bodies("turn.terminal").find((body) => body.turnId === turnId), `turn.terminal for ${turnId}`);
}

/** The live tree and the snapshot's are the same: every item's place, and every subagent's parents. */
async function assertSnapshotMatches(opened: OpenedMuseSession, threadId: string): Promise<void> {
  const snapshot = await opened.session.readSnapshot!(threadId);
  assert.deepEqual(byId(snapshot.items.map(place)), byId([...itemsOf(opened.events).values()].map(place)), "the snapshot places every item where live events placed it");
  const parents = (subagent: Subagent) => ({ id: subagent.id, parentThreadId: subagent.parentThreadId, parentTurnId: subagent.parentTurnId, parentItemId: subagent.parentItemId, status: subagent.status });
  assert.deepEqual(byId((snapshot.subagents ?? []).map(parents)), byId([...subagentsOf(opened.events).values()].map(parents)), "the snapshot has every subagent, under the same call");
  const index = new Map(snapshot.items.map((item, at) => [item.id, at]));
  for (const item of snapshot.items) if (item.parentItemId !== undefined) assert.ok(index.get(item.parentItemId)! < index.get(item.id)!, `${item.id} comes after its spawn call`);
}

describe("muse driver: subagents nest through child scopes", () => {
  test("sibling subagents each nest their child session's transcript under their own subagent item, which names no subagent", async () => {
    const rig = await museRig();
    try {
      const { opened, threadId, turnId, native } = await startTurn(rig);
      const review = await native.subagent({ role: "reviewer", objective: "Review src/" });
      const tests = await native.subagent({ role: "tester", objective: "Run the tests" });
      review.child.prompt("Review src/");
      review.child.think("Start with the entry point.");
      review.child.say("Looks good.");
      tests.child.prompt("Run the tests");
      tests.child.runTool({ name: "shell", input: { command: "npm test" }, output: "3 passing" });
      tests.child.say("All tests pass.");
      await review.finish("Looks good.");
      await tests.finish("All tests pass.");
      await native.complete();
      await ended(opened, turnId);

      const a = await recordOf(opened, review.subagentId, (subagent) => subagent.status === "completed");
      const b = await recordOf(opened, tests.subagentId, (subagent) => subagent.status === "completed");
      const items = itemsOf(opened.events);
      const spawns = [...items.values()].filter((item) => item.kind === "subagent_spawn");
      assert.equal(spawns.length, 2);
      for (const spawn of spawns) {
        assert.equal(spawn.subagentId, undefined, "a spawn in the parent's turn is the parent's own item");
        assert.equal(spawn.turnId, turnId);
      }
      for (const [record, texts] of [
        [a, ["Looks good."]],
        [b, ["All tests pass."]],
      ] as const) {
        assert.equal(record.parentThreadId, threadId);
        assert.equal(record.parentTurnId, turnId);
        assert.ok(spawns.some((spawn) => spawn.id === record.parentItemId), "the record names its subagent item");
        assert.deepEqual(textsOf(items.values(), record.id), texts);
        for (const item of items.values()) {
          if (item.subagentId !== record.id) continue;
          assert.equal(item.parentItemId, record.parentItemId);
          assert.equal(item.turnId, turnId);
          assert.ok(openedAt(opened.events, item.id) > openedAt(opened.events, record.parentItemId!), "the spawn opens before the child's items");
        }
      }
      assert.equal(a.outcome?.summary, "Looks good.");
      // The child's prompt is the spawn's objective, not an item of its own.
      assert.equal([...items.values()].filter((item) => item.kind === "user_message" && item.subagentId !== undefined).length, 0);
      assert.ok([...items.values()].some((item) => item.subagentId === a.id && item.kind === "reasoning"));
      assert.ok([...items.values()].some((item) => item.subagentId === b.id && item.kind === "command_execution"));
      // The child's transcript was read without attaching it: session/read, never session/resume.
      assert.ok(rig.requests("session/read").some((params) => params["sessionId"] === review.childSessionId && params["excludeItems"] === false));
      assert.equal(rig.requests("session/resume").some((params) => params["sessionId"] === review.childSessionId), false);
      await assertSnapshotMatches(opened, threadId);
    } finally {
      await rig.cleanup();
    }
  });

  test("a nested subagent the parent's view announces (parentSubagentId) waits under that subagent, then links to the spawn its transcript holds, live, in the snapshot and in a replay", async () => {
    const rig = await museRig();
    try {
      const { opened, thread, threadId, turnId, native } = await startTurn(rig);
      const outer = await native.subagent({ role: "planner", objective: "Plan" });
      outer.child.say("Delegating the details.");
      const inner = outer.child.subagent({ role: "detailer", objective: "Details" });
      // The child before its call: the parent's view names it, nested under the planner, before any transcript proves the call.
      const announced = await recordOf(opened, inner.subagentId);
      assert.equal(announced.parentItemId, undefined);
      assert.equal(announced.parentThreadId, threadId);
      assert.equal(announced.parentTurnId, turnId);
      assert.equal([...itemsOf(opened.events).values()].filter((item) => item.kind === "subagent_spawn").length, 1, "the view's row for a nested spawn is not the parent's own item");
      inner.child.say("Details done.");
      await inner.finish("Details done.");
      outer.child.say("The plan is ready.");
      await outer.finish("The plan is ready.");
      await native.complete();
      await ended(opened, turnId);

      const outerRecord = await recordOf(opened, outer.subagentId, (subagent) => subagent.status === "completed");
      const innerRecord = await recordOf(opened, inner.subagentId, (subagent) => subagent.status === "completed" && subagent.parentItemId !== undefined);
      const items = itemsOf(opened.events);
      const outerSpawn = items.get(outerRecord.parentItemId!)!;
      assert.equal(outerSpawn.subagentId, undefined);
      const innerSpawn = items.get(innerRecord.parentItemId!)!;
      assert.equal(innerSpawn.kind, "subagent_spawn");
      assert.equal(innerSpawn.subagentId, outerRecord.id, "the nested spawn is the outer subagent's item");
      assert.equal(innerSpawn.parentItemId, outerSpawn.id);
      assert.equal(innerSpawn.turnId, turnId);
      assert.deepEqual(textsOf(items.values(), outerRecord.id), ["Delegating the details.", "The plan is ready."]);
      assert.deepEqual(textsOf(items.values(), innerRecord.id), ["Details done."]);
      for (const item of items.values()) if (item.subagentId === innerRecord.id) assert.equal(item.parentItemId, innerSpawn.id);
      await assertSnapshotMatches(opened, threadId);
      await assertReplayMatches(rig, opened, thread);
    } finally {
      await rig.cleanup();
    }
  });

  test("a nested subagent the parent's view never shows is found in its spawning subagent's transcript, with its call first", async () => {
    const rig = await museRig();
    try {
      const { opened, threadId, turnId, native } = await startTurn(rig);
      const outer = await native.subagent({ role: "planner", objective: "Plan" });
      const inner = outer.child.subagent({ role: "detailer", objective: "Details", projected: false });
      inner.child.say("Details done.");
      await inner.finish("Details done.");
      await outer.finish("Planned.");
      await native.complete();
      await ended(opened, turnId);
      const innerRecord = await recordOf(opened, inner.subagentId, (subagent) => subagent.status === "completed");
      const first = opened.bodies("subagent.upsert").find((body) => body.subagent.id === innerRecord.id)!.subagent;
      assert.ok(first.parentItemId !== undefined, "the spawn was known before the child, so the first record names it");
      assert.equal(itemsOf(opened.events).get(first.parentItemId!)?.subagentId, (await recordOf(opened, outer.subagentId)).id);
      assert.deepEqual(textsOf(itemsOf(opened.events).values(), innerRecord.id), ["Details done."]);
      await assertSnapshotMatches(opened, threadId);
    } finally {
      await rig.cleanup();
    }
  });
});
