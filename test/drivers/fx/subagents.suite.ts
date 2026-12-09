// fx's `subagent` tool. fx streams no frames of a subagent's own over ACP, so
// the driver shows what the call proves: a `run` call starts a new subagent,
// whose record points to the call and ends with the call's outcome. A
// `message` call may start a named subagent or continue one, and nothing on
// the wire says which, so it stays a tool call. The frames follow fx's own
// subagent tool at 0.0.14 (SOURCES.md): arguments wrapped in `request` or
// flat, a result of `{"ok":…,"result":…}` that fx may clip, an error
// envelope for a failed call, and `pending` when the subagent runs on.

import assert from "node:assert/strict";
import { test } from "node:test";
import { FX_DEFAULT_CONFIG, fxDriver } from "../../../src/drivers/fx/index.ts";
import type { AriEvent, Item, Subagent } from "../../../src/index.ts";
import type { FakeNativeTurn } from "../acp/harness.ts";
import { openRig, until } from "../acp/rig.ts";

/** The fields of every `subagent.upsert` of one subagent, merged in order. */
function subagentRecords(events: readonly AriEvent[]): Map<string, Partial<Subagent>> {
  const records = new Map<string, Partial<Subagent>>();
  for (const event of events) {
    if (event.body.type !== "subagent.upsert") continue;
    const patch = event.body.subagent;
    records.set(patch.id, { ...records.get(patch.id), ...(patch as Partial<Subagent>) });
  }
  return records;
}

/** The fields of every `item.upsert` of one item, merged in order. */
function itemsById(events: readonly AriEvent[]): Map<string, Partial<Item>> {
  const items = new Map<string, Partial<Item>>();
  for (const event of events) {
    if (event.body.type !== "item.upsert") continue;
    const patch = event.body.item;
    items.set(patch.id, { ...items.get(patch.id), ...(patch as Partial<Item>) });
  }
  return items;
}

function result(text: string): Array<{ type: "content"; content: { type: "text"; text: string } }> {
  return [{ type: "content", content: { type: "text", text } }];
}

