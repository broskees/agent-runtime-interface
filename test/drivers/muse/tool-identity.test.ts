// What a host can match a Muse tool call by. An MSP `toolCall` item carries
// its `itemId` ("the item's identity across its whole lifecycle"), `tool`
// ("tool name") and `args` ("the tool call's arguments as a string, usually
// JSON"), and nothing that names an MCP server (`Item` in the Muse SDK's
// `dist/src/msp.d.ts`, 1.4.25). So every tool item, whatever kind the driver
// gives it, keeps the call's native id, `tool.name` and `tool.input` from the
// `item/started` that opens it through the `item/completed` that settles it,
// and none gets `tool.server`: not from the name, the arguments or a key
// named `server` in them. Every id, name and input here is synthetic.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { AriEvent } from "../../../src/index.ts";
import { FRAME_LOG } from "./frames.ts";
import { museRig, policy, until } from "./rig.ts";

/** The `toolCall` items the fake Muse opened with `item/started`, as their frames carried them. */
function startedToolCalls(): Array<{ itemId: string; tool: string; args: string }> {
  return FRAME_LOG.frames.flatMap((frame) => {
    if (frame.direction !== "server" || frame.method !== "item/started") return [];
    const item = (frame.frame as { params?: { item?: { itemId: string; kind: string; tool?: string; args?: string } } }).params?.item;
    return item?.kind === "toolCall" && item.tool !== undefined && item.args !== undefined ? [{ itemId: item.itemId, tool: item.tool, args: item.args }] : [];
  });
}

/** Every patch the host got for the item whose native id is `nativeId`, in order. */
function patchesFor(events: readonly AriEvent[], nativeId: string): Array<{ [field: string]: unknown }> {
  const opened = events.find((event) => event.body.type === "item.upsert" && event.body.item.native?.id === nativeId);
  if (opened === undefined || opened.body.type !== "item.upsert") throw new Error(`no item for ${nativeId}`);
  const itemId = opened.body.item.id;
  return events.flatMap((event) => (event.body.type === "item.upsert" && event.body.item.id === itemId ? [event.body.item as { [field: string]: unknown }] : []));
}

/** The item as a host holds it after applying its upserts in order: an omitted field is unchanged, null clears it, a value replaces it whole. */
function folded(events: readonly AriEvent[], nativeId: string): { [field: string]: unknown } {
  const item: { [field: string]: unknown } = {};
  for (const patch of patchesFor(events, nativeId)) {
    for (const [field, value] of Object.entries(patch)) {
      if (value === null) delete item[field];
      else item[field] = value;
    }
  }
  return item;
}

test("muse: two calls of one tool, an unrelated tool and the tools the driver gives their own kinds keep their own ids, names and inputs from start through completion; nothing names a server", async () => {
  const rig = await museRig();
  try {
    const opened = await rig.open();
    const thread = await opened.session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd) });
    await opened.session.startTurn({ threadId: thread.id, clientTurnKey: "k1", intent: "start", content: [{ type: "text", text: "Ask me things" }] });
    const native = await rig.nextTurn();
    const before = startedToolCalls().length;

    // name, input, the kind the driver gives the call
    const calls = [
      { name: "ask_user_question", input: { question: "Which database?", options: ["Postgres", "SQLite"] }, output: "Postgres", kind: "tool_call" },
      { name: "ask_user_question", input: { question: "Which environment?", options: ["dev", "prod"] }, output: "dev", kind: "tool_call" },
      // An ordinary tool whose input holds a key named `server`: the input is the tool's own, never a server identity.
      { name: "read_file", input: { path: "README.md", server: "synthetic-server" }, output: "# Workspace", kind: "file_read" },
      { name: "shell", input: { command: "ls" }, output: "README.md", kind: "command_execution" },
      { name: "web_fetch", input: { url: "https://example.com" }, output: "Example Domain", kind: "web_search" },
    ];
    for (const call of calls) await native.runTool({ name: call.name, input: call.input, output: call.output });
    const wire = await until(() => {
      const found = startedToolCalls().slice(before);
      return found.length === calls.length ? found : undefined;
    }, "every toolCall item to start");
    await until(() => (wire.every(({ itemId }) => folded(opened.events, itemId)["status"] === "completed") ? true : undefined), "every tool item to complete");

    const itemIds = new Set<unknown>();
    for (const [index, call] of calls.entries()) {
      const sent = wire[index]!;
      assert.equal(sent.tool, call.name, "the fake sent the calls in order");
      assert.equal(sent.args, JSON.stringify(call.input));
      const started = patchesFor(opened.events, sent.itemId)[0]!;
      assert.deepEqual(started["native"], { id: sent.itemId, strength: "strong" });
      assert.equal(started["status"], "running");
      assert.deepEqual(started["tool"], { name: call.name, input: call.input }, `${call.name}: the opening item names the tool and its input`);
      const item = folded(opened.events, sent.itemId);
      assert.equal(item["kind"], call.kind);
      assert.equal(item["status"], "completed");
      assert.deepEqual(item["tool"], { name: call.name, input: call.input }, `${call.name}: completion keeps the name and input`);
      itemIds.add(item["id"]);
    }
    assert.equal(itemIds.size, calls.length, "each call is its own item, the two calls of one tool too");

    // A call whose arguments arrive after it opens: the item keeps the kind it opened with, and its input becomes
    // the whole arguments, not the fragment it opened with.
    const streamed = { itemId: native.host.world.mint(), kind: "toolCall", turnId: native.turnId, revision: 1, status: "inProgress", tool: "read_file", callId: "call_streamed", args: '{"pa' };
    native.host.openItem(native.session, native.run, streamed);
    native.host.settleItem(native.session, native.run, { ...streamed, revision: 2, status: "completed", args: JSON.stringify({ path: "README.md" }), visibleOutput: "# Workspace", truncated: false });
    const streamedItem = await until(() => {
      if (!opened.events.some((event) => event.body.type === "item.upsert" && event.body.item.native?.id === streamed.itemId)) return undefined;
      const item = folded(opened.events, streamed.itemId);
      return item["status"] === "completed" ? item : undefined;
    }, "the streamed call to complete");
    assert.deepEqual(patchesFor(opened.events, streamed.itemId)[0]!["tool"], { name: "read_file", input: '{"pa' }, "at start, the arguments as they were: not JSON yet, so the string");
    assert.equal(streamedItem["kind"], "tool_call", "the kind it opened with");
    assert.deepEqual(streamedItem["tool"], { name: "read_file", input: { path: "README.md" } }, "completion brings the whole arguments");
    itemIds.add(streamedItem["id"]);
    assert.equal(itemIds.size, calls.length + 1);

    const toolPatches = opened.events.flatMap((event) => (event.body.type === "item.upsert" && event.body.item.tool !== undefined && event.body.item.tool !== null ? [event.body.item] : []));
    assert.ok(toolPatches.length >= calls.length * 2);
    for (const patch of toolPatches) {
      assert.equal(Object.hasOwn(patch.tool!, "server"), false, `${patch.tool!.name}: no server`);
      assert.notEqual(patch.kind, "mcp_tool_call");
    }
    await native.complete();
  } finally {
    await rig.cleanup();
  }
});
