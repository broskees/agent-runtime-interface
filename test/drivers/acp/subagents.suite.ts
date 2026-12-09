// ACP subagents (child sessions): a `subagent_update` on a session announces
// a child that session owns, and the child's own updates then carry the
// child's session id. The driver places each child's transcript under the
// call that spawned it, through the shared child scopes. A `session` content
// reference links a call to a child only when the call was already open when
// the child was announced: a call that waits on, sends to or stops a child
// names a child that exists already, and so proves nothing.

import assert from "node:assert/strict";
import { test } from "node:test";
import { ACP_CONFIG_SCHEMA, ACP_DEFAULT_CONFIG, acpAgentModes, acpDriver, createAcpDriver } from "../../../src/drivers/acp/index.ts";
import { meta } from "../../../src/meta/acp.ts";
import type { AcpDriverConfig } from "../../../src/drivers/acp/index.ts";
import type { AriEvent, Item } from "../../../src/index.ts";
import type { FakeNativeTurn } from "./harness.ts";
import { openRig } from "./rig.ts";
import type { OpenedTestSession, TestRig } from "./rig.ts";
import { passedOn, placed, recorded, treeOf } from "./subagent-tree.ts";

function config(maxProtocolVersion: 1 | 2): AcpDriverConfig {
  return { ...ACP_DEFAULT_CONFIG, command: "fake-acp-agent", maxProtocolVersion };
}

type Update = { [key: string]: unknown };

/** ACP updates in one version's shape. */
function frames(protocol: 1 | 2) {
  return {
    /** A tool call's first update: v1 `tool_call`, v2 `tool_call_update`. */
    toolStart: (toolCallId: string, title: string, extra: Update = {}): Update => ({ sessionUpdate: protocol === 1 ? "tool_call" : "tool_call_update", toolCallId, title, kind: "other", status: "in_progress", ...extra }),
    toolUpdate: (toolCallId: string, extra: Update): Update => ({ sessionUpdate: "tool_call_update", toolCallId, ...extra }),
    /** An agent text chunk; v2 chunks name their message. */
    chunk: (text: string, messageId: string): Update => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text }, ...(protocol === 2 ? { messageId } : {}) }),
    announce: (child: string, title: string, state?: string): Update => ({ sessionUpdate: "subagent_update", sessionId: child, title, ...(state === undefined ? {} : { state: { state } }) }),
    sessionRef: (...children: string[]): Update => ({ content: children.map((sessionId) => ({ type: "session", sessionId })) }),
  };
}

/** Reports a child idle: v1 only on its parent's `subagent_update`, v2 also as the child's own `state_update`, mirrored on its parent. */
async function idle(native: FakeNativeTurn, protocol: 1 | 2, child: string, parent?: string): Promise<void> {
  const state = { state: "idle", stopReason: "end_turn" };
  if (protocol === 2) await native.child(child, { sessionUpdate: "state_update", ...state });
  const mirror = { sessionUpdate: "subagent_update", sessionId: child, state };
  await (parent === undefined ? native.raw(mirror) : native.child(parent, mirror));
}

async function turn(rig: TestRig<AcpDriverConfig>, opened: OpenedTestSession, threadId: string, key: string): Promise<{ turnId: string; native: FakeNativeTurn }> {
  const started = await opened.session.startTurn({ threadId, clientTurnKey: key, intent: "start", content: [{ type: "text", text: "Delegate." }] });
  assert.equal(started.status, "accepted");
  const native = (await rig.nextTurn()) as FakeNativeTurn;
  return { turnId: (started as { turnId: string }).turnId, native };
}

async function ended(opened: OpenedTestSession, turnId: string): Promise<void> {
  await opened.waitFor((event) => event.body.type === "turn.terminal" && event.body.turnId === turnId, `turn.terminal of ${turnId}`);
}

function textOfParent(items: readonly Item[]): string[] {
  return items.filter((item) => item.kind === "assistant_message" && item.subagentId === undefined).map((item) => item.text ?? "");
}

