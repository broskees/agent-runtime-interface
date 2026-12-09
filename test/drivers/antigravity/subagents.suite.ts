// Antigravity's subagent launches. `agy` starts a subagent with
// `invoke_subagent` and a team of workers with `swarm` (`action: "add"`); the
// call completes once they are launched, and they run on detached. Over ACP
// `agy` sends nothing of a subagent's own after that, so the driver shows each
// confirmed launch as a subagent under its call, settled with the launch.
//
// The `invoke_subagent` and `swarm add` frames are those `agy` 1.5.24 sent in
// a live run (SOURCES.md): `name`, `title`, `kind: "other"`, `rawInput`, and
// the call completed at once with no output. So each record settles with its
// launch, with an outcome that says it runs on unreported. The batch form
// (`{ "Subagents": [...] }`) and a `swarm add` output that names the worker's
// conversation (`conversation_id`) come from a public client of `agy`
// (docs/drivers/antigravity.md, Sources).

import assert from "node:assert/strict";
import { test } from "node:test";
import { ANTIGRAVITY_DEFAULT_CONFIG, antigravityDriver } from "../../../src/drivers/antigravity/index.ts";
import type { AntigravityConfig } from "../../../src/drivers/antigravity/index.ts";
import type { AriEvent, Item, Subagent } from "../../../src/index.ts";
import type { FakeNativeTurn } from "../acp/harness.ts";
import { openRig, until } from "../acp/rig.ts";

function subagentRecords(events: readonly AriEvent[]): Array<Partial<Subagent>> {
  const records = new Map<string, Partial<Subagent>>();
  for (const event of events) {
    if (event.body.type !== "subagent.upsert") continue;
    const patch = event.body.subagent;
    records.set(patch.id, { ...records.get(patch.id), ...(patch as Partial<Subagent>) });
  }
  return [...records.values()];
}

function toolItem(events: readonly AriEvent[], callId: string): Partial<Item> {
  let item: Partial<Item> = {};
  for (const event of events) {
    if (event.body.type !== "item.upsert") continue;
    if (event.body.item.native?.id === callId || event.body.item.id === item.id) item = { ...item, ...(event.body.item as Partial<Item>) };
  }
  return item;
}

const INVOKE = { name: "invoke_subagent", title: "Run invoke_subagent", kind: "other" } as const;
const SWARM = { name: "swarm", title: "Run swarm", kind: "other" } as const;

