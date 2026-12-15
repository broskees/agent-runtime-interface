// What a host can match an ACP agent's tool call by. ACP gives each call a
// `toolCallId`, the tool's programmatic `name` ("such as `read_file`. This
// identifies which tool is being used") and a `title` that "describes this
// invocation for users" (ACP v2 Tool Calls, "Reporting"; `ToolCall.name` in
// both versions' schemas). So a tool item's native id is the call id, its
// `tool.name` the programmatic name and its `tool.input` the agent's
// `rawInput`, from the frame that opens the call through every update. A new
// title renames nothing. An agent that sends no name keeps its title as the
// tool's name, as before.
//
// Neither ACP version has a field that names a tool's MCP server, so no item
// gets `tool.server`: not from the title, the name, an input key or a vendor
// `_meta` claim. The vendor's `_meta` reaches the host unchanged as an
// `x:acp.meta` event keyed by the call id. Every id, name and input here is
// synthetic.

import assert from "node:assert/strict";
import { test } from "node:test";
import { ACP_DEFAULT_CONFIG, acpDriver } from "../../../src/drivers/acp/index.ts";
import type { AcpDriverConfig } from "../../../src/drivers/acp/index.ts";
import type { AriEvent, Session } from "../../../src/index.ts";
import type { FakeNativeTurn } from "./harness.ts";
import { openRig } from "./rig.ts";

function config(maxProtocolVersion: 1 | 2): AcpDriverConfig {
  return { ...ACP_DEFAULT_CONFIG, command: "fake-acp-agent", maxProtocolVersion };
}

/** Every patch the host got for the item of `toolCallId`, in order. The item's native id is the call id. */
function patchesFor(events: readonly AriEvent[], toolCallId: string): Array<{ [field: string]: unknown }> {
  const opened = events.find((event) => event.body.type === "item.upsert" && event.body.item.native?.id === toolCallId);
  if (opened === undefined || opened.body.type !== "item.upsert") throw new Error(`no item for ${toolCallId}`);
  const itemId = opened.body.item.id;
  return events.flatMap((event) => (event.body.type === "item.upsert" && event.body.item.id === itemId ? [event.body.item as { [field: string]: unknown }] : []));
}

/** The item as a host holds it after applying its upserts in order: an omitted field is unchanged, null clears it, a value replaces it whole. */
function folded(events: readonly AriEvent[], toolCallId: string): { [field: string]: unknown } {
  const item: { [field: string]: unknown } = {};
  for (const patch of patchesFor(events, toolCallId)) {
    for (const [field, value] of Object.entries(patch)) {
      if (value === null) delete item[field];
      else item[field] = value;
    }
  }
  return item;
}

const DATABASE = { question: "Which database?", options: ["Postgres", "SQLite"] };
const ENVIRONMENT = { question: "Which environment?", options: ["dev", "prod"] };
/** An ordinary tool's input that holds a key named `server`: input is the tool's own, never a server identity. */
const README = { path: "README.md", server: "synthetic-server" };
const SEARCH = { query: "synthetic query" };
/** Vendor claims about an MCP tool: an MCP mark and a host-resolved identity, in keys ACP does not define. */
const VENDOR_META = { is_mcp_tool_call: true, kiro: { mcpTool: { version: 1, identity: { serverName: "synthetic-server", toolName: "search" } } } };