test("fx: a `run` call starts a subagent under the call, which ends with the call's outcome; a `message` call stays a tool call", async () => {
  const rig = await openRig({ name: "fx-subagents", driver: fxDriver, config: { ...FX_DEFAULT_CONFIG }, executable: "fx", protocol: 1 });
  try {
    const { session, events, waitFor } = await rig.open();
    assert.deepEqual(session.capabilities().subagents, { supported: true, exposesThreadIds: false, lifecycle: true, wait: false, stop: false });
    const thread = await session.createThread({ cwd: rig.cwd, policy: rig.policy() });
    const started = await session.startTurn({ threadId: thread.id, clientTurnKey: "k1", intent: "start", content: [{ type: "text", text: "Delegate" }] });
    const turnId = started.status === "accepted" ? started.turnId : "";
    const native = (await rig.nextTurn()) as FakeNativeTurn;
    const toolItem = (callId: string): Partial<Item> => [...itemsById(events).values()].find((item) => item.native?.id === callId) ?? {};

    // fx 0.0.14 wraps the arguments in `request`.
    await native.raw({ sessionUpdate: "tool_call", toolCallId: "run-1", name: "subagent", title: "subagent", kind: "other", status: "in_progress", rawInput: { request: { action: "run", task: "Review the diff" } } });
    const opened = await waitFor((event) => event.body.type === "subagent.upsert", "the run's subagent");
    const run = toolItem("run-1");
    assert.equal(run.subagentId, undefined, "the spawn call is the parent's own item");
    assert.ok(opened.body.type === "subagent.upsert");
    assert.equal(opened.turnId, turnId);
    const first = opened.body.subagent;
    assert.equal(first.parentItemId, run.id);
    assert.equal(first.parentThreadId, thread.id);
    assert.equal(first.parentTurnId, turnId);
    assert.equal(first.status, "running");
    assert.equal(first.prompt, "Review the diff");
    await native.raw({ sessionUpdate: "tool_call_update", toolCallId: "run-1", status: "completed", content: result('{"ok":true,"result":"Looks good","error_code":null}') });
    await waitFor((event) => event.body.type === "subagent.upsert" && event.body.subagent.status === "completed", "the run's outcome");
    assert.deepEqual(subagentRecords(events).get(first.id)?.outcome, { status: "completed", summary: "Looks good" });

    // A message names a subagent fx may make or may already have: not a proven spawn.
    await native.raw({ sessionUpdate: "tool_call", toolCallId: "message-1", name: "subagent", title: "subagent", kind: "other", status: "in_progress", rawInput: { action: "message", agent: "reviewer", message: "Check the tests too" } });
    await native.raw({ sessionUpdate: "tool_call_update", toolCallId: "message-1", status: "completed", content: result('{"ok":true,"result":"Tests pass","error_code":null}') });
    await until(() => (toolItem("message-1").status === "completed" ? true : undefined), "the message call's end");

    // Later fx sends the arguments flat. fx clips a long result: the readable part is kept, marked as cut.
    await native.raw({ sessionUpdate: "tool_call", toolCallId: "run-2", name: "subagent", title: "subagent", kind: "other", status: "in_progress", rawInput: { action: "run", task: "Summarise the logs" } });
    await native.raw({ sessionUpdate: "tool_call_update", toolCallId: "run-2", status: "completed", content: result('{"ok":true,"result":"The logs show three restarts, each after the cache filled; the first at 02:14, the sec') });
    // A failed call carries fx's error envelope.
    await native.raw({ sessionUpdate: "tool_call", toolCallId: "run-3", name: "subagent", title: "subagent", kind: "other", status: "in_progress", rawInput: { action: "run", task: "Deploy" } });
    await native.raw({ sessionUpdate: "tool_call_update", toolCallId: "run-3", status: "failed", content: result('{"error":{"message":"Cancelled","code":"cancelled"}}') });
    // A run the user steered past returns `pending`: the subagent runs on, and fx reports it later in its own words.
    await native.raw({ sessionUpdate: "tool_call", toolCallId: "run-4", name: "subagent", title: "subagent", kind: "other", status: "in_progress", rawInput: { action: "run", task: "Profile the build" } });
    await native.raw({ sessionUpdate: "tool_call_update", toolCallId: "run-4", status: "completed", content: result('{"ok":true,"result":"The subagent is still running.","error_code":null,"pending":true}') });
    // A tool of another name with the same arguments is only a tool.
    await native.raw({ sessionUpdate: "tool_call", toolCallId: "other-1", name: "delegate", title: "delegate", kind: "other", status: "completed", rawInput: { action: "run", task: "Nothing" } });
    await native.complete();
    await waitFor((event) => event.body.type === "turn.terminal", "the turn's end");

    const records = [...subagentRecords(events).values()];
    assert.deepEqual(
      records.map((record) => [record.parentItemId, record.prompt, record.status, record.outcome]),
      [
        [toolItem("run-1").id, "Review the diff", "completed", { status: "completed", summary: "Looks good" }],
        [toolItem("run-2").id, "Summarise the logs", "completed", { status: "completed", summary: "The logs show three restarts, each after the cache filled; the first at 02:14, the sec…" }],
        [toolItem("run-3").id, "Deploy", "failed", { status: "failed", failure: { class: "provider_error", message: "Cancelled", code: "cancelled", retryable: false } }],
        [toolItem("run-4").id, "Profile the build", "running", undefined],
      ],
    );
    for (const callId of ["run-1", "run-2", "run-3", "run-4", "message-1", "other-1"]) assert.equal(toolItem(callId).subagentId, undefined, `${callId} names no subagent`);
  } finally {
    await rig.cleanup();
  }
});