for (const protocol of [1, 2] as const) {
  test(`v${protocol}: an announced child's transcript nests under the spawn call its session reference proves, apart from the parent's message, and its idle state ends it`, async () => {
    const rig = await openRig({ name: `subagents v${protocol}`, driver: acpDriver, config: config(protocol), executable: "fake-acp-agent", protocol });
    try {
      const opened = await rig.open();
      const initialize = rig.harness.frames.find((frame) => frame.from === "client" && (frame.message as { method?: string }).method === "initialize")!;
      const capabilities = (initialize.message as { params: { clientCapabilities?: { subagents?: unknown }; capabilities?: unknown } }).params;
      // ACP v1 sends a client subagents only when it advertised them; v2 needs no capability.
      if (protocol === 1) assert.deepEqual(capabilities.clientCapabilities?.subagents, {});
      assert.deepEqual(opened.session.capabilities().subagents, { supported: true, exposesThreadIds: false, lifecycle: true, wait: false, stop: false });
      assert.equal(opened.session.capabilities().approvals.fromSubagents, true);
      const thread = await opened.session.createThread({ cwd: rig.cwd, policy: rig.policy() });
      const { turnId, native } = await turn(rig, opened, thread.id, "k1");
      const f = frames(protocol);
      await native.raw(f.toolStart("call-1", "Agent", { rawInput: { prompt: "Investigate" } }));
      await native.raw(f.announce("child-1", "Investigator", "running"));
      await native.raw(f.toolUpdate("call-1", f.sessionRef("child-1")));
      await native.raw(f.chunk("PARENT_A", "parent-message"));
      await native.child("child-1", f.chunk("CHILD_TEXT", "child-message"));
      await native.raw(f.chunk("PARENT_B", "parent-message"));
      // The child's tool call has the same id as the parent's spawn call: ACP scopes tool call ids to their session.
      await native.child("child-1", f.toolStart("call-1", "Read notes", { kind: "read" }));
      await native.child("child-1", f.toolUpdate("call-1", { status: "completed" }));
      await idle(native, protocol, "child-1");
      await native.raw(f.toolUpdate("call-1", { status: "completed" }));
      await native.complete();
      await ended(opened, turnId);

      const tree = treeOf(opened.events);
      const spawn = tree.item("Agent");
      assert.equal(tree.subagents.length, 1);
      const child = tree.subagents[0]!;
      assert.deepEqual(recorded(child), ["Investigator", turnId, spawn.id, "completed"]);
      assert.equal(child.parentThreadId, thread.id);
      assert.equal(spawn.subagentId, undefined, "the parent's spawn call names no subagent: the record points to it");
      assert.deepEqual(tree.under(spawn.id).map(placed), [
        ["assistant_message", "CHILD_TEXT", turnId, spawn.id, child.id, "completed"],
        ["file_read", "Read notes", turnId, spawn.id, child.id, "completed"],
      ]);
      assert.deepEqual(textOfParent(tree.items), ["PARENT_APARENT_B"], "the child's text never ends or joins the parent's message");
      assert.deepEqual(passedOn(opened.events, "child-1"), [], "every frame of the child is placed, none passed on as an unknown session's");
    } finally {
      await rig.cleanup();
    }
  });
}

test("v2: nesting and fan-out: one call spawns two children, and a child's own spawn call nests its child one level down", async () => {
  const rig = await openRig({ name: "subagents nesting", driver: acpDriver, config: config(2), executable: "fake-acp-agent", protocol: 2 });
  try {
    const opened = await rig.open();
    const thread = await opened.session.createThread({ cwd: rig.cwd, policy: rig.policy() });
    const { turnId, native } = await turn(rig, opened, thread.id, "k1");
    const f = frames(2);
    await native.raw(f.toolStart("call-1", "Agents", {}));
    await native.raw(f.announce("lead", "Lead", "running"));
    await native.raw(f.announce("sibling", "Sibling", "running"));
    await native.raw(f.toolUpdate("call-1", f.sessionRef("lead", "sibling")));
    await native.child("lead", f.toolStart("call-1", "Helper agent", {}));
    await native.child("lead", f.announce("helper", "Helper", "running"));
    await native.child("lead", f.toolUpdate("call-1", f.sessionRef("helper")));
    await native.child("helper", f.chunk("HELPER_TEXT", "m1"));
    await native.child("sibling", f.chunk("SIBLING_TEXT", "m1"));
    await idle(native, 2, "helper", "lead");
    await native.child("lead", f.toolUpdate("call-1", { status: "completed" }));
    await native.child("lead", f.chunk("LEAD_TEXT", "m1"));
    await idle(native, 2, "lead");
    await idle(native, 2, "sibling");
    await native.raw(f.toolUpdate("call-1", { status: "completed" }));
    await native.complete();
    await ended(opened, turnId);

    const tree = treeOf(opened.events);
    const spawn = tree.item("Agents");
    const nested = tree.item("Helper agent");
    const byName = new Map(tree.subagents.map((subagent) => [subagent.name, subagent]));
    const [lead, sibling, helper] = [byName.get("Lead")!, byName.get("Sibling")!, byName.get("Helper")!];
    assert.deepEqual([lead, sibling, helper].map(recorded), [
      ["Lead", turnId, spawn.id, "completed"],
      ["Sibling", turnId, spawn.id, "completed"],
      ["Helper", turnId, nested.id, "completed"],
    ]);
    assert.deepEqual(placed(nested), ["tool_call", "Helper agent", turnId, spawn.id, lead.id, "completed"], "the nested spawn call is the lead's own item");
    assert.deepEqual(tree.under(spawn.id).map(placed), [
      ["tool_call", "Helper agent", turnId, spawn.id, lead.id, "completed"],
      ["assistant_message", "SIBLING_TEXT", turnId, spawn.id, sibling.id, "completed"],
      ["assistant_message", "LEAD_TEXT", turnId, spawn.id, lead.id, "completed"],
    ]);
    assert.deepEqual(tree.under(nested.id).map(placed), [["assistant_message", "HELPER_TEXT", turnId, nested.id, helper.id, "completed"]]);
  } finally {
    await rig.cleanup();
  }
});

