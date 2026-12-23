// Codex classifies each agent message with an optional `phase`: commentary
// (narration mid-turn, more may follow), partial_answer (stable answer text,
// more may follow) or final_answer (the turn's declared terminal answer). The
// driver carries it as the ARI item's `phase` on that assistant_message item
// only, exactly as Codex reported it: while the message streams, when it
// settles (a phase Codex first reports on item/completed arrives then, and a
// phase Codex drops by then is cleared) and in the thread's history. A
// missing, null or unknown phase gives no `phase` at all: the driver never
// infers one. Codex's own docs: "callers must treat `None` as 'phase
// unknown'" (MessagePhase in the vendored app-server schema).
//
// The first tests replay live Codex 0.172.0 app-server recordings through the
// real driver and fold the events with the host reducer; the others drive the
// fake app-server for the cases those recordings do not hold.

import assert from "node:assert/strict";
import * as path from "node:path";
import { test } from "node:test";
import { EventGrammar } from "../../../src/host/event-grammar.ts";
import { reduceEvents } from "../../../src/host/reducer.ts";
import type { AriEvent, Item, SpawnedProcess } from "../../../src/index.ts";
import { REPO_ROOT } from "../../helpers/spec.ts";
import { readRecording } from "../../recordings/format.ts";
import { replayCodex } from "../../recordings/codex/replay.ts";
import type { CodexNativeTurn } from "./fake-app-server.ts";
import { codexRig, policy } from "./rig.ts";
import type { CodexTestRig, OpenedCodexSession } from "./rig.ts";

const RECORDINGS = path.join(REPO_ROOT, "test", "drivers", "codex", "recordings");

interface RecordedMessage {
  readonly nativeId: string;
  readonly startedPhase: unknown;
  readonly completedPhase: unknown;
  readonly text: string;
}

/** Every agentMessage the recorded app-server reported live (item/started, then item/completed), in order. */
async function recordedMessages(file: string): Promise<RecordedMessage[]> {
  const recording = await readRecording(file);
  const started = new Map<string, unknown>();
  const messages: RecordedMessage[] = [];
  for (const { frame } of recording.frames) {
    if (frame["dir"] !== "in" || frame["kind"] !== "stdout") continue;
    const message = frame["message"] as { method?: string; params?: { item?: { type?: string; id?: string; phase?: unknown; text?: string } } };
    const item = message.params?.item;
    if (item?.type !== "agentMessage" || item.id === undefined) continue;
    if (message.method === "item/started") started.set(item.id, item.phase);
    if (message.method === "item/completed") messages.push({ nativeId: item.id, startedPhase: started.get(item.id), completedPhase: item.phase, text: item.text ?? "" });
  }
  return messages;
}

function strictGrammar(events: readonly AriEvent[]): void {
  const grammar = new EventGrammar({ mode: "strict" });
  for (const event of events) grammar.observe(event);
}

/** The text streamed into each item, by item id. */
function streamed(events: readonly AriEvent[]): Map<string, string> {
  const text = new Map<string, string>();
  for (const event of events) if (event.body.type === "item.delta") text.set(event.body.itemId, (text.get(event.body.itemId) ?? "") + event.body.chunk);
  return text;
}

function assistantItems(items: Iterable<Item>): Item[] {
  return [...items].filter((item) => item.kind === "assistant_message");
}

/** The item as reduced from the events before the one at `index`. */
function itemBefore(events: readonly AriEvent[], index: number, itemId: string): Item | undefined {
  return reduceEvents(events.slice(0, index)).items.get(itemId);
}

/** The index of the item.upsert that settled the item. */
function settlingIndex(events: readonly AriEvent[], itemId: string): number {
  return events.findIndex((event) => event.body.type === "item.upsert" && event.body.item.id === itemId && event.body.item.status === "completed");
}

/** Whether the item has a `phase` field at all: absent is how ARI says the producer declared none. */
function hasPhase(item: Item): boolean {
  return Object.hasOwn(item, "phase");
}