for (const protocol of [1, 2] as const) {
  test(`v${protocol}: two calls of one tool and an unrelated tool keep their own call ids, programmatic names and inputs from start through update; no title, name, input or _meta names a server`, async () => {
    const rig = await openRig({ name: `v${protocol} tool identity`, driver: acpDriver, config: config(protocol), executable: "fake-acp-agent", protocol });
    try {
      const { session, events, waitFor } = await rig.open();
      const thread = await session.createThread({ cwd: rig.cwd, policy: rig.policy() });
      await session.startTurn({ threadId: thread.id, clientTurnKey: "k1", intent: "start", content: [{ type: "text", text: "Ask me things" }] });
      const native = (await rig.nextTurn()) as FakeNativeTurn;
      // v1 opens a tool call with `tool_call`; v2 with its first `tool_call_update`.
      const open = protocol === 1 ? "tool_call" : "tool_call_update";

      // Start: two calls of one tool with one title, an unrelated tool titled with the first tool's name, a call
      // with vendor claims in `_meta`, a call that later loses its name, and an agent's call with no name at all.
      await native.raw({ sessionUpdate: open, toolCallId: "call-ask-1", name: "ask_user_question", title: "Ask a question", kind: "other", status: "pending", rawInput: DATABASE });
      await native.raw({ sessionUpdate: open, toolCallId: "call-ask-2", name: "ask_user_question", title: "Ask a question", kind: "other", status: "pending", rawInput: ENVIRONMENT });
      await native.raw({ sessionUpdate: open, toolCallId: "call-read", name: "read_file", title: "ask_user_question", kind: "read", status: "in_progress", rawInput: README });
      await native.raw({ sessionUpdate: open, toolCallId: "call-search", name: "search", title: "@synthetic-server/search", kind: "other", status: "in_progress", rawInput: SEARCH, _meta: VENDOR_META });
      await native.raw({ sessionUpdate: open, toolCallId: "call-lookup", name: "lookup", title: "Look up a record", kind: "other", status: "in_progress", rawInput: { id: 7 } });
      await native.raw({ sessionUpdate: open, toolCallId: "call-unnamed", title: "Run the tests", kind: "execute", status: "in_progress", rawInput: { command: "npm test" } });
      await waitFor((event) => event.body.type === "item.upsert" && event.body.item.native?.id === "call-unnamed", "the last call to open");

      // At start, each item already names its own tool and input.
      assert.deepEqual(folded(events, "call-ask-1")["tool"], { name: "ask_user_question", input: DATABASE });
      assert.deepEqual(folded(events, "call-ask-2")["tool"], { name: "ask_user_question", input: ENVIRONMENT });

      // Update: a new title and the result for the first call, only a status for the second, the vendor's
      // `_meta` again, and a cleared name (`null`: v2 clears it, v1 keeps it).
      await native.raw({ sessionUpdate: "tool_call_update", toolCallId: "call-ask-1", title: "Asked which database", status: "completed", rawOutput: { answer: "Postgres" } });
      await native.raw({ sessionUpdate: "tool_call_update", toolCallId: "call-ask-2", status: "in_progress" });
      await native.raw({ sessionUpdate: "tool_call_update", toolCallId: "call-search", status: "completed", rawOutput: { hits: 0 }, _meta: VENDOR_META });
      await native.raw({ sessionUpdate: "tool_call_update", toolCallId: "call-lookup", name: null, title: "Looked up a record" });
      // Updates apply in order, so once this marker's item is out, every update above is applied.
      await native.raw({ sessionUpdate: open, toolCallId: "call-mark", name: "mark", title: "mark", status: "completed" });
      await waitFor((event) => event.body.type === "item.upsert" && event.body.item.native?.id === "call-mark", "the marker");

      const first = folded(events, "call-ask-1");
      assert.deepEqual(first["native"], { id: "call-ask-1", strength: "strong" });
      assert.equal(first["title"], "Asked which database", "the title is display text");
      assert.deepEqual(first["tool"], { name: "ask_user_question", input: DATABASE, result: { answer: "Postgres" } }, "a new title renames nothing");
      assert.equal(first["status"], "completed");

      const second = folded(events, "call-ask-2");
      assert.deepEqual(second["native"], { id: "call-ask-2", strength: "strong" });
      assert.notEqual(second["id"], first["id"], "two calls of one tool are two items");
      assert.equal(second["title"], "Ask a question");
      assert.deepEqual(second["tool"], { name: "ask_user_question", input: ENVIRONMENT }, "a status-only update keeps the name and input");
      assert.equal(second["status"], "running");

      const read = folded(events, "call-read");
      assert.equal(read["kind"], "file_read");
      assert.equal(read["title"], "ask_user_question");
      assert.deepEqual(read["tool"], { name: "read_file", input: README }, "the title never names the tool");

      const search = folded(events, "call-search");
      assert.equal(search["kind"], "tool_call", "a vendor's MCP claim makes no MCP item");
      assert.deepEqual(search["tool"], { name: "search", input: SEARCH, result: { hits: 0 } });
      const searchMeta = events.flatMap((event) => (event.body.type === "x:acp.meta" ? [event.body.data as { source: string; nativeEntityId?: string; meta: unknown }] : [])).filter((meta) => meta.source === "update" && meta.nativeEntityId === "call-search");
      assert.equal(searchMeta.length, 2, "the vendor's _meta on both frames reaches the host");
      for (const meta of searchMeta) assert.deepEqual(meta.meta, VENDOR_META, "unchanged, keyed by the call id");

      // A name the agent clears leaves the call as one with no name: its title, as for any unnamed call.
      assert.deepEqual(folded(events, "call-lookup")["tool"], protocol === 1 ? { name: "lookup", input: { id: 7 } } : { name: "Looked up a record", input: { id: 7 } });
      assert.deepEqual(folded(events, "call-unnamed")["tool"], { name: "Run the tests", input: { command: "npm test" } }, "an agent that sends no name keeps its title as the name");

      // Nothing anywhere names a server or makes an MCP item.
      const toolPatches = events.flatMap((event) => (event.body.type === "item.upsert" && event.body.item.tool !== undefined && event.body.item.tool !== null ? [event.body.item] : []));
      assert.ok(toolPatches.length >= 7);
      for (const patch of toolPatches) {
        assert.equal(Object.hasOwn(patch.tool!, "server"), false, `${String(patch.native?.id ?? patch.id)}: no server`);
        assert.notEqual(patch.kind, "mcp_tool_call");
      }
      await native.complete();
    } finally {
      await rig.cleanup();
    }
  });
}