test("v1: a session reference is no proof of a spawn by itself: a call that waits on a child never links or moves it, and a child that no open call references stays unlinked", async () => {
  const rig = await openRig({ name: "subagents wait", driver: acpDriver, config: config(1), executable: "fake-acp-agent", protocol: 1 });
  try {
    const opened = await rig.open();
    const thread = await opened.session.createThread({ cwd: rig.cwd, policy: rig.policy() });
    const { turnId, native } = await turn(rig, opened, thread.id, "k1");
    const f = frames(1);
    // Spawned: the call was open when its child was announced, and references it.
    await native.raw(f.toolStart("spawn", "Agent", {}));
    await native.raw(f.announce("spawned", "Spawned", "running"));
    await native.raw(f.toolUpdate("spawn", f.sessionRef("spawned")));
    await native.child("spawned", f.chunk("SPAWNED_BEFORE", "m"));
    await native.raw(f.toolUpdate("spawn", { status: "completed" }));
    // A wait call starts after the child exists: it names the child again and proves nothing.
    await native.raw(f.toolStart("wait", "Wait", f.sessionRef("spawned")));
    await native.child("spawned", f.toolStart("t1", "Search", {}));
    await native.raw(f.toolUpdate("wait", { status: "completed" }));
    // Ownership alone: a call was open when this child was announced, but it never references it.
    await native.raw(f.toolStart("bash", "Bash", {}));
    await native.raw(f.announce("unproven", "Unproven", "running"));
    await native.child("unproven", f.chunk("UNPROVEN_TEXT", "m"));
    await native.raw(f.toolUpdate("bash", { status: "completed" }));
    // No call was open at all: a wait that references the child proves nothing either.
    await native.raw(f.announce("orphan", "Orphan", "running"));
    await native.child("orphan", f.chunk("ORPHAN_TEXT", "m"));
    await native.raw(f.toolStart("wait-orphan", "Wait for orphan", f.sessionRef("orphan", "unproven")));
    await native.raw(f.toolUpdate("wait-orphan", { status: "completed" }));
    for (const child of ["spawned", "unproven", "orphan"]) await idle(native, 1, child);
    await native.complete();
    await ended(opened, turnId);

    const tree = treeOf(opened.events);
    const byName = new Map(tree.subagents.map((subagent) => [subagent.name, subagent]));
    const spawn = tree.item("Agent");
    assert.deepEqual(["Spawned", "Unproven", "Orphan"].map((name) => recorded(byName.get(name)!)), [
      ["Spawned", turnId, spawn.id, "completed"],
      ["Unproven", turnId, undefined, "completed"],
      ["Orphan", turnId, undefined, "completed"],
    ]);
    const spawned = byName.get("Spawned")!;
    assert.deepEqual(tree.under(spawn.id).map(placed), [
      ["assistant_message", "SPAWNED_BEFORE", turnId, spawn.id, spawned.id, "completed"],
      ["tool_call", "Search", turnId, spawn.id, spawned.id, "completed"],
    ]);
    for (const wait of [tree.item("Wait"), tree.item("Wait for orphan")]) assert.deepEqual([wait.parentItemId, wait.subagentId, tree.under(wait.id)], [undefined, undefined, []]);
    assert.deepEqual(placed(tree.item("UNPROVEN_TEXT")), ["assistant_message", "UNPROVEN_TEXT", turnId, undefined, byName.get("Unproven")!.id, "completed"]);
    assert.deepEqual(placed(tree.item("ORPHAN_TEXT")), ["assistant_message", "ORPHAN_TEXT", turnId, undefined, byName.get("Orphan")!.id, "completed"]);
    // The unproven child's text waited while the open call could still prove it, and went out when that call ended.
    const index = (predicate: (event: AriEvent) => boolean): number => opened.events.findIndex(predicate);
    const bash = tree.item("Bash");
    const bashEnded = index((event) => event.body.type === "item.upsert" && event.body.item.id === bash.id && event.body.item.status === "completed");
    const unprovenText = index((event) => event.body.type === "item.upsert" && event.body.item.id === tree.item("UNPROVEN_TEXT").id);
    assert.ok(bashEnded < unprovenText, "the unproven child's items wait until no call can prove it");
  } finally {
    await rig.cleanup();
  }
});