test("live Codex 0.172.0 recording (approval_allowed): commentary, then the command, then the final answer, each phase on its own assistant item while it streams and once it settles", async () => {
  const file = path.join(RECORDINGS, "approval_allowed.ndjson");
  const recorded = await recordedMessages(file);
  assert.deepEqual(
    recorded.map((message) => [message.startedPhase, message.completedPhase]),
    [
      ["commentary", "commentary"],
      ["final_answer", "final_answer"],
    ],
    "the recording holds a commentary message and a final answer",
  );
  const { run } = await replayCodex(file, { preAdmissionLiveCapture: true });
  const events = run.events;
  strictGrammar(events);
  const state = reduceEvents(events);
  const turnItems = [...state.items.values()].filter((item) => item.turnId === run.turnIds[0] && item.kind !== "user_message");
  assert.deepEqual(
    turnItems.map((item) => [item.kind, item.native.id, item.phase]),
    [
      ["assistant_message", recorded[0]!.nativeId, "commentary"],
      ["command_execution", turnItems[1]!.native.id, undefined],
      ["assistant_message", recorded[1]!.nativeId, "final_answer"],
    ],
    "the command sits between the two messages, and each message keeps its own phase",
  );
  const text = streamed(events);
  for (const [index, message] of recorded.entries()) {
    const item = assistantItems(turnItems)[index]!;
    assert.equal(item.text, message.text, "the settled text is Codex's, once");
    assert.equal(text.get(item.id), message.text, "the deltas stream the same text, once");
    assert.equal(item.status, "completed");
    const settling = settlingIndex(events, item.id);
    assert.ok(settling > 0, "the item settles");
    const streaming = itemBefore(events, settling, item.id)!;
    assert.equal(streaming.status, "running");
    assert.equal(streaming.text, message.text, "every delta arrived before the item settled");
    assert.equal(streaming.phase, message.startedPhase, "the phase is on the item while it streams");
  }
  // Only an assistant item's own upserts name a phase, and only its own.
  for (const event of events) {
    if (event.body.type !== "item.upsert" || event.body.item.phase === undefined) continue;
    const item = state.items.get(event.body.item.id)!;
    assert.equal(item.kind, "assistant_message");
    assert.equal(event.body.item.phase, item.phase);
  }
});

test("live Codex 0.172.0 recording (resume): the resumed session's history keeps each final answer's phase, the same items the first session streamed", async () => {
  const file = path.join(RECORDINGS, "resume.ndjson");
  const recorded = await recordedMessages(file);
  assert.ok(recorded.length >= 2 && recorded.every((message) => message.completedPhase === "final_answer"));
  const { run } = await replayCodex(file, { preAdmissionLiveCapture: true });
  const [firstSession, secondSession] = run.sessionIds;
  assert.ok(firstSession !== undefined && secondSession !== undefined && firstSession !== secondSession);
  const first = run.events.filter((event) => event.sessionId === firstSession);
  const second = run.events.filter((event) => event.sessionId === secondSession);
  strictGrammar(first);
  strictGrammar(second);
  const live = assistantItems(reduceEvents(first).items.values());
  const resumed = reduceEvents(second).items;
  assert.ok(live.length >= 1);
  for (const item of live) {
    assert.equal(item.phase, "final_answer");
    const fromHistory = resumed.get(item.id);
    assert.ok(fromHistory !== undefined, "the resumed session replays the first session's message from Codex's history");
    assert.deepEqual([fromHistory.native.id, fromHistory.text, fromHistory.phase], [item.native.id, item.text, "final_answer"]);
  }
  const answers = assistantItems(resumed.values());
  assert.deepEqual(
    answers.map((item) => [item.native.id, item.text, item.phase]),
    recorded.map((message) => [message.nativeId, message.text, "final_answer"]),
    "history and the resumed turn both carry their phases",
  );
});

let keys = 0;

async function startTurn(rig: CodexTestRig, opened: OpenedCodexSession, threadId: string, text: string): Promise<{ turnId: string; native: CodexNativeTurn }> {
  keys += 1;
  const started = await opened.session.startTurn({ threadId, clientTurnKey: `phases-${keys}`, intent: "start", content: [{ type: "text", text }] });
  if (started.status !== "accepted") throw new Error(`startTurn answered ${JSON.stringify(started)}`);
  return { turnId: started.turnId, native: await rig.nextTurn() };
}

/** What the tests compare of an assistant item across live events, the snapshot and a resumed session. */
function shape(item: Item): { [field: string]: unknown } {
  return { id: item.id, native: item.native.id, kind: item.kind, status: item.status, text: item.text, phase: item.phase, phaseField: hasPhase(item) };
}

