// Subagents of Pi's example subagent extension. Pi itself has none: the
// extension (`examples/extensions/subagent/index.ts` of
// `@earendil-works/pi-coding-agent` 1.6.0, SOURCES.md) is a tool named
// `subagent` whose partial and final results carry `details`: `{ mode,
// results, isError }`, each result one child `pi` with its `agent`, `task`,
// `status`, `messages` and, in a chain, its `step`. With `subagentExtension`
// on, the driver shows each result as a subagent under the call, its messages
// as the subagent's own items, live and in `readSnapshot`. Without it, and
// for any other payload, the call is only a tool call.

import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { AriEvent, Item, Subagent } from "../../../src/index.ts";
import { checkRunsAgainstPiTypes } from "./pi-types.ts";
import { openPiTestRig, policy } from "./rig.ts";
import type { PiTestRig } from "./rig.ts";

const rigs: PiTestRig[] = [];
after(async () => {
  for (const rig of rigs) await rig.close();
});

async function rig(options?: Parameters<typeof openPiTestRig>[0]): Promise<PiTestRig> {
  const opened = await openPiTestRig(options);
  rigs.push(opened);
  return opened;
}

const USAGE = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const user = (text: string) => ({ role: "user", content: [{ type: "text", text }], timestamp: 1 });
const assistant = (content: unknown[], stopReason: string, extra: { [key: string]: unknown } = {}) => ({ role: "assistant", content, api: "openai-responses", provider: "openai", model: "gpt-5", usage: USAGE, stopReason, timestamp: 2, ...extra });
const toolResult = (toolCallId: string, text: string) => ({ role: "toolResult", toolCallId, toolName: "read", content: [{ type: "text", text }], isError: false, timestamp: 3 });
const EMPTY_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 };

/** One result of the extension, as its `SingleResult` has it. */
function single(agent: string, task: string, status: string, messages: unknown[], extra: { [key: string]: unknown } = {}) {
  return { agent, agentSource: "user", task, status, exitCode: status === "running" || status === "pending" ? null : status === "completed" ? 0 : 1, messages, stderr: "", usage: EMPTY_USAGE, ...extra };
}

const scoutDone = [
  user("Task: Map src"),
  assistant([{ type: "toolCall", id: "child-read-1", name: "read", arguments: { path: "src" } }], "toolUse"),
  toolResult("child-read-1", "index.ts\nlib/"),
  assistant([{ type: "thinking", thinking: "Two entries." }, { type: "text", text: "src holds index.ts and lib/." }], "stop"),
];
const reviewerFailed = [user("Task: Review the diff"), assistant([], "error", { errorMessage: "model overloaded" })];

/** The extension's tool in parallel mode, with two tasks: its partial results, then its final one. */
const PARALLEL_SUBAGENT = {
  name: "subagent",
  input: { tasks: [{ agent: "scout", task: "Map src" }, { agent: "reviewer", task: "Review the diff" }] },
  updates: [
    { output: "Parallel: 0/2 done, 1 running, 1 pending...", details: { mode: "parallel", results: [single("scout", "Map src", "running", [user("Task: Map src")]), single("reviewer", "Review the diff", "pending", [])], isError: false } },
    { output: "Parallel: 1/2 done, 1 running, 0 pending...", details: { mode: "parallel", results: [single("scout", "Map src", "completed", scoutDone), single("reviewer", "Review the diff", "running", [user("Task: Review the diff")])], isError: false } },
  ],
  output: "Parallel: 1/2 succeeded",
  details: { mode: "parallel", results: [single("scout", "Map src", "completed", scoutDone), single("reviewer", "Review the diff", "failed", reviewerFailed, { errorMessage: "model overloaded" })], isError: true },
  isError: true,
};

function merged<T extends { id: string }>(events: readonly AriEvent[], type: "item.upsert" | "subagent.upsert"): T[] {
  const found = new Map<string, T>();
  for (const event of events) {
    const value = event.body.type === "item.upsert" && type === "item.upsert" ? event.body.item : event.body.type === "subagent.upsert" && type === "subagent.upsert" ? event.body.subagent : undefined;
    if (value === undefined) continue;
    found.set(value.id, { ...found.get(value.id), ...value } as unknown as T);
  }
  return [...found.values()];
}

async function runSubagentTurn(opened: PiTestRig, tool: { readonly [key: string]: unknown }) {
  const live = await opened.open();
  const thread = await live.session.createThread({ cwd: opened.cwd, policy: policy(opened.cwd) });
  const started = await live.session.startTurn({ threadId: thread.id, clientTurnKey: "delegate", intent: "start", content: [{ type: "text", text: "Delegate the work." }] });
  assert.equal(started.status, "accepted");
  const turnId = started.status === "accepted" ? started.turnId : "";
  const native = await opened.nextTurn();
  await native.channel.call("runTool", native.runId, tool);
  await native.say("Done.");
  await native.complete();
  await opened.terminal(live.events, turnId);
  return { ...live, thread, turnId };
}

