// Child scopes place a subagent's own transcript under the call that spawned
// it, the same way for every driver: siblings and grandchildren apart, one
// call owning several subagents, a child that arrives before its call (or the
// call before its child), a background child that outlives its spawn's turn,
// a bounded wait for a call that never comes, and never a second parent.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ChildScopes, EventSequencer, MAX_PENDING_CHILD_EVENTS, treeOrder } from "../../src/driver-kit/index.ts";
import type { ChildRecord, ChildScope, TurnPlace } from "../../src/driver-kit/index.ts";
import { EventGrammar } from "../../src/host/event-grammar.ts";
import { reduceEvents } from "../../src/host/reducer.ts";
import type { AriEvent, AriEventBody, Item, Subagent } from "../../src/index.ts";

const TURN: TurnPlace = { threadId: "thread_1", turnId: "turn_1", hostTag: "tag_1" };
const NOW = "2026-12-08T00:00:01.000Z";

interface Rig {
  readonly scopes: ChildScopes;
  readonly events: AriEvent[];
  /** An event the driver emits itself, under the turn: the parent's own items. */
  parent(body: AriEventBody): void;
  items(): Item[];
  subagents(): Subagent[];
  /** The `subagent.upsert` bodies emitted, oldest first. */
  records(): Array<Extract<AriEventBody, { type: "subagent.upsert" }>["subagent"]>;
}

function rig(maxPending?: number): Rig {
  const sequencer = new EventSequencer({ sessionId: "session_1", clock: () => "2026-12-08T00:00:00.000Z" });
  const events: AriEvent[] = [];
  const grammar = new EventGrammar({ mode: "strict" });
  const emit = (body: AriEventBody, place: TurnPlace): void => {
    const event = sequencer.emit({ body, ...place });
    grammar.observe(event);
    events.push(event);
  };
  emit({ type: "turn.upsert", turn: { id: "turn_1", threadId: "thread_1", native: { id: "run_1", strength: "strong" }, origin: "user", status: "running" } }, TURN);
  const scopes = new ChildScopes({ emit, now: () => NOW, ...(maxPending === undefined ? {} : { maxPending }) });
  return {
    scopes,
    events,
    parent: (body) => emit(body, TURN),
    items: () => [...reduceEvents(events).items.values()],
    subagents: () => [...reduceEvents(events).subagents.values()],
    records: () => events.flatMap((event) => (event.body.type === "subagent.upsert" ? [event.body.subagent] : [])),
  };
}

function record(id: string): ChildRecord {
  return { id, native: { id: `native_${id}`, strength: "strong" }, status: "running", name: id };
}

/** An item that opens running, as a driver would emit it. */
function opening(id: string, kind: Item["kind"] = "assistant_message"): AriEventBody & { type: "item.upsert" } {
  return { type: "item.upsert", item: { id, kind, native: { id, strength: "strong" }, status: "running" } };
}

function completed(id: string, text?: string): AriEventBody & { type: "item.upsert" } {
  return { type: "item.upsert", item: { id, status: "completed", ...(text === undefined ? {} : { text }) } };
}

function delta(itemId: string, chunk: string): AriEventBody & { type: "item.delta" } {
  return { type: "item.delta", itemId, field: "text", chunk };
}

/** One whole message of a child: opened, streamed, completed. */
function message(scopes: ChildScopes, scope: ChildScope, id: string, text: string): void {
  scopes.place(scope, opening(id));
  scopes.place(scope, delta(id, text));
  scopes.place(scope, completed(id, text));
}

/** Where an item sits in the tree. */
function placement(item: Item | undefined): [string | undefined, string | undefined, string | undefined, string | undefined] {
  return [item?.turnId, item?.parentItemId, item?.subagentId, item?.status];
}

function itemEvents(events: readonly AriEvent[]): AriEvent[] {
  return events.filter((event) => event.body.type === "item.upsert" || event.body.type === "item.delta");
}