test("streaming, a phase Codex first reports on item/completed, and history: each phase stays on its own assistant item, with a tool call between them", async () => {
  const rig = await codexRig();
  try {
    const opened = await rig.open();
    const thread = await opened.session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd) });
    const { turnId, native } = await startTurn(rig, opened, thread.id, "Fix the tests.");
    await native.sayPhased("Reading the failing test first.", { started: "commentary", completed: "commentary" });
    await native.runTool({ name: "cat", input: { file: "test.ts" }, output: "TOOL_OUTPUT" });
    await native.sayPhased("The parser drops the last line.", { started: "partial_answer", completed: "partial_answer" });
    // A late update: nothing while the message streams, final_answer when it settles.
    await native.sayPhased("Fixed: the parser keeps the last line.", { started: undefined, completed: "final_answer" });
    await native.complete();
    await opened.until(() => opened.bodies("turn.terminal").find((body) => body.turnId === turnId), "the turn's terminal");

    const events = [...opened.events];
    strictGrammar(events);
    const state = reduceEvents(events);
    const turnItems = [...state.items.values()].filter((item) => item.turnId === turnId && item.kind !== "user_message");
    assert.deepEqual(
      turnItems.map((item) => [item.kind, item.text ?? item.output, item.phase]),
      [
        ["assistant_message", "Reading the failing test first.", "commentary"],
        ["command_execution", "TOOL_OUTPUT", undefined],
        ["assistant_message", "The parser drops the last line.", "partial_answer"],
        ["assistant_message", "Fixed: the parser keeps the last line.", "final_answer"],
      ],
    );
    assert.equal(new Set(turnItems.map((item) => item.id)).size, turnItems.length, "every item keeps its own id");
    const text = streamed(events);
    const [commentary, , partial, late] = turnItems as [Item, Item, Item, Item];
    for (const item of [commentary, partial, late]) assert.equal(text.get(item.id), item.text, "each message's text streams once, into its own item");

    const before = (item: Item): Item => itemBefore(events, settlingIndex(events, item.id), item.id)!;
    assert.deepEqual([before(commentary).status, before(commentary).phase], ["running", "commentary"]);
    assert.deepEqual([before(partial).status, before(partial).phase], ["running", "partial_answer"]);
    assert.equal(before(late).status, "running");
    assert.equal(hasPhase(before(late)), false, "no phase is guessed while Codex has reported none");
    assert.equal(before(late).text, "Fixed: the parser keeps the last line.");

    const live = assistantItems(turnItems).map(shape);
    const snapshot = await opened.session.readSnapshot!(thread.id);
    assert.deepEqual(assistantItems(snapshot.items).map(shape), live, "the settled history says the same");

    await opened.session.close();
    const second = await rig.open();
    await second.session.resumeThread({ native: { handle: thread.handle! }, policy: policy(rig.cwd) });
    await second.until(() => (assistantItems(reduceEvents(second.events).items.values()).length >= live.length ? true : undefined), "the replayed messages");
    strictGrammar(second.events);
    assert.deepEqual(assistantItems(reduceEvents(second.events).items.values()).map(shape), live, "a resumed session replays the same phases");
  } finally {
    await rig.cleanup();
  }
});

/** Rewrites each line the app-server writes, after the fake checked it against the vendored schema. */
function rewritingStdout(edit: (text: string) => string): (process: SpawnedProcess) => SpawnedProcess {
  return (process) => {
    async function* rewritten(): AsyncIterable<Uint8Array> {
      const decoder = new TextDecoder();
      const encoder = new TextEncoder();
      let partial = "";
      for await (const chunk of process.stdout) {
        partial += decoder.decode(chunk, { stream: true });
        const end = partial.lastIndexOf("\n");
        if (end === -1) continue;
        yield encoder.encode(edit(partial.slice(0, end + 1)));
        partial = partial.slice(end + 1);
      }
      if (partial !== "") yield encoder.encode(edit(partial));
    }
    return {
      ...(process.pid === undefined ? {} : { pid: process.pid }),
      stdout: rewritten(),
      stderr: process.stderr,
      exited: process.exited,
      write: (data) => process.write(data),
      closeStdin: () => process.closeStdin(),
      kill: (signal) => process.kill(signal),
    };
  };
}

// A phase this Codex pin does not know: a newer Codex may add one.
const UNKNOWN_PHASE = "x_newer_codex_phase";