test("pi with subagentExtension: each result of the extension is a subagent under the call, with its messages as its own items, in step order", async () => {
  const opened = await rig({ config: { subagentExtension: true } });
  const { session, events, thread, turnId } = await runSubagentTurn(opened, PARALLEL_SUBAGENT);
  assert.deepEqual(session.capabilities().subagents, { supported: true, exposesThreadIds: false, lifecycle: true, wait: false, stop: false });

  const items = merged<Item>(events, "item.upsert");
  const call = items.find((item) => item.tool?.name === "subagent" && item.subagentId === undefined)!;
  assert.equal(call.status, "failed", "the extension marks the call an error when a child failed");
  const subagents = merged<Subagent>(events, "subagent.upsert");
  assert.deepEqual(
    subagents.map((subagent) => [subagent.name, subagent.prompt, subagent.parentItemId, subagent.parentTurnId, subagent.parentThreadId, subagent.status, subagent.outcome]),
    [
      ["scout", "Map src", call.id, turnId, thread.id, "completed", { status: "completed", summary: "src holds index.ts and lib/." }],
      ["reviewer", "Review the diff", call.id, turnId, thread.id, "failed", { status: "failed", failure: { class: "provider_error", message: "model overloaded", retryable: true } }],
    ],
  );
  const [scout, reviewer] = subagents;
  // The reviewer waited its turn, then ran: its record followed it.
  const reviewerStatuses = events.flatMap((event) => (event.body.type === "subagent.upsert" && event.body.subagent.id === reviewer!.id && event.body.subagent.status !== undefined ? [event.body.subagent.status] : []));
  assert.deepEqual(reviewerStatuses, ["pending", "running", "failed"]);

  const childItems = (subagentId: string) => items.filter((item) => item.subagentId === subagentId).map((item) => [item.kind, item.text ?? item.reasoning ?? item.tool?.name, item.status, item.parentItemId, item.turnId]);
  assert.deepEqual(childItems(scout!.id), [
    ["user_message", "Task: Map src", "completed", call.id, turnId],
    ["file_read", "read", "completed", call.id, turnId],
    ["reasoning", "Two entries.", "completed", call.id, turnId],
    ["assistant_message", "src holds index.ts and lib/.", "completed", call.id, turnId],
  ]);
  assert.deepEqual(childItems(reviewer!.id), [["user_message", "Task: Review the diff", "completed", call.id, turnId]]);
  assert.equal(items.find((item) => item.subagentId === scout!.id && item.kind === "file_read")?.output, "index.ts\nlib/");

  // A snapshot rebuilds the same tree from the session file: the call, then each subagent's items, in step order.
  const snapshot = await session.readSnapshot!(thread.id);
  assert.deepEqual(
    snapshot.subagents?.map((subagent) => [subagent.id, subagent.name, subagent.parentItemId, subagent.status]),
    subagents.map((subagent) => [subagent.id, subagent.name, subagent.parentItemId, subagent.status]),
  );
  const tree = snapshot.items.map((item) => item.id);
  const callAt = tree.indexOf(call.id);
  const children = items.filter((item) => item.subagentId !== undefined).map((item) => item.id);
  assert.deepEqual(tree.slice(callAt + 1, callAt + 1 + children.length), children);
  for (const item of snapshot.items.filter((entry) => entry.subagentId !== undefined)) {
    assert.equal(item.parentItemId, call.id);
    assert.equal(item.turnId, turnId);
  }
});

test("pi: only the extension's own payload decodes, and only with subagentExtension on", async () => {
  const lookalike = { name: "subagent", input: { agent: "scout", task: "Map src" }, output: "done", details: { mode: "single", results: [{ agent: "scout", output: "done" }], isError: false } };
  const renamed = { ...PARALLEL_SUBAGENT, name: "delegate" };
  const opted = await rig({ config: { subagentExtension: true } });
  for (const tool of [lookalike, renamed]) {
    const { events } = await runSubagentTurn(opted, tool);
    assert.deepEqual(merged<Subagent>(events, "subagent.upsert"), [], `${tool.name}: no subagent`);
    assert.deepEqual(merged<Item>(events, "item.upsert").filter((item) => item.subagentId !== undefined), []);
  }
  const plain = await rig();
  const { session, events } = await runSubagentTurn(plain, PARALLEL_SUBAGENT);
  assert.equal(session.capabilities().subagents.supported, false);
  assert.deepEqual(merged<Subagent>(events, "subagent.upsert"), [], "without subagentExtension the call is a tool call");
});

test("every frame and session file line of these tests matches Pi's published types", () => {
  const checked = checkRunsAgainstPiTypes(rigs.map((opened) => opened.harness));
  assert.ok(checked.frames > 0);
  assert.deepEqual(checked.diagnostics, []);
});
