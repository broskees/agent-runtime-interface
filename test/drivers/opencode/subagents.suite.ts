// OpenCode's subagents as nested transcripts (docs/subagents.md). OpenCode
// runs a subagent in a child session (`parentID`) that its spawn tool creates:
// 1.x `task`, 2.x `subagent`. The call names the child in its metadata (1.x
// `sessionId` on the running part, 2.x `sessionID` in `session.tool.progress`
// and the result), and only that proves which call spawned it: a session with
// a `parentID` and no call naming it stays unlinked. The child's own parts and
// tools are items of the parent's thread under the call; the spawn call itself
// names no subagent (`item.subagentId` is always the owner's).

import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import type { AriEvent, Item, Subagent } from "../../../src/index.ts";
import type { Generation } from "./fake-opencode.ts";
import { openOpencodeTestRig, policy } from "./rig.ts";
import type { OpencodeTestRig } from "./rig.ts";

const rigs: OpencodeTestRig[] = [];
after(async () => {
  for (const rig of rigs.splice(0)) await rig.close();
});

async function rigFor(generation: Generation): Promise<OpencodeTestRig> {
  const rig = await openOpencodeTestRig({ generation });
  rigs.push(rig);
  return rig;
}

/** Every item as its upserts left it. */
function itemsOf(events: readonly AriEvent[]): Map<string, Item> {
  const items = new Map<string, Item>();
  for (const event of events) if (event.body.type === "item.upsert") items.set(event.body.item.id, { ...items.get(event.body.item.id), ...event.body.item } as Item);
  return items;
}

/** Every subagent as its upserts left it. */
function subagentsOf(events: readonly AriEvent[]): Map<string, Subagent> {
  const subagents = new Map<string, Subagent>();
  for (const event of events) if (event.body.type === "subagent.upsert") subagents.set(event.body.subagent.id, { ...subagents.get(event.body.subagent.id), ...event.body.subagent } as Subagent);
  return subagents;
}

/** Where an item sits in the tree. */
function place(item: Item): { id: string; kind: string; parentItemId: string | undefined; subagentId: string | undefined; turnId: string | undefined } {
  return { id: item.id, kind: item.kind, parentItemId: item.parentItemId, subagentId: item.subagentId, turnId: item.turnId };
}

function byId<T extends { id: string }>(values: Iterable<T>): T[] {
  return [...values].sort((a, b) => a.id.localeCompare(b.id));
}

/** The index of the upsert that opened `itemId`. */
function openedAt(events: readonly AriEvent[], itemId: string): number {
  return events.findIndex((event) => event.body.type === "item.upsert" && event.body.item.id === itemId);
}

/** The subagent whose native id is `childId`, once its record is out. */
function recordOf(rig: OpencodeTestRig, events: readonly AriEvent[], childId: string): Promise<Subagent> {
  return rig.until(events, () => [...subagentsOf(events).values()].find((subagent) => subagent.native.id === childId), `the subagent of ${childId}`);
}

/** The text items a subagent placed, by their text. */
function textsOf(items: Iterable<Item>, subagentId: string): string[] {
  return [...items].filter((item) => item.subagentId === subagentId && item.kind === "assistant_message").map((item) => item.text ?? "");
}

async function startTurn(rig: OpencodeTestRig, key: string): Promise<{ opened: Awaited<ReturnType<OpencodeTestRig["open"]>>; threadId: string; turnId: string; native: Awaited<ReturnType<OpencodeTestRig["nextTurn"]>> }> {
  const opened = await rig.open();
  const thread = await opened.session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd) });
  const started = await opened.session.startTurn({ threadId: thread.id, clientTurnKey: key, intent: "start", content: [{ type: "text", text: "Delegate." }] });
  if (started.status !== "accepted") throw new Error(`the turn was not accepted: ${started.status}`);
  return { opened, threadId: thread.id, turnId: started.turnId, native: await rig.nextTurn() };
}

/** The live tree and the snapshot's are the same: every item's place, and every subagent's parents. */
async function assertSnapshotMatches(opened: Awaited<ReturnType<OpencodeTestRig["open"]>>, threadId: string): Promise<void> {
  const snapshot = await opened.session.readSnapshot!(threadId);
  const live = itemsOf(opened.events);
  assert.deepEqual(byId(snapshot.items.map(place)), byId([...live.values()].map(place)), "the snapshot places every item where live events placed it");
  const parents = (subagent: Subagent) => ({ id: subagent.id, parentThreadId: subagent.parentThreadId, parentTurnId: subagent.parentTurnId, parentItemId: subagent.parentItemId, status: subagent.status });
  assert.deepEqual(byId((snapshot.subagents ?? []).map(parents)), byId([...subagentsOf(opened.events).values()].map(parents)), "the snapshot has every subagent, under the same call");
  // Tree order: a child's items come right after the call that spawned it, never before it.
  const index = new Map(snapshot.items.map((item, at) => [item.id, at]));
  for (const item of snapshot.items) if (item.parentItemId !== undefined) assert.ok(index.get(item.parentItemId)! < index.get(item.id)!, `${item.id} comes after its spawn call`);
}