test("a missing, null or unknown phase gives no phase: not commentary, not a final answer, live or in history; a phase Codex drops when the message settles is cleared", async () => {
  // Every partial_answer the app-server writes reaches the driver as a phase the pinned schema does not have.
  let rewritten = 0;
  const unknownPhase = (text: string): string => {
    const edited = text.replaceAll('"phase":"partial_answer"', `"phase":"${UNKNOWN_PHASE}"`);
    if (edited !== text) rewritten += 1;
    return edited;
  };
  const rig = await codexRig({ wrapAppServer: rewritingStdout(unknownPhase) });
  try {
    const opened = await rig.open();
    const thread = await opened.session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd) });
    const { turnId, native } = await startTurn(rig, opened, thread.id, "Explain.");
    await native.sayPhased("NO_PHASE", { started: undefined, completed: undefined });
    await native.sayPhased("NULL_PHASE", { started: null, completed: null });
    await native.sayPhased("UNKNOWN_PHASE", { started: "partial_answer", completed: "partial_answer" });
    await native.sayPhased("WITHDRAWN_PHASE", { started: "commentary", completed: null });
    await native.complete();
    await opened.until(() => opened.bodies("turn.terminal").find((body) => body.turnId === turnId), "the turn's terminal");

    const events = [...opened.events];
    strictGrammar(events);
    assert.ok(rewritten >= 2, "the driver read the unknown phase on item/started and item/completed");
    const messages = assistantItems(reduceEvents(events).items.values()).filter((item) => item.turnId === turnId);
    assert.deepEqual(
      messages.map((item) => [item.text, hasPhase(item)]),
      [
        ["NO_PHASE", false],
        ["NULL_PHASE", false],
        ["UNKNOWN_PHASE", false],
        ["WITHDRAWN_PHASE", false],
      ],
    );
    // The upserts of each message: only WITHDRAWN_PHASE ever named a phase, commentary while it streamed, then null to clear it.
    const phases = (item: Item): unknown[] =>
      events.flatMap((event) => (event.body.type === "item.upsert" && event.body.item.id === item.id && Object.hasOwn(event.body.item, "phase") ? [event.body.item.phase] : []));
    assert.deepEqual(
      messages.map((item) => [item.text, phases(item)]),
      [
        ["NO_PHASE", []],
        ["NULL_PHASE", []],
        ["UNKNOWN_PHASE", []],
        ["WITHDRAWN_PHASE", ["commentary", null]],
      ],
    );

    const before = rewritten;
    const snapshot = await opened.session.readSnapshot!(thread.id);
    assert.ok(rewritten > before, "Codex's history also named the unknown phase");
    assert.deepEqual(assistantItems(snapshot.items).map((item) => [item.text, hasPhase(item)]), messages.map((item) => [item.text, false]), "history gives no phase either");
  } finally {
    await rig.cleanup();
  }
});

test("a subagent's messages keep their own phases under its spawn call, apart from the parent's final answer", async () => {
  const rig = await codexRig();
  try {
    const opened = await rig.open();
    const thread = await opened.session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd) });
    const { turnId, native } = await startTurn(rig, opened, thread.id, "Research the codebase.");
    const child = await native.spawnAgent("researcher");
    await child.turn.sayPhased("CHILD_COMMENTARY", { started: "commentary", completed: "commentary" });
    await child.turn.sayPhased("CHILD_WITHDRAWN", { started: "commentary", completed: null });
    await child.turn.sayPhased("CHILD_ANSWER", { started: undefined, completed: "final_answer" });
    await child.turn.complete();
    await native.waitAgent(child);
    await native.sayPhased("PARENT_ANSWER", { started: "final_answer", completed: "final_answer" });
    await native.complete();
    await opened.until(() => opened.bodies("turn.terminal").find((body) => body.turnId === turnId), "the turn's terminal");

    strictGrammar(opened.events);
    const state = reduceEvents(opened.events);
    const spawn = [...state.items.values()].find((item) => item.kind === "subagent_spawn")!;
    const messages = assistantItems(state.items.values());
    assert.deepEqual(
      messages.map((item) => [item.text, item.parentItemId === spawn.id, item.phase, hasPhase(item)]),
      [
        ["CHILD_COMMENTARY", true, "commentary", true],
        ["CHILD_WITHDRAWN", true, undefined, false],
        ["CHILD_ANSWER", true, "final_answer", true],
        ["PARENT_ANSWER", false, "final_answer", true],
      ],
    );
    const snapshot = await opened.session.readSnapshot!(thread.id);
    assert.deepEqual(assistantItems(snapshot.items).map(shape), messages.map(shape), "the settled history says the same");
  } finally {
    await rig.cleanup();
  }
});