// A call that goes on past its turn. ACP tool call ids are the session's ("Unique identifier for this tool call within
// the session"), and "when the Agent knows that a tool call's work continues after the call returns control to the
// model, it SHOULD keep that tool call `pending`, `in_progress`, or `paused` and list it" as background work (ACP v2
// Prompt Lifecycle, "Background work"). A later frame about it, in the agent's next turn, is a patch of that stored
// call: what it leaves out keeps its value (v2 `ToolCallUpdate`). So the item the next turn opens for it starts from
// the call's last name, title, kind and input, and a v2 `null` still clears. Frames while no turn runs, and a permission
// request's embedded tool call, which ACP applies "exactly like a `tool_call_update` notification", count too. A call
// with a final status is over: "The Agent does not reopen a tool call that has a final status. It starts a new one
// instead", so the session keeps none of its fields.

const PERMISSION_OPTIONS = [
  { optionId: "allow", label: "Allow", decision: "accept" },
  { optionId: "deny", label: "Deny", decision: "decline" },
];

/** The ids of the items whose native id is `toolCallId`, in the order they opened: one per turn that saw the call. */
function itemIdsFor(events: readonly AriEvent[], toolCallId: string): string[] {
  const ids: string[] = [];
  for (const event of events) {
    if (event.body.type === "item.upsert" && event.body.item.native?.id === toolCallId && !ids.includes(event.body.item.id)) ids.push(event.body.item.id);
  }
  return ids;
}

/** The item `itemId` as a host holds it after applying its upserts in order. */
function foldedItem(events: readonly AriEvent[], itemId: string): { [field: string]: unknown } {
  const item: { [field: string]: unknown } = {};
  for (const event of events) {
    if (event.body.type !== "item.upsert" || event.body.item.id !== itemId) continue;
    for (const [field, value] of Object.entries(event.body.item)) {
      if (value === null) delete item[field];
      else item[field] = value;
    }
  }
  return item;
}

async function until<T>(read: () => T | undefined, what: string): Promise<T> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const found = read();
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

/**
 * Sends a v2 permission request with `subject`, and answers allow when it reaches the host pending (under
 * `full_access` the driver may answer itself). Returns the request as the host first saw it, once the agent has its
 * reply.
 */
async function askAllowed(session: Session, native: FakeNativeTurn, events: readonly AriEvent[], subject: unknown): Promise<{ [field: string]: unknown }> {
  const requests = (): Array<{ [field: string]: unknown }> => events.flatMap((event) => (event.body.type === "request.upsert" && event.body.request.kind !== undefined ? [event.body.request as { [field: string]: unknown }] : []));
  const before = requests().length;
  const asked = await native.rawPermission({ title: "Synthetic request", subject }, PERMISSION_OPTIONS);
  const request = await until(() => requests()[before], "the request");
  if (request["status"] === "pending") await session.respond({ requestId: request["id"] as string, responseKey: `answer-${before}`, optionId: "allow" });
  assert.equal(await asked.nextReply(), "allow");
  return request;
}

