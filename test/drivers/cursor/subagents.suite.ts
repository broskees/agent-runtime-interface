// A Cursor subagent's own work (its thinking, text and tools) arrives as
// `tool-call-delta` updates of the `task` call that spawned it, each carrying
// one of the subagent's own updates as `taskUpdate`. It reaches the host as
// items under that call, never inside the run's own messages and never taking
// the run's own item positions; a background subagent keeps its transcript
// open past the call's acknowledgement; a subagent's own task call nests one
// level down. The fold is pure, so the same updates give the same events: a
// replay of the native session gives what live gave.

import "./setup-env.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { EventSequencer } from "../../../src/driver-kit/index.ts";
import { RunFold } from "../../../src/drivers/cursor/mapping.ts";
import type { FoldSink } from "../../../src/drivers/cursor/mapping.ts";
import type { CursorInteractionUpdate } from "../../../src/drivers/cursor/sdk.ts";
import { EventGrammar } from "../../../src/host/event-grammar.ts";
import { reduceEvents } from "../../../src/host/reducer.ts";
import type { AriEvent, AriEventBody, Item } from "../../../src/index.ts";
import { openCursorRig, policy } from "./rig.ts";
import type { CursorTestRig } from "./rig.ts";

const here = path.dirname(fileURLToPath(import.meta.url));

/**
 * One local run of composer-2.5 asked to "Spawn 2 subagents, one to read
 * package.json and one to read tsconfig.json": its interaction updates, in
 * order, as `onDelta` received them. The two foreground subagents run at once;
 * their updates interleave.
 */
const PARALLEL_SUBAGENTS: CursorInteractionUpdate[] = fs
  .readFileSync(path.join(here, "fixtures", "parallel-subagents.updates.ndjson"), "utf8")
  .split("\n")
  .filter((line) => line !== "")
  .map((line) => JSON.parse(line) as CursorInteractionUpdate);

const NOW = "2026-12-08T00:00:00.000Z";

/** Folds a run's updates and returns its events, under one started turn, checked against the strict event grammar. */
function fold(updates: readonly CursorInteractionUpdate[], status: "completed" | "interrupted" | "failed" = "completed"): AriEvent[] {
  const sequencer = new EventSequencer({ sessionId: "session_1", clock: () => NOW });
  const grammar = new EventGrammar({ mode: "strict" });
  const events: AriEvent[] = [];
  const emit = (body: AriEventBody): void => {
    const event = sequencer.emit({ body, threadId: "thread_1", turnId: "turn_1" });
    grammar.observe(event);
    events.push(event);
  };
  emit({ type: "turn.upsert", turn: { id: "turn_1", threadId: "thread_1", native: { id: "run_1", strength: "strong" }, origin: "user", status: "running" } });
  const sink: FoldSink = {
    item: (patch) => emit({ type: "item.upsert", item: patch }),
    delta: (itemId, field, chunk) => emit({ type: "item.delta", itemId, field, chunk }),
    subagent: (patch) => emit({ type: "subagent.upsert", subagent: patch }),
    plan: (patch) => emit({ type: "plan.upsert", plan: patch }),
    usage: (usage) => emit({ type: "usage.updated", usage }),
  };
  const run = new RunFold({ threadId: "thread_1", turnId: "turn_1", planId: "plan_1", emitDiffs: true, now: () => NOW }, sink);
  run.prompt("Spawn 2 subagents");
  for (const update of updates) run.consume(update);
  run.finish(status);
  return events;
}

/** A task call's updates: its start, then its completion with `value` as the result. */
function task(callId: string, description: string, value: Record<string, unknown>, args: Record<string, unknown> = {}): { start: CursorInteractionUpdate; complete: CursorInteractionUpdate } {
  const toolCall = { type: "task", args: { description, prompt: `Do ${description}.`, subagentType: { kind: "unspecified" }, ...args } };
  return {
    start: { type: "tool-call-started", callId, toolCall, modelCallId: "model_1" } as CursorInteractionUpdate,
    complete: { type: "tool-call-completed", callId, toolCall: { ...toolCall, result: { status: "success", value } }, modelCallId: "model_1" } as CursorInteractionUpdate,
  };
}

