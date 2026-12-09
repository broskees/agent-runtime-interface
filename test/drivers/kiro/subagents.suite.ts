// Kiro runs a subagent inside its parent's own ACP session: the spawn call
// carries `_meta.kiro` with kind `agent-subtask` and the subtask's id, and
// each frame of the subtask carries that id too (SOURCES.md). The driver
// routes a subtask's frames by that id before the parent's own text, so two
// subtasks streaming at once never join each other's text or the parent's.

import assert from "node:assert/strict";
import { test } from "node:test";
import { KIRO_DEFAULT_CONFIG, kiroDriver } from "../../../src/drivers/kiro/index.ts";
import type { FakeNativeTurn } from "../acp/harness.ts";
import { openRig } from "../acp/rig.ts";
import { placed, recorded, treeOf } from "../acp/subagent-tree.ts";
import { KIRO_MODES_V1, KIRO_OPTIONS_V1 } from "./fixtures.ts";

const KIRO_ARGS = ["--load", "--config-options", JSON.stringify(KIRO_OPTIONS_V1), "--modes", JSON.stringify(KIRO_MODES_V1), "--print-version", "kiro-cli 3.0.0"];

type Update = { [key: string]: unknown };

/** Kiro's call that starts subtask `subtask`. */
function spawn(toolCallId: string, subtask: string, name: string, prompt: string): Update {
  return { sessionUpdate: "tool_call", toolCallId, title: "invoke_sub_agent", kind: "other", status: "in_progress", rawInput: { name, prompt }, _meta: { kiro: { kind: "agent-subtask", agentSubtaskId: subtask } } };
}

/** A frame of subtask `subtask`, in its parent's session. */
function of(subtask: string, update: Update): Update {
  return { ...update, _meta: { kiro: { agentSubtaskId: subtask } } };
}

function chunk(text: string): Update {
  return { sessionUpdate: "agent_message_chunk", content: { type: "text", text } };
}

async function opened() {
  const rig = await openRig({ name: "kiro subagents", driver: kiroDriver, config: { ...KIRO_DEFAULT_CONFIG }, executable: "kiro-cli", protocol: 1, agentArgs: KIRO_ARGS });
  const session = await rig.open();
  const thread = await session.session.createThread({ cwd: rig.cwd, policy: rig.policy("approval_required") });
  const started = await session.session.startTurn({ threadId: thread.id, clientTurnKey: "k1", intent: "start", content: [{ type: "text", text: "Split the work." }] });
  const turnId = (started as { turnId: string }).turnId;
  const native = (await rig.nextTurn()) as FakeNativeTurn;
  const end = async (): Promise<void> => {
    await native.complete();
    await session.waitFor((event) => event.body.type === "turn.terminal", "turn.terminal");
  };
  return { rig, session, thread, turnId, native, end };
}

test("kiro: two interleaved subtasks each nest under their own spawn call, and neither joins the other's text or the parent's", async () => {
  const { rig, session, turnId, native, end } = await opened();
  try {
    await native.raw(spawn("tc-a", "st-a", "researcher", "Find the bug"));
    await native.raw(spawn("tc-b", "st-b", "reviewer", "Review the fix"));
    await native.raw(chunk("PARENT_A"));
    await native.raw(of("st-a", chunk("A1")));
    await native.raw(of("st-b", chunk("B1")));
    await native.raw(of("st-a", chunk("A2")));
    await native.raw(of("st-b", { sessionUpdate: "tool_call", toolCallId: "tb-1", title: "Read file", kind: "read", status: "in_progress" }));
    await native.raw(of("st-b", { sessionUpdate: "tool_call_update", toolCallId: "tb-1", status: "completed" }));
    await native.raw(chunk("PARENT_B"));
    await native.raw({ sessionUpdate: "tool_call_update", toolCallId: "tc-a", status: "completed", rawOutput: "The bug is in parse()." });
    await native.raw({ sessionUpdate: "tool_call_update", toolCallId: "tc-b", status: "failed", rawOutput: "The reviewer gave up." });
    await end();

    const tree = treeOf(session.events);
    const [spawnA, spawnB] = [tree.item("invoke_sub_agent"), tree.items.filter((item) => item.kind === "subagent_spawn")[1]!];
    assert.deepEqual([spawnA.kind, spawnA.subagentId, spawnB.kind, spawnB.subagentId], ["subagent_spawn", undefined, "subagent_spawn", undefined]);
    const byName = new Map(tree.subagents.map((subagent) => [subagent.name, subagent]));
    const [a, b] = [byName.get("researcher")!, byName.get("reviewer")!];
    assert.deepEqual([recorded(a), recorded(b)], [
      ["researcher", turnId, spawnA.id, "completed"],
      ["reviewer", turnId, spawnB.id, "failed"],
    ]);
    assert.deepEqual([a.prompt, a.outcome?.summary, b.outcome?.failure?.message], ["Find the bug", "The bug is in parse().", "The reviewer gave up."]);
    assert.deepEqual(tree.under(spawnA.id).map(placed), [["assistant_message", "A1A2", turnId, spawnA.id, a.id, "completed"]]);
    assert.deepEqual(tree.under(spawnB.id).map(placed), [
      ["assistant_message", "B1", turnId, spawnB.id, b.id, "completed"],
      ["file_read", "Read file", turnId, spawnB.id, b.id, "completed"],
    ]);
    assert.deepEqual(tree.items.filter((item) => item.kind === "assistant_message" && item.subagentId === undefined).map((item) => item.text), ["PARENT_APARENT_B"]);
  } finally {
    await rig.cleanup();
  }
});

test("kiro: either arrival order gives the same tree: a subtask's frames before its spawn call wait and land under it", async () => {
  const shapes: unknown[] = [];
  for (const order of ["spawn first", "frames first"] as const) {
    const { rig, session, turnId, native, end } = await opened();
    try {
      if (order === "spawn first") await native.raw(spawn("tc-c", "st-c", "helper", "Help"));
      await native.raw(of("st-c", chunk("C1")));
      if (order === "frames first") await native.raw(spawn("tc-c", "st-c", "helper", "Help"));
      await native.raw(of("st-c", chunk("C2")));
      await native.raw({ sessionUpdate: "tool_call_update", toolCallId: "tc-c", status: "completed" });
      await end();
      const tree = treeOf(session.events);
      const call = tree.item("invoke_sub_agent");
      const child = tree.subagents[0]!;
      shapes.push({
        record: [child.name, child.prompt, child.parentTurnId === turnId, child.parentItemId === call.id, child.status],
        items: tree.under(call.id).map((item) => [item.kind, item.text, item.subagentId === child.id, item.status]),
      });
    } finally {
      await rig.cleanup();
    }
  }
  assert.deepEqual(shapes[0], { record: ["helper", "Help", true, true, "completed"], items: [["assistant_message", "C1C2", true, "completed"]] });
  assert.deepEqual(shapes[1], shapes[0]);
});
