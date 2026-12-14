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
import type { AriEvent } from "../../../src/index.ts";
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