describe("OpenCode subagents nest through child scopes", () => {
  for (const generation of [1, 2] as const) {
    test(`${generation}.x: sibling subagents (the call before the child) each nest under their own call, and the calls name no subagent`, async () => {
      const rig = await rigFor(generation);
      const { opened, threadId, turnId, native } = await startTurn(rig, "siblings");
      const first = await native.callSubagent({ description: "explore", prompt: "Explore src/." });
      const second = await native.callSubagent({ description: "test", prompt: "Run the tests." });
      await first.child.think("Where is the entry point?");
      await second.child.runCommand("npm test", "3 passing");
      await first.child.say("Found 3 files.");
      await second.child.say("All tests pass.");
      await first.finish("Found 3 files.");
      await second.finish("All tests pass.");
      await native.say("Both are done.");
      await native.complete();
      await rig.terminal(opened.events, turnId);

      const a = await recordOf(rig, opened.events, first.childId);
      const b = await recordOf(rig, opened.events, second.childId);
      const items = itemsOf(opened.events);
      const spawns = [...items.values()].filter((item) => item.kind === "subagent_spawn");
      assert.equal(spawns.length, 2);
      for (const spawn of spawns) {
        assert.equal(spawn.subagentId, undefined, "a spawn call in the parent's turn is the parent's own item");
        assert.equal(spawn.parentItemId, undefined);
        assert.equal(spawn.turnId, turnId);
      }
      assert.notEqual(a.parentItemId, b.parentItemId);
      for (const [record, texts] of [
        [a, ["Found 3 files."]],
        [b, ["All tests pass."]],
      ] as const) {
        assert.equal(record.parentThreadId, threadId);
        assert.equal(record.parentTurnId, turnId);
        assert.ok(spawns.some((spawn) => spawn.id === record.parentItemId), "the record names its spawn call");
        assert.equal(record.status, "completed");
        assert.deepEqual(textsOf(items.values(), record.id), texts);
        for (const item of items.values()) {
          if (item.subagentId !== record.id) continue;
          assert.equal(item.parentItemId, record.parentItemId, `${item.kind} sits under its own spawn call`);
          assert.equal(item.turnId, turnId);
          assert.ok(openedAt(opened.events, item.id) > openedAt(opened.events, record.parentItemId!), "the call opens before the child's items");
        }
      }
      // The child's prompt is the call's input, not an item of its own.
      assert.equal([...items.values()].filter((item) => item.kind === "user_message" && item.subagentId !== undefined).length, 0);
      assert.ok([...items.values()].some((item) => item.subagentId === b.id && item.kind === "command_execution" && item.status === "completed"), "the child's own tool is its item");
      await assertSnapshotMatches(opened, threadId);
    });

    test(`${generation}.x: a subagent spawned inside a subagent nests one level down, live and in the snapshot`, async () => {
      const rig = await rigFor(generation);
      const { opened, threadId, turnId, native } = await startTurn(rig, "nested");
      const outer = await native.callSubagent({ description: "plan", prompt: "Plan the work." });
      await outer.child.say("Delegating the details.");
      const inner = await outer.child.callSubagent({ description: "details", prompt: "Work out the details." });
      await inner.child.say("Details done.");
      await inner.finish("Details done.");
      await outer.child.say("The plan is ready.");
      await outer.finish("The plan is ready.");
      await native.complete();
      await rig.terminal(opened.events, turnId);

      const outerRecord = await recordOf(rig, opened.events, outer.childId);
      const innerRecord = await recordOf(rig, opened.events, inner.childId);
      const items = itemsOf(opened.events);
      const outerSpawn = items.get(outerRecord.parentItemId!)!;
      assert.equal(outerSpawn.kind, "subagent_spawn");
      assert.equal(outerSpawn.subagentId, undefined);
      const innerSpawn = items.get(innerRecord.parentItemId!)!;
      assert.equal(innerSpawn.kind, "subagent_spawn");
      assert.equal(innerSpawn.subagentId, outerRecord.id, "the nested call is the outer subagent's item");
      assert.equal(innerSpawn.parentItemId, outerSpawn.id);
      assert.equal(innerSpawn.turnId, turnId);
      assert.equal(innerRecord.parentThreadId, threadId);
      assert.equal(innerRecord.parentTurnId, turnId);
      assert.deepEqual(textsOf(items.values(), outerRecord.id), ["Delegating the details.", "The plan is ready."]);
      assert.deepEqual(textsOf(items.values(), innerRecord.id), ["Details done."]);
      for (const item of items.values()) if (item.subagentId === innerRecord.id) assert.equal(item.parentItemId, innerSpawn.id);
      await assertSnapshotMatches(opened, threadId);
    });

    test(`${generation}.x: a child whose frames come before the call that names it waits for the call, then nests under it`, async () => {
      const rig = await rigFor(generation);
      const { opened, threadId, turnId, native } = await startTurn(rig, "child-first");
      const spawn = await native.callSubagent({ description: "early", prompt: "Start early.", linkLater: true });
      await spawn.child.say("I started first.");
      const announced = await recordOf(rig, opened.events, spawn.childId);
      assert.equal(announced.parentItemId, undefined, "no call has named the child yet");
      assert.equal(textsOf(itemsOf(opened.events).values(), announced.id).length, 0, "its frames wait for the call");
      await spawn.link();
      const linked = await rig.until(opened.events, () => subagentsOf(opened.events).get(announced.id)?.parentItemId, "the call to link the child");
      const text = await rig.until(opened.events, () => [...itemsOf(opened.events).values()].find((item) => item.subagentId === announced.id && item.kind === "assistant_message"), "the child's text");
      assert.equal(text.parentItemId, linked);
      assert.equal(text.turnId, turnId);
      assert.ok(openedAt(opened.events, text.id) > openedAt(opened.events, linked), "the waiting frames go out after the call");
      await spawn.finish("Done.");
      await native.complete();
      await rig.terminal(opened.events, turnId);
      assert.equal(itemsOf(opened.events).get(linked)?.kind, "subagent_spawn");
      await assertSnapshotMatches(opened, threadId);
    });

    test(`${generation}.x: a child session that no call names stays unlinked, and its items still go out`, async () => {
      const rig = await rigFor(generation);
      const { opened, turnId, native } = await startTurn(rig, "unlinked");
      // A child session (parentID set) that no spawn call reports: a parent ID alone proves no call.
      const child = native.server.childSession(native.session, "no call");
      const run = native.server.childRun(child, "Work alone.");
      await run.say("Nobody called me.");
      await run.complete();
      await native.complete();
      await rig.terminal(opened.events, turnId);
      const record = await rig.until(opened.events, () => [...subagentsOf(opened.events).values()].find((subagent) => subagent.native.id === child.id && subagent.status === "completed"), "the unlinked child to end");
      assert.equal(record.parentItemId, undefined);
      assert.equal(record.parentTurnId, turnId);
      const text = [...itemsOf(opened.events).values()].find((item) => item.subagentId === record.id);
      assert.equal(text?.text, "Nobody called me.");
      assert.equal(text?.parentItemId, undefined);
    });

    test(`${generation}.x: a later call that continues the child never moves it: its new work stays under the first call`, async () => {
      const rig = await rigFor(generation);
      const { opened, threadId, turnId, native } = await startTurn(rig, "resume");
      const first = await native.callSubagent({ description: "review", prompt: "Review the code." });
      await first.child.say("First pass.");
      await first.finish("First pass.");
      const again = await native.callSubagent({ description: "review", prompt: "Look again.", resume: first.childId });
      await again.child.say("Second pass.");
      await again.finish("Second pass.");
      await native.complete();
      await rig.terminal(opened.events, turnId);
      const record = await recordOf(rig, opened.events, first.childId);
      const items = itemsOf(opened.events);
      const spawns = [...items.values()].filter((item) => item.kind === "subagent_spawn").map((item) => item.id);
      assert.equal(spawns.length, 2);
      assert.equal(record.parentItemId, spawns.find((id) => openedAt(opened.events, id) === Math.min(...spawns.map((spawn) => openedAt(opened.events, spawn)))));
      const parents = opened.events.flatMap((event) => (event.body.type === "subagent.upsert" && event.body.subagent.id === record.id && event.body.subagent.parentItemId !== undefined ? [event.body.subagent.parentItemId] : []));
      assert.deepEqual([...new Set(parents)], [record.parentItemId], "the record names one call, ever");
      assert.deepEqual(textsOf(items.values(), record.id), ["First pass.", "Second pass."]);
      for (const item of items.values()) if (item.subagentId === record.id) assert.equal(item.parentItemId, record.parentItemId);
      await assertSnapshotMatches(opened, threadId);
    });
  }
});