/** Ends the foreground turn with an idle state listing `background`, runs `between` while no turn runs, then starts the agent's own turn. */
async function idleThenFollowUp(native: FakeNativeTurn, events: readonly AriEvent[], toolCallIds: readonly string[], between: () => Promise<void> = async () => {}): Promise<void> {
  const background = toolCallIds.map((toolCallId) => ({ type: "tool_call", toolCallId }));
  const count = (match: (event: AriEvent) => boolean): number => events.filter(match).length;
  const ended = (event: AriEvent): boolean => event.body.type === "turn.terminal";
  const startedByAgent = (event: AriEvent): boolean => event.body.type === "turn.upsert" && event.body.turn.origin === "provider_initiated";
  const endedBefore = count(ended);
  const startedBefore = count(startedByAgent);
  await native.raw({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn", background });
  await until(() => (count(ended) > endedBefore ? true : undefined), "the foreground turn to end");
  await between();
  await native.raw({ sessionUpdate: "state_update", state: "requires_action", background });
  await until(() => (count(startedByAgent) > startedBefore ? true : undefined), "the agent's own turn to start");
}

for (const mode of ["approval_required", "full_access"] as const) {
  test(`v2 ${mode}: two background calls of one tool keep their own name and input on the items their next-turn patches and command requests name; an unrelated read keeps its own`, async () => {
    const rig = await openRig({ name: `v2 continued calls ${mode}`, driver: acpDriver, config: config(2), executable: "fake-acp-agent", protocol: 2 });
    try {
      const { session, events, waitFor } = await rig.open();
      const thread = await session.createThread({ cwd: rig.cwd, policy: rig.policy(mode) });
      await session.startTurn({ threadId: thread.id, clientTurnKey: "k1", intent: "start", content: [{ type: "text", text: "Check both workspaces" }] });
      const native = (await rig.nextTurn()) as FakeNativeTurn;
      const first = { command: "ls", cwd: rig.cwd };
      const second = { command: "ls", cwd: rig.otherCwd };
      await native.raw({ sessionUpdate: "tool_call_update", toolCallId: "shell-1", name: "shell", title: "Check workspace", kind: "execute", status: "in_progress", rawInput: first });
      await native.raw({ sessionUpdate: "tool_call_update", toolCallId: "shell-2", name: "shell", title: "Check workspace", kind: "execute", status: "in_progress", rawInput: second });
      await native.raw({ sessionUpdate: "tool_call_update", toolCallId: "read-1", name: "read_file", title: "Read README", kind: "read", status: "completed", rawInput: README, rawOutput: "# Workspace" });
      await waitFor((event) => event.body.type === "item.upsert" && event.body.item.native?.id === "read-1", "the read");
      const [opening1] = itemIdsFor(events, "shell-1");
      const [opening2] = itemIdsFor(events, "shell-2");
      assert.deepEqual(foldedItem(events, opening1!)["tool"], { name: "shell", input: first });
      assert.deepEqual(foldedItem(events, opening2!)["tool"], { name: "shell", input: second });

      await idleThenFollowUp(native, events, ["shell-1", "shell-2"]);
      // The agent's own turn patches each call: no name, no input; the second also gets a new title and its kind again.
      await native.raw({ sessionUpdate: "tool_call_update", toolCallId: "shell-1", status: "in_progress", rawOutput: "first output" });
      await native.raw({ sessionUpdate: "tool_call_update", toolCallId: "shell-2", status: "in_progress", rawOutput: "second output", title: "Check second workspace", kind: "execute" });
      const requests: Array<{ [field: string]: unknown }> = [];
      for (const [toolCallId, input] of [["shell-1", first], ["shell-2", second]] as const) {
        requests.push(await askAllowed(session, native, events, { type: "command", command: input.command, cwd: input.cwd, toolCallId }));
      }

      for (const [index, [toolCallId, input, title, result]] of ([["shell-1", first, "Check workspace", "first output"], ["shell-2", second, "Check second workspace", "second output"]] as const).entries()) {
        const request = requests[index]!;
        const subject = request["subject"] as { command?: string[]; cwd?: string };
        assert.deepEqual(subject.command, [input.command], `${toolCallId}: the command, exactly as sent`);
        assert.equal(subject.cwd, input.cwd, `${toolCallId}: the directory, exactly as sent`);
        assert.equal(request["status"], mode === "full_access" ? "resolved" : "pending");
        const itemIds = itemIdsFor(events, toolCallId);
        assert.equal(itemIds.length, 2, `${toolCallId}: an item in each turn that saw it`);
        const linked = (request["origin"] as { itemId?: string }).itemId;
        assert.equal(linked, itemIds[1], `${toolCallId}: the request names the item of the agent's turn`);
        const item = foldedItem(events, linked!);
        assert.deepEqual(item["native"], { id: toolCallId, strength: "strong" });
        assert.equal(item["kind"], "command_execution", `${toolCallId}: still an execute call`);
        assert.equal(item["title"], title);
        assert.deepEqual(item["tool"], { name: "shell", input, result }, `${toolCallId}: the name and input the call gave, and the new output`);
      }
      assert.notEqual(itemIdsFor(events, "shell-1")[1], itemIdsFor(events, "shell-2")[1], "two calls, two items");
      const read = foldedItem(events, itemIdsFor(events, "read-1")[0]!);
      assert.deepEqual(read["tool"], { name: "read_file", input: README, result: "# Workspace" });
      assert.equal(itemIdsFor(events, "read-1").length, 1);
      for (const event of events) {
        if (event.body.type !== "item.upsert" || event.body.item.tool === undefined || event.body.item.tool === null) continue;
        assert.equal(Object.hasOwn(event.body.item.tool, "server"), false, "no server");
      }
      await native.complete();
    } finally {
      await rig.cleanup();
    }
  });
}

test("v2: a continued call's item honours what each frame said, between turns and in permission requests too: an explicit null clears, an omitted field keeps, and a call that ended keeps nothing", async () => {
  const rig = await openRig({ name: "v2 continued fields", driver: acpDriver, config: config(2), executable: "fake-acp-agent", protocol: 2 });
  try {
    const { session, events, waitFor } = await rig.open();
    const thread = await session.createThread({ cwd: rig.cwd, policy: rig.policy() });
    await session.startTurn({ threadId: thread.id, clientTurnKey: "k1", intent: "start", content: [{ type: "text", text: "Work in the background" }] });
    const native = (await rig.nextTurn()) as FakeNativeTurn;
    const shell = { name: "shell", kind: "execute", status: "in_progress" };
    await native.raw({ sessionUpdate: "tool_call_update", toolCallId: "cleared", title: "Cleared later", rawInput: { command: "ls" }, ...shell });
    await native.raw({ sessionUpdate: "tool_call_update", toolCallId: "between", title: "Patched between turns", rawInput: { command: "a" }, ...shell });
    await native.raw({ sessionUpdate: "tool_call_update", toolCallId: "patched-by-request", title: "Patched by a request", rawInput: { command: "x" }, ...shell });
    await native.raw({ sessionUpdate: "tool_call_update", toolCallId: "ended", title: "Ended", rawInput: { command: "done" }, name: "shell", kind: "execute", status: "completed" });
    await waitFor((event) => event.body.type === "item.upsert" && event.body.item.native?.id === "ended", "the ended call");
    // A call only a permission request's embedded tool call opened, and a request's embedded update of an open call.
    await askAllowed(session, native, events, { type: "tool_call", toolCall: { toolCallId: "embedded", title: "Opened by a request", rawInput: { command: "e" }, ...shell, status: "pending" } });
    await askAllowed(session, native, events, { type: "tool_call", toolCall: { toolCallId: "patched-by-request", rawInput: { command: "x2" } } });
    const patchedItem = itemIdsFor(events, "patched-by-request")[0]!;
    assert.deepEqual(foldedItem(events, patchedItem)["tool"], { name: "shell", input: { command: "x2" } }, "the embedded update patches the call's item as a notification would");

    await idleThenFollowUp(native, events, ["cleared", "between", "patched-by-request", "embedded"], async () => {
      // No turn runs: a patch of a listed call, and a call the agent starts while idle.
      await native.raw({ sessionUpdate: "tool_call_update", toolCallId: "between", title: "Retitled between turns", rawInput: { command: "b" } });
      await native.raw({ sessionUpdate: "tool_call_update", toolCallId: "started-idle", title: "Started while idle", rawInput: { command: "n" }, ...shell });
    });
    await native.raw({ sessionUpdate: "tool_call_update", toolCallId: "cleared", status: "in_progress", name: null, rawInput: null, title: null });
    for (const toolCallId of ["between", "patched-by-request", "embedded", "started-idle"]) await native.raw({ sessionUpdate: "tool_call_update", toolCallId, status: "in_progress" });
    await native.raw({ sessionUpdate: "tool_call_update", toolCallId: "ended", rawOutput: "late" });
    await native.raw({ sessionUpdate: "tool_call_update", toolCallId: "mark", name: "mark", title: "mark", status: "completed" });
    await waitFor((event) => event.body.type === "item.upsert" && event.body.item.native?.id === "mark", "the marker");

    const latest = (toolCallId: string): { [field: string]: unknown } => foldedItem(events, itemIdsFor(events, toolCallId).at(-1)!);
    // Explicit nulls clear: no name (the label it had names it), no input, no title.
    const cleared = latest("cleared");
    assert.deepEqual(cleared["tool"], { name: "Cleared later" });
    assert.equal(cleared["title"], undefined);
    assert.equal(cleared["kind"], "command_execution");
    // What a frame between the turns said, and what the request's embedded tool calls said, carry on.
    assert.deepEqual(latest("between")["tool"], { name: "shell", input: { command: "b" } });
    assert.equal(latest("between")["title"], "Retitled between turns");
    assert.deepEqual(latest("patched-by-request")["tool"], { name: "shell", input: { command: "x2" } });
    assert.deepEqual(latest("embedded")["tool"], { name: "shell", input: { command: "e" } });
    assert.equal(latest("embedded")["title"], "Opened by a request");
    assert.deepEqual(latest("started-idle")["tool"], { name: "shell", input: { command: "n" } });
    assert.equal(latest("started-idle")["title"], "Started while idle");
    // A call that ended is over; a frame about it later opens an item from that frame alone.
    assert.equal(itemIdsFor(events, "ended").length, 2);
    assert.deepEqual(latest("ended")["tool"], { name: "tool", result: "late" });
    await native.complete();
  } finally {
    await rig.cleanup();
  }
});

test("v1: a call a turn left open keeps its name and input when a later turn patches it; v1 null changes nothing", async () => {
  const rig = await openRig({ name: "v1 continued call", driver: acpDriver, config: config(1), executable: "fake-acp-agent", protocol: 1 });
  try {
    const { session, events, waitFor } = await rig.open();
    const thread = await session.createThread({ cwd: rig.cwd, policy: rig.policy() });
    await session.startTurn({ threadId: thread.id, clientTurnKey: "k1", intent: "start", content: [{ type: "text", text: "Start it" }] });
    let native = (await rig.nextTurn()) as FakeNativeTurn;
    await native.raw({ sessionUpdate: "tool_call", toolCallId: "long", name: "shell", title: "Long job", kind: "execute", status: "in_progress", rawInput: { command: "sleep 60" } });
    await native.complete();
    await waitFor((event) => event.body.type === "turn.terminal", "the first turn to end");
    await session.startTurn({ threadId: thread.id, clientTurnKey: "k2", intent: "start", content: [{ type: "text", text: "Is it done?" }] });
    native = (await rig.nextTurn()) as FakeNativeTurn;
    await native.raw({ sessionUpdate: "tool_call_update", toolCallId: "long", status: "completed", name: null, rawInput: null, rawOutput: "done" });
    await native.raw({ sessionUpdate: "tool_call", toolCallId: "mark", name: "mark", title: "mark", status: "completed" });
    await waitFor((event) => event.body.type === "item.upsert" && event.body.item.native?.id === "mark", "the marker");
    const itemIds = itemIdsFor(events, "long");
    assert.equal(itemIds.length, 2);
    const item = foldedItem(events, itemIds[1]!);
    assert.equal(item["kind"], "command_execution");
    assert.equal(item["title"], "Long job");
    assert.deepEqual(item["tool"], { name: "shell", input: { command: "sleep 60" }, result: "done" });
    await native.complete();
  } finally {
    await rig.cleanup();
  }
});