/** One of a subagent's own updates, as the run delivers it: inside a `tool-call-delta` of the task call that spawned it. */
function inside(callId: string, taskUpdate: Record<string, unknown>): CursorInteractionUpdate {
  return { type: "tool-call-delta", callId, modelCallId: "model_1", taskUpdate } as unknown as CursorInteractionUpdate;
}

function placement(item: Item): [string, string | undefined, string | undefined, string | undefined, string | undefined] {
  return [item.kind, item.text ?? item.reasoning ?? item.output, item.parentItemId, item.subagentId, item.status];
}

describe("Cursor subagent transcripts", () => {
  test("a captured run with two parallel subagents: each subagent's thinking, text and read arrive under its task call, apart from the run's own items, and folding it again gives the same events", () => {
    const events = fold(PARALLEL_SUBAGENTS);
    const state = reduceEvents(events);
    const items = [...state.items.values()];
    const spawns = items.filter((item) => item.kind === "subagent_spawn");
    assert.equal(spawns.length, 2);
    for (const spawn of spawns) assert.deepEqual([spawn.parentItemId, spawn.subagentId], [undefined, undefined], "the run's own task call has no owner and names no subagent");

    const records = [...state.subagents.values()];
    assert.deepEqual(
      records.map((record) => [record.name, record.parentItemId, record.parentTurnId, record.status, record.native.id]),
      [
        ["Read package.json", spawns[0]!.id, "turn_1", "completed", "a82c3b84-7d5d-454d-862d-cd679b05d294"],
        ["Read tsconfig.json", spawns[1]!.id, "turn_1", "completed", "d0126789-0630-470f-8cde-5d00afbe40cc"],
      ],
    );

    // What each subagent said and thought, straight from its own updates.
    const spoken = (callId: string, type: "text-delta" | "thinking-delta"): string =>
      PARALLEL_SUBAGENTS.flatMap((update) => {
        const nested = (update as { taskUpdate?: { type: string; text?: string } }).taskUpdate;
        return update.type === "tool-call-delta" && update.callId === callId && nested?.type === type ? [nested.text ?? ""] : [];
      }).join("");
    const callIds = spawns.map((spawn) => spawn.native.id!);
    records.forEach((record, index) => {
      const own = items.filter((item) => item.subagentId === record.id);
      assert.deepEqual(own.map((item) => item.kind), ["reasoning", "assistant_message", "file_read", "reasoning", "assistant_message"]);
      for (const item of own) assert.deepEqual([item.parentItemId, item.turnId, item.status], [spawns[index]!.id, "turn_1", "completed"]);
      assert.equal(own.filter((item) => item.kind === "assistant_message").map((item) => item.text).join(""), spoken(callIds[index]!, "text-delta"));
      assert.equal(own.filter((item) => item.kind === "reasoning").map((item) => item.reasoning).join(""), spoken(callIds[index]!, "thinking-delta"));
      assert.match(own[2]!.output ?? "", index === 0 ? /cursor-read-only-fixture/ : /compilerOptions/);
    });
    const childUpdates = PARALLEL_SUBAGENTS.filter((update) => update.type === "tool-call-delta");
    assert.equal(childUpdates.length, 186);
    const childItemIds = new Set(items.filter((item) => item.subagentId !== undefined).map((item) => item.id));
    assert.equal(
      events.filter((event) => event.body.type === "item.delta" && childItemIds.has(event.body.itemId)).length,
      childUpdates.filter((update) => ["text-delta", "thinking-delta"].includes((update as { taskUpdate: { type: string } }).taskUpdate.type)).length,
      "every text and thinking update of a subagent streams into its items",
    );

    // The run's own items keep the positions they had before subagents were read.
    const own = items.filter((item) => item.subagentId === undefined);
    assert.deepEqual(
      own.map((item) => [item.native.ordinal, item.native.fingerprint, item.kind]),
      [
        [0, "user", "user_message"],
        [1, "reasoning", "reasoning"],
        [2, "assistant", "assistant_message"],
        [3, "tool:task", "subagent_spawn"],
        [4, "tool:task", "subagent_spawn"],
        [5, "reasoning", "reasoning"],
        [6, "assistant", "assistant_message"],
      ],
    );
    const runText = PARALLEL_SUBAGENTS.flatMap((update) => (update.type === "text-delta" ? [update.text] : [])).join("");
    assert.equal(own.filter((item) => item.kind === "assistant_message").map((item) => item.text).join(""), runText, "no subagent text reaches the run's messages");

    assert.deepEqual(fold(PARALLEL_SUBAGENTS).map((event) => event.body), events.map((event) => event.body), "the same updates give the same events, ids included");
  });

  test("a background subagent keeps its transcript open past its task call's acknowledgement, and settles with the run", () => {
    const call = task("call_bg", "Watch the build", { isBackground: true, backgroundReason: "agentRequest" }, { agentId: "agent_bg" });
    const events = fold([
      call.start,
      inside("call_bg", { type: "text-delta", text: "Watching." }),
      call.complete,
      { type: "text-delta", text: "It runs in the background." } as CursorInteractionUpdate,
      { type: "step-completed", stepId: 1, stepDurationMs: 1 } as CursorInteractionUpdate,
      inside("call_bg", { type: "text-delta", text: " Still watching." }),
      inside("call_bg", { type: "tool-call-started", callId: "call_ls", toolCall: { type: "ls", args: { path: "/work" } } }),
    ]);
    const state = reduceEvents(events);
    const items = [...state.items.values()];
    const spawn = items.find((item) => item.kind === "subagent_spawn")!;
    const record = [...state.subagents.values()][0]!;
    assert.equal(spawn.status, "completed", "the call returned at once");
    assert.deepEqual(
      items.filter((item) => item.subagentId === record.id).map(placement),
      [
        ["assistant_message", "Watching. Still watching.", spawn.id, record.id, "completed"],
        ["file_search", undefined, spawn.id, record.id, "completed"],
      ],
      "the subagent's work after the acknowledgement stays under its call, and the run's end closes what it left open",
    );
    assert.deepEqual([record.status, record.outcome], ["completed", { status: "completed" }]);
    const statuses = events.flatMap((event) => (event.body.type === "subagent.upsert" && event.body.subagent.status !== undefined ? [event.body.subagent.status] : []));
    assert.deepEqual(statuses, ["running", "completed"], "it ran until the run ended, not until its call returned");
  });

  test("a subagent's updates that arrive before its task call started wait for the call, then land under it", () => {
    const call = task("call_early", "Look early", { isBackground: false }, { agentId: "agent_early" });
    const early = fold([inside("call_early", { type: "thinking-delta", text: "Hm." }), inside("call_early", { type: "text-delta", text: "Early." }), call.start, inside("call_early", { type: "text-delta", text: " Late." }), call.complete]);
    const ordered = fold([call.start, inside("call_early", { type: "thinking-delta", text: "Hm." }), inside("call_early", { type: "text-delta", text: "Early." }), inside("call_early", { type: "text-delta", text: " Late." }), call.complete]);
    const earlyState = reduceEvents(early);
    const spawn = [...earlyState.items.values()].find((item) => item.kind === "subagent_spawn")!;
    const record = [...earlyState.subagents.values()][0]!;
    assert.deepEqual(
      [...earlyState.items.values()].filter((item) => item.subagentId === record.id).map(placement),
      [
        ["reasoning", "Hm.", spawn.id, record.id, "completed"],
        ["assistant_message", "Early. Late.", spawn.id, record.id, "completed"],
      ],
    );
    const orderedState = reduceEvents(ordered);
    const strip = (item: Item): Item => ({ ...item, startedAt: "", completedAt: "" });
    assert.deepEqual([...earlyState.items.values()].map(strip).sort((a, b) => a.id.localeCompare(b.id)), [...orderedState.items.values()].map(strip).sort((a, b) => a.id.localeCompare(b.id)), "either order gives the same items and ids");
    assert.deepEqual([...earlyState.subagents.values()], [...orderedState.subagents.values()]);
  });

  test("a subagent's own task call nests: the call is the subagent's item, carrying it as owner, and the nested subagent's record points to that call", () => {
    const outer = task("call_outer", "Lead", { isBackground: false }, { agentId: "agent_outer" });
    const events = fold([
      outer.start,
      inside("call_outer", { type: "text-delta", text: "Delegating." }),
      inside("call_outer", { type: "tool-call-started", callId: "call_inner", toolCall: { type: "task", args: { description: "Help", prompt: "Help out.", agentId: "agent_inner" } } }),
      inside("call_outer", { type: "tool-call-completed", callId: "call_inner", toolCall: { type: "task", args: { description: "Help", prompt: "Help out.", agentId: "agent_inner" }, result: { status: "success", value: { isBackground: false } } } }),
      outer.complete,
    ]);
    const state = reduceEvents(events);
    const items = [...state.items.values()];
    const spawn = items.find((item) => item.kind === "subagent_spawn" && item.parentItemId === undefined)!;
    const outerRecord = [...state.subagents.values()].find((record) => record.parentItemId === spawn.id)!;
    const nested = items.find((item) => item.kind === "subagent_spawn" && item.parentItemId === spawn.id)!;
    assert.equal(spawn.subagentId, undefined);
    assert.equal(nested.subagentId, outerRecord.id, "a spawn call inside a subagent carries that subagent, its owner");
    const innerRecord = [...state.subagents.values()].find((record) => record.parentItemId === nested.id)!;
    assert.deepEqual([innerRecord.name, innerRecord.parentTurnId, innerRecord.status, innerRecord.native.id], ["Help", "turn_1", "completed", "agent_inner"]);
    assert.notEqual(innerRecord.id, outerRecord.id);
  });
});