test("v1: either arrival order gives the same tree: a child's frames before its spawn call's reference wait and land under the call", async () => {
  const shapes: unknown[] = [];
  for (const order of ["reference first", "frames first"] as const) {
    const rig = await openRig({ name: `subagents order ${order}`, driver: acpDriver, config: config(1), executable: "fake-acp-agent", protocol: 1 });
    try {
      const opened = await rig.open();
      const thread = await opened.session.createThread({ cwd: rig.cwd, policy: rig.policy() });
      const { turnId, native } = await turn(rig, opened, thread.id, "k1");
      const f = frames(1);
      await native.raw(f.toolStart("spawn", "Agent", {}));
      await native.raw(f.announce("child", "Child", "running"));
      if (order === "reference first") await native.raw(f.toolUpdate("spawn", f.sessionRef("child")));
      await native.child("child", f.chunk("CHILD_TEXT", "m"));
      await native.child("child", f.toolStart("t1", "Grep", {}));
      if (order === "frames first") await native.raw(f.toolUpdate("spawn", f.sessionRef("child")));
      await native.child("child", f.toolUpdate("t1", { status: "completed" }));
      await idle(native, 1, "child");
      await native.raw(f.toolUpdate("spawn", { status: "completed" }));
      await native.complete();
      await ended(opened, turnId);
      const tree = treeOf(opened.events);
      const spawn = tree.item("Agent");
      const child = tree.subagents[0]!;
      // Ids differ between the two sessions' threads; where each item sits does not.
      shapes.push({
        record: [child.name, child.parentTurnId === turnId, child.parentItemId === spawn.id, child.status],
        items: tree.under(spawn.id).map((item) => [item.kind, item.text ?? item.tool?.name, item.turnId === turnId, item.subagentId === child.id, item.status]),
      });
    } finally {
      await rig.cleanup();
    }
  }
  assert.deepEqual(shapes[0], {
    record: ["Child", true, true, "completed"],
    items: [
      ["assistant_message", "CHILD_TEXT", true, true, "completed"],
      ["tool_call", "Grep", true, true, "completed"],
    ],
  });
  assert.deepEqual(shapes[1], shapes[0]);
});

test("v2: a child's permission request reaches the host as the child's, on its tool call, and the parent's turn ending does not cancel it", async () => {
  const rig = await openRig({ name: "subagents approval", driver: acpDriver, config: config(2), executable: "fake-acp-agent", protocol: 2 });
  try {
    const opened = await rig.open();
    const thread = await opened.session.createThread({ cwd: rig.cwd, policy: rig.policy("approval_required") });
    const { turnId, native } = await turn(rig, opened, thread.id, "k1");
    const f = frames(2);
    await native.raw(f.toolStart("spawn", "Agent", {}));
    await native.raw(f.announce("child", "Child", "running"));
    await native.raw(f.toolUpdate("spawn", f.sessionRef("child")));
    await native.child("child", f.toolStart("call-1", "Run tests", { kind: "execute", status: "pending", rawInput: { command: "npm test" } }));
    const approval = await native.childApproval("child", "call-1", [
      { optionId: "allow", label: "Allow", decision: "accept" },
      { optionId: "deny", label: "Deny", decision: "decline" },
    ]);
    const asked = await opened.waitFor((event) => event.body.type === "request.upsert" && event.body.request.status === "pending", "the child's request");
    const request = (asked.body as { request: { id: string; origin: { threadId: string; turnId?: string; itemId?: string; subagentId?: string } } }).request;
    const tree = treeOf(opened.events);
    const child = tree.subagents[0]!;
    assert.deepEqual(request.origin, { threadId: thread.id, turnId, itemId: tree.item("Run tests").id, subagentId: child.id });
    await native.complete();
    await ended(opened, turnId);
    assert.ok(!opened.events.some((event) => event.body.type === "request.upsert" && event.body.request.id === request.id && event.body.request.status === "cancelled"), "the child's request outlives the parent's prompt");
    await opened.session.respond({ requestId: request.id, responseKey: "r1", optionId: "allow" });
    assert.equal(await approval.nextReply(), "allow");
  } finally {
    await rig.cleanup();
  }
});