test("antigravity: each confirmed launch is a subagent under its call, a swarm's workers each their own, settled with the launch", async () => {
  const config: AntigravityConfig = { ...ANTIGRAVITY_DEFAULT_CONFIG };
  const rig = await openRig({ name: "antigravity-subagents", driver: antigravityDriver, config, executable: "agy", protocol: 1, agentArgs: ["--print-version", "1.5.24"] });
  try {
    const { session, events, waitFor } = await rig.open();
    assert.deepEqual(session.capabilities().subagents, { supported: true, exposesThreadIds: false, lifecycle: false, wait: false, stop: false });
    const thread = await session.createThread({ cwd: rig.cwd, policy: rig.policy() });
    const started = await session.startTurn({ threadId: thread.id, clientTurnKey: "k1", intent: "start", content: [{ type: "text", text: "Launch helpers" }] });
    const turnId = started.status === "accepted" ? started.turnId : "";
    const native = (await rig.nextTurn()) as FakeNativeTurn;

    // agy 1.5.24: one subagent per invoke_subagent call. It is launched once the call completes.
    const alpha = { Prompt: "Reply with the single word alpha and nothing else.", Role: "Alpha Responder", TypeName: "self" };
    await native.raw({ sessionUpdate: "tool_call", toolCallId: "call_1", ...INVOKE, status: "in_progress", rawInput: alpha });
    await until(() => (toolItem(events, "call_1").status === "running" ? true : undefined), "the invoke_subagent call");
    assert.deepEqual(subagentRecords(events), [], "a launch is confirmed only when its call completes");
    await native.raw({ sessionUpdate: "tool_call_update", toolCallId: "call_1", ...INVOKE, status: "completed", rawInput: alpha });
    const launched = await waitFor((event) => event.body.type === "subagent.upsert", "the launched subagent");
    assert.equal(launched.turnId, turnId);

    // A swarm `add` with two tasks launches two workers in one call, named after the swarm's name.
    const workers = { action: "add", brief: "Follow your assigned task exactly.", name: "worker", tasks: ["reply with gamma", "reply with delta"] };
    await native.raw({ sessionUpdate: "tool_call", toolCallId: "call_2", ...SWARM, status: "in_progress", rawInput: workers });
    await native.raw({ sessionUpdate: "tool_call_update", toolCallId: "call_2", ...SWARM, status: "completed", rawInput: workers });
    // One worker, whose conversation the output names.
    const one = { action: "add", name: "scout", brief: "Map the repository." };
    await native.raw({ sessionUpdate: "tool_call", toolCallId: "call_3", ...SWARM, status: "completed", rawInput: one, rawOutput: { conversation_id: "conv-scout", model: "gemini-4-neon-medium" } });
    // The batch form: one invoke_subagent call, several subagents, no child ids.
    const batch = { Subagents: [{ Role: "Reader", Prompt: "Read the docs." }, { Role: "Writer", Prompt: "Draft the summary." }] };
    await native.raw({ sessionUpdate: "tool_call", toolCallId: "call_4", ...INVOKE, status: "completed", rawInput: batch });

    // Not launches: a call the user declined, another swarm action, and an MCP tool that shares the name.
    await native.raw({ sessionUpdate: "tool_call", toolCallId: "call_5", ...INVOKE, status: "pending", rawInput: alpha });
    await native.raw({ sessionUpdate: "tool_call_update", toolCallId: "call_5", status: "failed" });
    await native.raw({ sessionUpdate: "tool_call", toolCallId: "call_6", ...SWARM, status: "completed", rawInput: { action: "status" } });
    await native.raw({ sessionUpdate: "tool_call", toolCallId: "call_7", ...INVOKE, status: "completed", rawInput: alpha, _meta: { is_mcp_tool_call: true } });
    await native.complete();
    await waitFor((event) => event.body.type === "turn.terminal", "the turn's end");

    const call = (id: string): string | undefined => toolItem(events, id).id;
    const launchOutcome = { status: "completed", summary: "Launched; Antigravity runs it in the background and doesn't report when it ends." };
    assert.deepEqual(
      subagentRecords(events).map((record) => [record.parentItemId, record.parentTurnId, record.name, record.prompt, record.native, record.status, record.outcome]),
      [
        [call("call_1"), turnId, "Alpha Responder", alpha.Prompt, { id: null, strength: "none", ordinal: 0 }, "completed", launchOutcome],
        [call("call_2"), turnId, "worker-1", "Follow your assigned task exactly.\n\nreply with gamma", { id: null, strength: "none", ordinal: 0 }, "completed", launchOutcome],
        [call("call_2"), turnId, "worker-2", "Follow your assigned task exactly.\n\nreply with delta", { id: null, strength: "none", ordinal: 1 }, "completed", launchOutcome],
        [call("call_3"), turnId, "scout", "Map the repository.", { id: "conv-scout", strength: "strong" }, "completed", launchOutcome],
        [call("call_4"), turnId, "Reader", "Read the docs.", { id: null, strength: "none", ordinal: 0 }, "completed", launchOutcome],
        [call("call_4"), turnId, "Writer", "Draft the summary.", { id: null, strength: "none", ordinal: 1 }, "completed", launchOutcome],
      ],
    );
    for (const record of subagentRecords(events)) assert.ok(record.completedAt !== undefined, "a record settles when its launch completes");
    for (const id of ["call_1", "call_2", "call_3", "call_4", "call_5", "call_6", "call_7"]) assert.equal(toolItem(events, id).subagentId, undefined, `${id} names no subagent`);
    assert.equal(new Set(subagentRecords(events).map((record) => record.id)).size, 6, "every launch has its own id");
  } finally {
    await rig.cleanup();
  }
});