describe("child scopes", () => {
  test("siblings: two subagents under two calls of one turn stream at once and keep their own items, under the turn and tag of their calls", () => {
    const { scopes, parent, items, subagents, events } = rig();
    parent(opening("spawn_a", "subagent_spawn"));
    parent(opening("spawn_b", "subagent_spawn"));
    const a = scopes.open({ parentScope: TURN, spawnItemId: "spawn_a", subagent: record("sub_a") });
    const b = scopes.open({ parentScope: TURN, spawnItemId: "spawn_b", subagent: record("sub_b") });
    scopes.place(a, opening("a_1"));
    scopes.place(b, opening("b_1"));
    scopes.place(a, delta("a_1", "A"));
    scopes.place(b, delta("b_1", "B"));
    scopes.place(b, completed("b_1", "B"));
    scopes.place(a, completed("a_1", "A"));

    const byId = new Map(items().map((item) => [item.id, item]));
    assert.deepEqual(placement(byId.get("a_1")), ["turn_1", "spawn_a", "sub_a", "completed"]);
    assert.deepEqual(placement(byId.get("b_1")), ["turn_1", "spawn_b", "sub_b", "completed"]);
    assert.deepEqual(
      subagents().map((subagent) => [subagent.id, subagent.parentThreadId, subagent.parentTurnId, subagent.parentItemId, subagent.threadId]),
      [
        ["sub_a", "thread_1", "turn_1", "spawn_a", undefined],
        ["sub_b", "thread_1", "turn_1", "spawn_b", undefined],
      ],
      "a record needs no thread of the child's own",
    );
    for (const event of itemEvents(events)) assert.deepEqual([event.threadId, event.turnId, event.hostTag], ["thread_1", "turn_1", "tag_1"]);
  });

  test("a grandchild: the nested spawn sits in its parent's transcript, the grandchild's record and items point back to the nested spawn, and the tree reads in order", () => {
    const { scopes, parent, items, subagents } = rig();
    parent(opening("spawn_outer", "subagent_spawn"));
    const outer = scopes.open({ parentScope: TURN, spawnItemId: "spawn_outer", subagent: record("sub_outer") });
    scopes.place(outer, opening("spawn_inner", "subagent_spawn"));
    const inner = scopes.open({ parentScope: outer, spawnItemId: "spawn_inner", subagent: record("sub_inner") });
    message(scopes, inner, "inner_1", "deep");
    message(scopes, outer, "outer_1", "after");
    parent(opening("parent_after"));

    const byId = new Map(items().map((item) => [item.id, item]));
    assert.deepEqual(placement(byId.get("spawn_inner")), ["turn_1", "spawn_outer", "sub_outer", "running"], "the nested spawn is an item of the outer child");
    assert.deepEqual(placement(byId.get("inner_1")), ["turn_1", "spawn_inner", "sub_inner", "completed"]);
    assert.deepEqual(placement(byId.get("outer_1")), ["turn_1", "spawn_outer", "sub_outer", "completed"]);
    const innerRecord = subagents().find((subagent) => subagent.id === "sub_inner")!;
    assert.deepEqual([innerRecord.parentItemId, innerRecord.parentTurnId, innerRecord.parentThreadId], ["spawn_inner", "turn_1", "thread_1"]);
    assert.equal(inner.parent, outer);
    assert.deepEqual(inner.place, TURN, "a nested child's events go out under the turn of the outermost call");

    // The live order puts the grandchild before the outer child's later item; a flat list read back in any order gives the same tree.
    const shuffled = [...items()].reverse();
    assert.deepEqual(
      treeOrder(shuffled).map((item) => item.id),
      ["parent_after", "spawn_outer", "outer_1", "spawn_inner", "inner_1"],
    );
    assert.deepEqual(
      treeOrder(items()).map((item) => item.id),
      ["spawn_outer", "spawn_inner", "inner_1", "outer_1", "parent_after"],
    );
  });

  test("fan-out: one call owns several subagents, each with its own record and items", () => {
    const { scopes, parent, items, subagents } = rig();
    parent(opening("spawn", "subagent_spawn"));
    const first = scopes.open({ parentScope: TURN, spawnItemId: "spawn", nativeChildKey: "child_1", subagent: record("sub_1") });
    const second = scopes.open({ parentScope: TURN, spawnItemId: "spawn", nativeChildKey: "child_2", subagent: record("sub_2") });
    message(scopes, first, "one", "1");
    message(scopes, second, "two", "2");

    assert.deepEqual(subagents().map((subagent) => [subagent.id, subagent.parentItemId]), [["sub_1", "spawn"], ["sub_2", "spawn"]]);
    assert.deepEqual(
      items().filter((item) => item.parentItemId === "spawn").map((item) => [item.id, item.subagentId]),
      [["one", "sub_1"], ["two", "sub_2"]],
    );
    assert.equal(scopes.find("child_1"), first);
    assert.equal(scopes.find("child_2"), second);
    assert.equal(scopes.find("child_3"), undefined);
  });

  test("late link, either order: a child that arrives before its call waits and then lands under it, as does one whose subagent comes late, the same as when the call comes first", () => {
    // The call first: everything places at once.
    const callFirst = rig();
    callFirst.parent(opening("spawn", "subagent_spawn"));
    const placed = callFirst.scopes.open({ parentScope: TURN, spawnItemId: "spawn", nativeChildKey: "child", subagent: record("sub") });
    message(callFirst.scopes, placed, "child_1", "hello");

    // The child first: its record is out, unlinked; its items wait for the call.
    const childFirst = rig();
    const waiting = childFirst.scopes.open({ parentScope: TURN, nativeChildKey: "child", subagent: record("sub") });
    message(childFirst.scopes, waiting, "child_1", "hello");
    assert.equal(itemEvents(childFirst.events).length, 0, "nothing of the child goes out before its call is proven");
    assert.deepEqual(childFirst.records(), [{ ...record("sub"), parentThreadId: "thread_1", parentTurnId: "turn_1" }], "an announced child with no proven call has a record without parentItemId");
    childFirst.parent(opening("spawn", "subagent_spawn"));
    childFirst.scopes.bind(waiting, { spawnItemId: "spawn" });
    assert.deepEqual(childFirst.records().at(-1), { id: "sub", parentItemId: "spawn" });

    // The subagent last: the call is known, the record is not; the items wait for the record.
    const recordLast = rig();
    recordLast.parent(opening("spawn", "subagent_spawn"));
    const unnamed = recordLast.scopes.open({ parentScope: TURN, spawnItemId: "spawn", nativeChildKey: "child" });
    message(recordLast.scopes, unnamed, "child_1", "hello");
    assert.deepEqual(
      itemEvents(recordLast.events).map((event) => (event.body.type === "item.upsert" ? event.body.item.id : undefined)),
      ["spawn"],
      "only the call has gone out",
    );
    recordLast.scopes.bind(unnamed, { subagent: record("sub") });

    for (const other of [childFirst, recordLast]) {
      assert.deepEqual(other.items(), callFirst.items());
      assert.deepEqual(other.subagents(), callFirst.subagents());
      assert.deepEqual(
        itemEvents(other.events).map((event) => event.body),
        itemEvents(callFirst.events).map((event) => event.body),
        "the waiting events go out in order, deltas included, placed as if the call had come first",
      );
    }
  });

  test("background completion: a child outlives its spawn's turn, its items stay open until it settles, and settling closes them with its outcome", () => {
    const { scopes, parent, items, subagents, events } = rig();
    parent(opening("spawn", "subagent_spawn"));
    const scope = scopes.open({ parentScope: TURN, spawnItemId: "spawn", subagent: record("sub") });
    scopes.place(scope, opening("working"));
    scopes.place(scope, delta("working", "still going"));
    // The spawn call returns at once and the parent's turn ends; the child goes on.
    parent(completed("spawn"));
    parent({ type: "turn.terminal", turnId: "turn_1", status: "completed", threadDisposition: "reusable" });
    message(scopes, scope, "later", "after the turn");
    assert.deepEqual(placement(items().find((item) => item.id === "working")), ["turn_1", "spawn", "sub", "running"]);

    scopes.settle(scope, { status: "failed", summary: "gave up" });
    const byId = new Map(items().map((item) => [item.id, item]));
    assert.deepEqual(placement(byId.get("working")), ["turn_1", "spawn", "sub", "failed"], "an item left open closes with the child's outcome");
    assert.equal(byId.get("working")!.completedAt, NOW);
    assert.deepEqual(placement(byId.get("later")), ["turn_1", "spawn", "sub", "completed"], "a settled item stays as it was");
    const settled = subagents()[0]!;
    assert.deepEqual([settled.status, settled.completedAt, settled.outcome, settled.parentItemId], ["failed", NOW, { status: "failed", summary: "gave up" }, "spawn"]);
    assert.equal(events.filter((event) => event.body.type === "item.upsert" && event.body.item.id === "later" && event.body.item.status !== undefined).length, 2, "settling sends nothing for an item already settled");
  });

  test("the wait for an unproven call is bounded: past the bound the child's events go out unlinked, in order, and it stays unlinked", () => {
    assert.equal(MAX_PENDING_CHILD_EVENTS, 100_000, "as many events as the wire router holds for a stream before its consumer attaches");
    const { scopes, parent, items, subagents, events } = rig(3);
    const scope = scopes.open({ parentScope: TURN, nativeChildKey: "child", subagent: record("sub") });
    scopes.place(scope, opening("one"));
    scopes.place(scope, delta("one", "a"));
    scopes.place(scope, delta("one", "b"));
    assert.equal(itemEvents(events).length, 0, "up to the bound, the events wait");
    scopes.place(scope, completed("one", "ab"));
    assert.deepEqual(
      itemEvents(events).map((event) => event.body.type),
      ["item.upsert", "item.delta", "item.delta", "item.upsert"],
      "the event past the bound lets every waiting event out, none lost",
    );
    // The call comes too late: the child stays unlinked, record and items alike.
    parent(opening("spawn", "subagent_spawn"));
    scopes.bind(scope, { spawnItemId: "spawn" });
    message(scopes, scope, "two", "c");
    assert.deepEqual(items().filter((item) => item.subagentId === "sub").map(placement), [
      ["turn_1", undefined, "sub", "completed"],
      ["turn_1", undefined, "sub", "completed"],
    ]);
    assert.equal(subagents()[0]!.parentItemId, undefined);

    // A child that settles before any call proves it goes out unlinked too.
    const early = rig();
    const short = early.scopes.open({ parentScope: TURN, nativeChildKey: "short", subagent: record("short") });
    early.scopes.place(short, opening("only"));
    early.scopes.settle(short, { status: "completed" });
    assert.deepEqual(early.items().map(placement), [["turn_1", undefined, "short", "completed"]]);
    assert.equal(early.subagents()[0]!.status, "completed");
  });

  test("release: once no call can prove a waiting child, its events go out at once, unlinked, it keeps running, and a call that comes later does not link it", () => {
    const { scopes, parent, items, subagents, events } = rig();
    const scope = scopes.open({ parentScope: TURN, nativeChildKey: "child", subagent: record("sub") });
    scopes.place(scope, opening("one"));
    scopes.place(scope, delta("one", "a"));
    assert.equal(itemEvents(events).length, 0, "the events wait for a call");
    scopes.release(scope);
    assert.deepEqual(itemEvents(events).map((event) => event.body.type), ["item.upsert", "item.delta"], "released, the waiting events go out in order");
    assert.equal(scope.waiting, false);
    scopes.place(scope, completed("one", "a"));
    parent(opening("spawn", "subagent_spawn"));
    scopes.bind(scope, { spawnItemId: "spawn" });
    message(scopes, scope, "two", "b");
    assert.deepEqual(items().filter((item) => item.subagentId === "sub").map(placement), [
      ["turn_1", undefined, "sub", "completed"],
      ["turn_1", undefined, "sub", "completed"],
    ]);
    assert.deepEqual([subagents()[0]!.parentItemId, subagents()[0]!.status], [undefined, "running"], "released is not settled");
    // A scope that already went out, linked, is not changed by a release.
    const linked = rig();
    const proven = linked.scopes.open({ parentScope: TURN, spawnItemId: "spawn", nativeChildKey: "proven", subagent: record("proven") });
    linked.scopes.release(proven);
    linked.scopes.place(proven, opening("three"));
    assert.deepEqual(linked.items().map(placement), [["turn_1", "spawn", "proven", "running"]]);
  });

  test("never reparents: a later call that names the child (wait, send, resume) changes neither its record nor where its items go", () => {
    const { scopes, parent, items, records } = rig();
    parent(opening("spawn", "subagent_spawn"));
    parent(opening("wait", "tool_call"));
    const scope = scopes.open({ parentScope: TURN, spawnItemId: "spawn", nativeChildKey: "child", subagent: record("sub") });
    message(scopes, scope, "before", "1");
    scopes.bind(scope, { spawnItemId: "wait", nativeChildKey: "child", subagent: record("other") });
    message(scopes, scope, "after", "2");
    // The driver's own guess at a parent is not where the item goes.
    scopes.place(scope, { type: "item.upsert", item: { ...opening("guess").item, parentItemId: "wait", subagentId: "other", turnId: "turn_x" } });
    scopes.place(scope, { type: "item.upsert", item: { id: "guess", text: "later", parentItemId: "wait", subagentId: "other", turnId: "turn_x" } });

    assert.deepEqual(
      records().filter((patch) => patch.parentItemId !== undefined).map((patch) => [patch.id, patch.parentItemId]),
      [["sub", "spawn"]],
      "the subagent gets its parent once",
    );
    assert.equal(records().some((patch) => patch.id === "other"), false, "a scope is one subagent's");
    assert.deepEqual(
      items().filter((item) => item.id !== "spawn" && item.id !== "wait").map((item) => [item.id, ...placement(item)]),
      [
        ["before", "turn_1", "spawn", "sub", "completed"],
        ["after", "turn_1", "spawn", "sub", "completed"],
        ["guess", "turn_1", "spawn", "sub", "running"],
      ],
    );
  });

  test("a scope under a place with no turn leaves turnId out, and treeOrder keeps an item whose parent is not in the list where it is", () => {
    const bodies: AriEventBody[] = [];
    const loose = new ChildScopes({ emit: (body) => bodies.push(body), now: () => NOW });
    const scope = loose.open({ parentScope: { threadId: "thread_1" }, spawnItemId: "spawn", subagent: record("sub") });
    loose.place(scope, opening("one"));
    assert.deepEqual(bodies, [
      { type: "subagent.upsert", subagent: { ...record("sub"), parentThreadId: "thread_1", parentItemId: "spawn" } },
      { type: "item.upsert", item: { ...opening("one").item, parentItemId: "spawn", subagentId: "sub" } },
    ]);
    const orphan = { id: "orphan", parentItemId: "elsewhere" };
    assert.deepEqual(treeOrder([{ id: "a" }, orphan, { id: "b", parentItemId: "a" }]).map((item) => item.id), ["a", "b", "orphan"]);
  });
});
