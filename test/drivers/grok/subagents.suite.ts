// Grok runs each subagent in a child ACP session of its own, without ACP's
// `subagent_update`: an `_x.ai/session_notification` on the parent reports
// `subagent_spawned` and `subagent_finished` with the child's session id, the
// child's first frame names the spawn call (`_meta.taskCallId`), and the spawn
// call's result names the child (`subagent_id`). The frames below follow a
// live Grok 2.0.9 run (SOURCES.md); an older Grok that sends no
// `subagent_spawned` names its child only in the spawn's acknowledgement.

import assert from "node:assert/strict";
import { test } from "node:test";
import { GROK_DEFAULT_CONFIG, grokDriver } from "../../../src/drivers/grok/index.ts";
import type { FakeNativeTurn } from "../acp/harness.ts";
import { openRig } from "../acp/rig.ts";
import { passedOn, placed, recorded, treeOf } from "../acp/subagent-tree.ts";

const CHILD = "9b46cd2a-25f3-46ba-9ab1-d4ca55fcf9c8";
const SPAWN = "call-3e3f7592-0\nfc_edf2298d_0";
const TOOL_META = { "x.ai/tool": { version: 1, name: "spawn_subagent", kind: "task", namespace: "grok_build", label: "Subagent", read_only: false } };

async function opened() {
  const rig = await openRig({ name: "grok subagents", driver: grokDriver, config: { ...GROK_DEFAULT_CONFIG }, executable: "grok", protocol: 1 });
  const session = await rig.open();
  const thread = await session.session.createThread({ cwd: rig.cwd, policy: rig.policy("full_access") });
  const started = await session.session.startTurn({ threadId: thread.id, clientTurnKey: "k1", intent: "start", content: [{ type: "text", text: "Spawn one subagent." }] });
  const turnId = (started as { turnId: string }).turnId;
  const native = (await rig.nextTurn()) as FakeNativeTurn;
  const notice = (update: { [key: string]: unknown }): Promise<void> => native.notify("_x.ai/session_notification", { sessionId: thread.handle!, update });
  const end = async (): Promise<void> => {
    await native.complete();
    await session.waitFor((event) => event.body.type === "turn.terminal", "turn.terminal");
  };
  return { rig, session, thread, turnId, native, notice, end };
}

test("grok: a subagent's child session nests under its spawn_subagent call, from subagent_spawned to subagent_finished", async () => {
  const { rig, session, turnId, native, notice, end } = await opened();
  try {
    await native.raw({ sessionUpdate: "tool_call", toolCallId: SPAWN, title: "spawn_subagent", rawInput: { prompt: "Reply with pong.", description: "Reply pong" }, _meta: TOOL_META });
    await native.raw({ sessionUpdate: "tool_call_update", toolCallId: SPAWN, kind: "other", title: "Reply pong", rawInput: { variant: "Task", prompt: "Reply with pong.", description: "Reply pong", run_in_background: false, task_id: null }, _meta: TOOL_META });
    await notice({ sessionUpdate: "subagent_spawned", subagent_id: CHILD, parent_session_id: "parent", child_session_id: CHILD, subagent_type: "general-purpose", description: "Reply pong", model: "grok-4.7-high" });
    await native.child(CHILD, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Reply with pong." }, _meta: { taskCallId: SPAWN, messageId: `subagent-task-${SPAWN}` } });
    await native.child(CHILD, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking." } });
    await native.child(CHILD, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "pong" } });
    await notice({ sessionUpdate: "subagent_finished", subagent_id: CHILD, child_session_id: CHILD, status: "completed", tool_calls: 0, turns: 1, output: "pong", will_wake: false });
    await native.raw({
      sessionUpdate: "tool_call_update",
      toolCallId: SPAWN,
      kind: "other",
      status: "completed",
      title: "Reply pong",
      content: [{ type: "content", content: { type: "text", text: `pong\n\n<subagent_result>\nsubagent_id: ${CHILD}\n</subagent_result>` } }],
      rawOutput: { type: "SubagentCompleted", output: "pong", subagent_id: CHILD, subagent_type: "general-purpose", tool_calls: 0, turns: 1 },
      _meta: TOOL_META,
    });
    await native.raw({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } });
    await end();

    const tree = treeOf(session.events);
    const spawn = tree.items.find((item) => item.kind === "subagent_spawn")!;
    assert.deepEqual([spawn.title, spawn.subagentId], ["Reply pong", undefined]);
    assert.equal(tree.subagents.length, 1);
    const child = tree.subagents[0]!;
    assert.deepEqual(recorded(child), ["Reply pong", turnId, spawn.id, "completed"]);
    assert.deepEqual([child.prompt, child.outcome?.summary], ["Reply with pong.", "pong"]);
    assert.deepEqual(tree.under(spawn.id).map(placed), [
      ["reasoning", "Thinking.", turnId, spawn.id, child.id, "completed"],
      ["assistant_message", "pong", turnId, spawn.id, child.id, "completed"],
    ]);
    assert.deepEqual(tree.items.filter((item) => item.kind === "assistant_message" && item.subagentId === undefined).map((item) => item.text), ["done"]);
    assert.deepEqual(passedOn(session.events, CHILD), [], "the child's frames are placed, none passed on as an unknown session's");
  } finally {
    await rig.cleanup();
  }
});

test("grok: either arrival order gives the same tree: a child's frames before the acknowledgement that names it wait and land under its spawn call", async () => {
  const shapes: unknown[] = [];
  for (const order of ["subagent_spawned first", "acknowledgement last"] as const) {
    const { rig, session, turnId, native, notice, end } = await opened();
    try {
      await native.raw({ sessionUpdate: "tool_call", toolCallId: SPAWN, title: "spawn_subagent", rawInput: { prompt: "Work.", description: "Background work", run_in_background: true }, _meta: TOOL_META });
      if (order === "subagent_spawned first") {
        await notice({ sessionUpdate: "subagent_spawned", subagent_id: CHILD, child_session_id: CHILD, description: "Background work" });
        await native.child(CHILD, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "Work." }, _meta: { taskCallId: SPAWN } });
      }
      await native.child(CHILD, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "CHILD_TEXT" } });
      // The acknowledgement of a background spawn: the call ends, and the child runs on.
      await native.raw({ sessionUpdate: "tool_call_update", toolCallId: SPAWN, status: "completed", content: [{ type: "content", content: { type: "text", text: `Subagent started in background.\nsubagent_id: ${CHILD}` } }], _meta: TOOL_META });
      await native.child(CHILD, { sessionUpdate: "tool_call", toolCallId: "c-1", title: "Read file", kind: "read", status: "in_progress" });
      await notice({ sessionUpdate: "subagent_finished", child_session_id: CHILD, status: "completed", output: "worked" });
      await end();
      const tree = treeOf(session.events);
      const spawn = tree.items.find((item) => item.kind === "subagent_spawn")!;
      const child = tree.subagents[0]!;
      shapes.push({
        record: [child.name, child.prompt, child.parentTurnId === turnId, child.parentItemId === spawn.id, child.status, tree.subagents.length],
        items: tree.under(spawn.id).map((item) => [item.kind, item.text ?? item.tool?.name, item.subagentId === child.id, item.status]),
      });
    } finally {
      await rig.cleanup();
    }
  }
  assert.deepEqual(shapes[0], {
    record: ["Background work", "Work.", true, true, "completed", 1],
    items: [
      ["assistant_message", "CHILD_TEXT", true, "completed"],
      ["file_read", "Read file", true, "completed"],
    ],
  });
  assert.deepEqual(shapes[1], shapes[0]);
});