test("v1 session/load: a child's replayed history stays history, and a child that works on after the load goes under its parent, unlinked, with the same id", async () => {
  const rig = await openRig({ name: "subagents load", driver: acpDriver, config: config(1), executable: "fake-acp-agent", protocol: 1, agentArgs: ["--load"] });
  try {
    const first = await rig.open();
    const thread = await first.session.createThread({ cwd: rig.cwd, policy: rig.policy() });
    const one = await turn(rig, first, thread.id, "k1");
    const f = frames(1);
    const history: Array<{ sessionId: string; update: Update }> = [
      { sessionId: thread.handle!, update: f.toolStart("spawn", "Agent", {}) },
      { sessionId: thread.handle!, update: f.announce("child", "Child", "running") },
      { sessionId: thread.handle!, update: f.toolUpdate("spawn", f.sessionRef("child")) },
      { sessionId: "child", update: f.chunk("REPLAYED_TEXT", "m") },
    ];
    for (const entry of history) await (entry.sessionId === "child" ? one.native.child("child", entry.update) : one.native.raw(entry.update));
    await one.native.recordHistory(thread.handle!, history);
    await one.native.complete();
    await ended(first, one.turnId);
    const live = treeOf(first.events).subagents[0]!;
    await first.session.close();

    const second = await rig.open();
    const resumed = await second.session.resumeThread({ native: { handle: thread.handle! }, policy: rig.policy() });
    assert.equal(resumed.id, thread.id);
    const two = await turn(rig, second, thread.id, "k2");
    await two.native.child("child", f.chunk("LIVE_TEXT", "m"));
    await two.native.complete();
    await ended(second, two.turnId);
    const tree = treeOf(second.events);
    assert.deepEqual(passedOn(second.events, "child"), [], "the replayed frames of the child are history, not unknown live updates");
    assert.ok(!tree.items.some((item) => item.text === "REPLAYED_TEXT"));
    assert.equal(tree.subagents.length, 1);
    assert.equal(tree.subagents[0]!.id, live.id, "the same native child gives the same subagent id");
    // No call of this session proved it, and its replayed state is history: its live frame shows it works, and nothing has ended it.
    assert.deepEqual(recorded(tree.subagents[0]!), ["Child", two.turnId, undefined, "running"]);
    assert.deepEqual(placed(tree.item("LIVE_TEXT")), ["assistant_message", "LIVE_TEXT", two.turnId, undefined, live.id, "running"]);
  } finally {
    await rig.cleanup();
  }
});

test("a v1 flavor that keeps `subagents` out of its initialize declares no child sessions; over v2, which needs no capability, it does", async () => {
  // The base driver's own config and launch, with the one setting a flavor such as Antigravity changes.
  const quiet = createAcpDriver<AcpDriverConfig>({
    kind: "acp",
    metadata: meta.metadata,
    configSchema: ACP_CONFIG_SCHEMA,
    defaultConfig: () => ({ ...ACP_DEFAULT_CONFIG }),
    launchIdentity: (config) => config.command,
    probeTarget: async ({ config }) => ({ kind: "command", command: config.command, versionArgs: config.versionArgs }),
    launch: async ({ config }) => ({ command: config.command, args: [...config.args], env: {} }),
    agentModes: (config) => acpAgentModes(config),
    advertiseSubagents: false,
  });
  for (const protocol of [1, 2] as const) {
    const rig = await openRig({ name: `subagents not advertised v${protocol}`, driver: quiet, config: config(protocol), executable: "fake-acp-agent", protocol });
    try {
      const { session } = await rig.open();
      const initialize = rig.harness.frames.find((frame) => frame.from === "client" && (frame.message as { method?: string }).method === "initialize")!;
      const params = (initialize.message as { params: { clientCapabilities?: { subagents?: unknown } } }).params;
      assert.equal(params.clientCapabilities?.subagents, undefined, "no v1 opt-in, and v2 has no such capability");
      const childSessions = protocol === 2;
      assert.deepEqual(session.capabilities().subagents, { supported: childSessions, exposesThreadIds: false, lifecycle: childSessions, wait: false, stop: false }, `v${protocol}`);
      assert.equal(session.capabilities().approvals.fromSubagents, childSessions, `v${protocol}`);
    } finally {
      await rig.cleanup();
    }
  }
});