describe("Cursor subagent transcripts through the session", () => {
  const rigs: CursorTestRig[] = [];
  after(async () => {
    for (const rig of rigs) await rig.close();
  });

  test("a task call's tool-call-delta updates reach the host as the subagent's items, through the SDK's onDelta", async () => {
    const target = await openCursorRig();
    rigs.push(target);
    const { session, events } = await target.open();
    const thread = await session.createThread({ cwd: target.cwd, policy: policy(target.cwd) });
    const { turnId, run } = await target.turn(session, thread.id, "Delegate the reading.");
    const call = task("tool_task", "Read the README", { agentId: "agent_r", isBackground: false, backgroundReason: "unspecified" }, { agentId: "agent_r" });
    await run.update(call.start as never);
    await run.update(inside("tool_task", { type: "thinking-delta", text: "Reading it." }) as never);
    await run.update(inside("tool_task", { type: "thinking-completed", thinkingDurationMs: 1 }) as never);
    await run.update(inside("tool_task", { type: "text-delta", text: "CHILD_TEXT" }) as never);
    await run.update(inside("tool_task", { type: "step-completed", stepId: 1, stepDurationMs: 1 }) as never);
    await run.update(call.complete as never);
    await run.say("PARENT_TEXT");
    await run.endTurn();
    run.finish();
    assert.equal((await target.terminal(events, turnId)).status, "completed");

    const grammar = new EventGrammar({ mode: "strict" });
    for (const event of events) grammar.observe(event);
    const state = reduceEvents(events);
    const items = [...state.items.values()];
    const spawn = items.find((item) => item.kind === "subagent_spawn")!;
    const record = [...state.subagents.values()][0]!;
    assert.deepEqual(
      items.filter((item) => item.parentItemId === spawn.id).map(placement),
      [
        ["reasoning", "Reading it.", spawn.id, record.id, "completed"],
        ["assistant_message", "CHILD_TEXT", spawn.id, record.id, "completed"],
      ],
    );
    assert.deepEqual(items.filter((item) => item.kind === "assistant_message" && item.subagentId === undefined).map((item) => item.text), ["PARENT_TEXT"]);
    for (const event of events) if (event.body.type === "item.upsert" || event.body.type === "item.delta") assert.equal(event.turnId, turnId);
  });
});
