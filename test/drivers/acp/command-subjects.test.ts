// What a host sees of an ACP v2 `session/request_permission` whose subject is
// a command: `{ type: "command", command, cwd, toolCallId? }`, ACP v2's
// `CommandPermissionSubject` (vendor-schemas/acp/schema-v2.0.0-beta.3), with
// `command` a string and `cwd` an absolute path, both required, and the tool
// call it belongs to when the agent knows one. Such a request is a command
// request, whatever its subject holds. The host gets the subject's command,
// whole and exactly as sent, and its directory, only when both are well
// formed: a command that is a string, not blank, with no NUL byte, and a
// directory that is an absolute path with no NUL byte. A subject linked to a
// call the session saw also needs that call to have been an execute call in
// every frame that set its kind, later updates included, and not a call a
// flavor reads itself (Antigravity's own `run_command`). Anything else
// reaches the host with no command and the thread's directory, so a host that
// needs a command to approve one refuses; the title never becomes a command,
// and the linked call stays what it was. The host still answers every such
// request: none is accepted for it, not even under `full_access`, where it
// carries `fullAccessOverride: "provider_check"`.
// Every command, path and id here is synthetic.

import assert from "node:assert/strict";
import * as path from "node:path";
import { test } from "node:test";
import { ACP_DEFAULT_CONFIG, acpDriver } from "../../../src/drivers/acp/index.ts";
import { ANTIGRAVITY_DEFAULT_CONFIG, antigravityDriver } from "../../../src/drivers/antigravity/index.ts";
import { fullAccessAutoReply } from "../../../src/host/approval-reviewer.ts";
import { EventGrammar } from "../../../src/host/event-grammar.ts";
import type { AriEvent, Item, Request, RuntimePolicy, Session } from "../../../src/index.ts";
import type { FakeNativeTurn } from "./harness.ts";
import { openRig, until } from "./rig.ts";
import type { TestRig } from "./rig.ts";

const OPTIONS = [
  { optionId: "allow", label: "Allow", decision: "accept" },
  { optionId: "deny", label: "Deny", decision: "decline" },
];

/** A title that reads like a command, which must never become one. */
const TITLE = "rm -rf ~/synthetic-title-command";

const COMMAND = "  printf 'ari-%s\\n' 'synthetic-7d3f' | tee ari-marker.txt && echo \"$HOME\"\n";

interface Opened {
  readonly session: Session;
  readonly events: AriEvent[];
  readonly threadCwd: string;
  readonly native: FakeNativeTurn;
}

interface Asked {
  readonly request: Request;
  /** The reply the agent got. */
  readonly reply: string;
}

async function openTurn<Config>(rig: TestRig<Config>, mode: RuntimePolicy["mode"] = "approval_required"): Promise<Opened> {
  const { session, events } = await rig.open();
  const thread = await session.createThread({ cwd: rig.cwd, policy: rig.policy(mode) });
  await session.startTurn({ threadId: thread.id, clientTurnKey: "k1", intent: "start", content: [{ type: "text", text: "Run something" }] });
  const native = (await rig.nextTurn()) as FakeNativeTurn;
  return { session, events, threadCwd: thread.cwd, native };
}

function pendingRequests(events: readonly AriEvent[]): Request[] {
  const pending: Request[] = [];
  for (const event of events) if (event.body.type === "request.upsert" && event.body.request.status === "pending") pending.push(event.body.request as Request);
  return pending;
}

/** The agent asks with `subject` (and `TITLE`); the host answers with `optionId` once the request reaches it as pending. */
async function ask(opened: Opened, subject: unknown, optionId: "allow" | "deny", label: string): Promise<Asked> {
  const before = pendingRequests(opened.events).length;
  const asked = await opened.native.rawPermission({ title: TITLE, subject }, OPTIONS);
  const request = await until(() => pendingRequests(opened.events)[before], `the request for ${label}`);
  await opened.session.respond({ requestId: request.id, responseKey: `answer-${before}`, optionId });
  return { request, reply: await asked.nextReply() };
}

/** Opens a tool call with one v2 `tool_call_update` (an upsert), before the agent asks about it. */
function open(opened: Opened, toolCallId: string, fields: { readonly [key: string]: unknown }): Promise<void> {
  return opened.native.raw({ sessionUpdate: "tool_call_update", toolCallId, status: "in_progress", title: "Synthetic call", ...fields });
}

/** Every upsert of the item for `toolCallId`, in order. */
function itemUpserts(events: readonly AriEvent[], toolCallId: string): Array<Partial<Item>> {
  const upserts: Array<Partial<Item>> = [];
  let itemId: string | undefined;
  for (const event of events) {
    if (event.body.type !== "item.upsert") continue;
    const item = event.body.item as Partial<Item>;
    if (itemId === undefined && item.native?.id === toolCallId) itemId = item.id;
    if (itemId !== undefined && item.id === itemId) upserts.push(item);
  }
  return upserts;
}

function acpRig(): Promise<TestRig<typeof ACP_DEFAULT_CONFIG>> {
  return openRig({ name: "acp-v2-command-subjects", driver: acpDriver, config: { ...ACP_DEFAULT_CONFIG, command: "fake-acp-agent", maxProtocolVersion: 2 }, executable: "fake-acp-agent", protocol: 2 });
}

test("acp v2: a command subject gives the host its whole command and its directory, standalone or linked to the execute call it guards; allow-once and decline reach the agent", async () => {
  const rig = await acpRig();
  try {
    const opened = await openTurn(rig);
    const elsewhere = `${rig.otherCwd}${path.sep}`;

    let label = "standalone";
    const standalone = await ask(opened, { type: "command", command: COMMAND, cwd: elsewhere }, "allow", label);
    assert.equal(standalone.request.kind, "command", label);
    assert.deepEqual(standalone.request.subject?.command, [COMMAND], `${label}: the whole command, unsplit and untrimmed`);
    assert.equal(standalone.request.subject?.cwd, elsewhere, `${label}: the directory exactly as sent`);
    assert.equal(standalone.request.subject?.tool, undefined, `${label}: no tool call`);
    assert.equal(standalone.request.origin.itemId, undefined, `${label}: no item`);
    assert.equal(standalone.reply, "allow", `${label}: allow-once reached the agent`);

    label = "standalone, toolCallId null (the same as left out)";
    const nullLink = await ask(opened, { type: "command", command: "git status", cwd: rig.cwd, toolCallId: null, terminalId: null }, "deny", label);
    assert.deepEqual(nullLink.request.subject?.command, ["git status"], label);
    assert.equal(nullLink.reply, "deny", `${label}: decline reached the agent`);

    label = "linked to the execute call it guards";
    await open(opened, "call-shell", { kind: "execute", name: "shell", rawInput: { command: "git log" } });
    const linked = await ask(opened, { type: "command", command: "git status", cwd: elsewhere, toolCallId: "call-shell" }, "deny", label);
    assert.equal(linked.request.kind, "command", label);
    assert.deepEqual(linked.request.subject?.command, ["git status"], `${label}: the subject's command, not the call's rawInput.command`);
    assert.equal(linked.request.subject?.cwd, elsewhere, label);
    assert.equal(linked.request.origin.itemId, itemUpserts(opened.events, "call-shell")[0]?.id, `${label}: the request names the call's item`);
    assert.equal(linked.request.native.id, "call-shell", label);
    assert.equal(linked.reply, "deny", `${label}: decline reached the agent`);

    label = "linked to a call the session never saw";
    const unseen = await ask(opened, { type: "command", command: "git status", cwd: rig.cwd, toolCallId: "call-never-opened" }, "allow", label);
    assert.deepEqual(unseen.request.subject?.command, ["git status"], label);
    assert.equal(unseen.reply, "allow", label);
  } finally {
    await rig.cleanup();
  }
});

test("acp v2: a missing, blank, non-string or NUL command, or a missing, malformed, blank or NUL directory, gives the host no command, never the title, standalone or linked; the request stays a command request the host answers", async () => {
  const rig = await acpRig();
  try {
    const opened = await openTurn(rig);
    const good = { command: "git status", cwd: rig.otherCwd };
    const cases: ReadonlyArray<readonly [string, { readonly [key: string]: unknown }]> = [
      ["no command", { cwd: good.cwd }],
      ["command empty", { ...good, command: "" }],
      ["command blank", { ...good, command: " \t\n " }],
      ["command a number", { ...good, command: 42 }],
      ["command null", { ...good, command: null }],
      ["command an array", { ...good, command: ["git", "status"] }],
      ["command an object", { ...good, command: { command: "git status" } }],
      // No process runs a command line with a NUL byte in it.
      ["command with a NUL byte", { ...good, command: "ls\u0000; rm -rf ~/synthetic" }],
      // ACP requires the directory; without it nobody knows where the command would run.
      ["no cwd", { command: good.command }],
      ["cwd empty", { ...good, cwd: "" }],
      ["cwd blank", { ...good, cwd: "   " }],
      ["cwd relative", { ...good, cwd: "synthetic/relative" }],
      ["cwd padded before", { ...good, cwd: ` ${rig.otherCwd}` }],
      ["cwd a number", { ...good, cwd: 7 }],
      ["cwd null", { ...good, cwd: null }],
      ["cwd an array", { ...good, cwd: [rig.otherCwd] }],
      // No file system opens a path with a NUL byte in it.
      ["cwd absolute with a NUL byte", { ...good, cwd: `${rig.otherCwd}\u0000/synthetic` }],
    ];
    let index = 0;
    for (const [what, fields] of cases) {
      for (const linked of [false, true]) {
        index += 1;
        const label = `${what}, ${linked ? "linked to an execute call" : "standalone"}`;
        const toolCallId = `call-bad-${index}`;
        if (linked) await open(opened, toolCallId, { kind: "execute", name: "shell", rawInput: { command: "git status" } });
        const { request, reply } = await ask(opened, { type: "command", ...fields, ...(linked ? { toolCallId } : {}) }, "deny", label);
        assert.equal(request.kind, "command", `${label}: a command request`);
        assert.equal(request.status, "pending", `${label}: the host answers it`);
        assert.equal(request.subject?.command, undefined, `${label}: no command`);
        assert.equal(request.subject?.cwd, opened.threadCwd, `${label}: the thread's directory`);
        assert.equal(reply, "deny", `${label}: the host's decline reached the agent`);
      }
    }
  } finally {
    await rig.cleanup();
  }
});

test("acp v2: a command subject linked to a call that is not a command execution gives no command, the call stays what it was, and unrelated calls keep their own reading", async () => {
  const rig = await acpRig();
  try {
    const opened = await openTurn(rig);
    const subject = (toolCallId: string): unknown => ({ type: "command", command: "git status", cwd: rig.otherCwd, toolCallId });

    const contradicted: ReadonlyArray<readonly [string, string, { readonly [key: string]: unknown }, Item["kind"]]> = [
      ["a file edit", "call-edit", { kind: "edit", name: "write_file", rawInput: { path: "/synthetic/file.txt" } }, "file_change"],
      ["a file read", "call-read", { kind: "read", name: "read_file", rawInput: { path: "/synthetic/file.txt" } }, "file_read"],
      ["a fetch", "call-fetch", { kind: "fetch", name: "fetch", rawInput: { url: "https://synthetic.invalid/" } }, "web_search"],
      ["a tool of no kind", "call-plain", { name: "lookup", rawInput: { command: "git status" } }, "tool_call"],
      ["a tool of kind other", "call-other", { kind: "other", name: "lookup", rawInput: { command: "git status" } }, "tool_call"],
    ];
    for (const [label, toolCallId, fields, itemKind] of contradicted) {
      await open(opened, toolCallId, fields);
      const { request, reply } = await ask(opened, subject(toolCallId), "deny", label);
      assert.equal(request.kind, "command", `${label}: a command request`);
      assert.equal(request.subject?.command, undefined, `${label}: no command`);
      assert.equal(request.subject?.cwd, opened.threadCwd, `${label}: the thread's directory`);
      assert.equal(reply, "deny", `${label}: the host's decline reached the agent`);
      const upserts = itemUpserts(opened.events, toolCallId);
      assert.equal(upserts[0]?.kind, itemKind, `${label}: the call opened as ${itemKind}`);
      assert.ok(upserts.slice(1).every((upsert) => upsert.kind === undefined), `${label}: nothing turned the call into another kind`);
    }

    // Ordinary tool-call subjects keep their own reading.
    const before = pendingRequests(opened.events).length;
    const edit = await opened.native.rawPermission({ title: TITLE, subject: { type: "tool_call", toolCall: { toolCallId: "call-edit-2", kind: "edit", title: "Edit file", rawInput: { path: "/synthetic/file.txt" } } } }, OPTIONS);
    const editRequest = await until(() => pendingRequests(opened.events)[before], "the edit request");
    assert.equal(editRequest.kind, "file_change", "a tool-call subject for an edit stays a file change");
    assert.equal(editRequest.subject?.command, undefined);
    await opened.session.respond({ requestId: editRequest.id, responseKey: "answer-edit", optionId: "deny" });
    assert.equal(await edit.nextReply(), "deny");
    const shell = await opened.native.rawPermission({ title: TITLE, subject: { type: "tool_call", toolCall: { toolCallId: "call-shell-2", kind: "execute", title: "Run", rawInput: { command: ["git", "log"] } } } }, OPTIONS);
    const shellRequest = await until(() => pendingRequests(opened.events)[before + 1], "the shell request");
    assert.equal(shellRequest.kind, "command");
    assert.deepEqual(shellRequest.subject?.command, ["git", "log"], "a tool-call subject keeps ACP's rawInput.command");
    await opened.session.respond({ requestId: shellRequest.id, responseKey: "answer-shell", optionId: "allow" });
    assert.equal(await shell.nextReply(), "allow");
  } finally {
    await rig.cleanup();
  }
});

test("acp v2: a later frame that changes a linked execute call's kind, or clears it to ACP's other, contradicts a command subject; a later frame that keeps or leaves out the kind does not", async () => {
  const rig = await acpRig();
  try {
    const opened = await openTurn(rig);
    const subject = (toolCallId: string): unknown => ({ type: "command", command: "printf hello", cwd: rig.otherCwd, toolCallId });
    const opening = { kind: "execute", name: "shell", status: "pending", rawInput: { command: "printf hello" } };
    /** Opens `toolCallId` as an execute call, then sends each later v2 `tool_call_update` patch in order. */
    const openThenPatch = async (toolCallId: string, patches: ReadonlyArray<{ readonly [key: string]: unknown }>): Promise<void> => {
      await open(opened, toolCallId, opening);
      for (const patch of patches) await opened.native.raw({ sessionUpdate: "tool_call_update", toolCallId, ...patch });
    };

    // ACP v2 ToolCallUpdate.kind: "Omission leaves the kind unchanged, `null` resets it to `other`, and a value replaces it."
    const contradicted: ReadonlyArray<readonly [string, ReadonlyArray<{ readonly [key: string]: unknown }>]> = [
      ["patched to a read, renamed", [{ kind: "read", name: "read_file" }]],
      ["patched to a read", [{ kind: "read" }]],
      ["kind cleared with null (other)", [{ kind: null }]],
      ["patched to other", [{ kind: "other" }]],
      ["patched to an edit", [{ kind: "edit" }]],
      ["patched to a read, then back to execute", [{ kind: "read" }, { kind: "execute" }]],
    ];
    let index = 0;
    for (const [label, patches] of contradicted) {
      index += 1;
      const toolCallId = `call-patched-${index}`;
      await openThenPatch(toolCallId, patches);
      const { request, reply } = await ask(opened, subject(toolCallId), "deny", label);
      assert.equal(request.kind, "command", `${label}: a command request`);
      assert.equal(request.status, "pending", `${label}: the host answers it`);
      assert.equal(request.subject?.command, undefined, `${label}: no command`);
      assert.equal(request.subject?.cwd, opened.threadCwd, `${label}: the thread's directory`);
      assert.equal(reply, "deny", `${label}: the host's decline reached the agent`);
      const upserts = itemUpserts(opened.events, toolCallId);
      assert.equal(upserts[0]?.kind, "command_execution", `${label}: the call opened as a command execution`);
      assert.ok(upserts.slice(1).every((upsert) => upsert.kind === undefined), `${label}: the request turned the call into no other kind`);
    }

    const kept: ReadonlyArray<readonly [string, ReadonlyArray<{ readonly [key: string]: unknown }>]> = [
      ["no later frame", []],
      ["a later frame that leaves the kind out", [{ status: "in_progress", title: "Run printf" }]],
      ["a later frame that sends execute again", [{ kind: "execute", status: "in_progress" }]],
    ];
    for (const [label, patches] of kept) {
      index += 1;
      const toolCallId = `call-kept-${index}`;
      await openThenPatch(toolCallId, patches);
      const { request, reply } = await ask(opened, subject(toolCallId), "allow", label);
      assert.equal(request.kind, "command", label);
      assert.deepEqual(request.subject?.command, ["printf hello"], `${label}: the command`);
      assert.equal(request.subject?.cwd, rig.otherCwd, `${label}: the directory`);
      assert.equal(reply, "allow", `${label}: allow-once reached the agent`);
    }
  } finally {
    await rig.cleanup();
  }
});

/** The upsert that opened each request, pending or already resolved by the driver, in order. */
function openedRequests(events: readonly AriEvent[]): Request[] {
  const opened = new Map<string, Request>();
  for (const event of events) if (event.body.type === "request.upsert" && !opened.has(event.body.request.id)) opened.set(event.body.request.id, event.body.request as Request);
  return [...opened.values()];
}

/** The agent asks with `subject`; when the request reaches the host pending, the host declines it. */
async function askUnderFullAccess(opened: Opened, subject: unknown, label: string): Promise<Asked> {
  const before = openedRequests(opened.events).length;
  const asked = await opened.native.rawPermission({ title: TITLE, subject }, OPTIONS);
  const request = await until(() => openedRequests(opened.events)[before], `the request for ${label}`);
  if (request.status === "pending") await opened.session.respond({ requestId: request.id, responseKey: `answer-${before}`, optionId: "deny" });
  return { request, reply: await asked.nextReply() };
}

test("acp v2 under full_access: the driver accepts a command subject only with a command the host gets; one without reaches the host, which must answer it", async () => {
  const rig = await acpRig();
  try {
    const opened = await openTurn(rig, "full_access");
    await open(opened, "call-shell", { kind: "execute", name: "shell", rawInput: { command: "printf hello" } });

    const accepted: ReadonlyArray<readonly [string, { readonly [key: string]: unknown }]> = [
      ["standalone", { type: "command", command: "printf hello", cwd: rig.otherCwd }],
      ["linked to its execute call", { type: "command", command: "printf hello", cwd: rig.otherCwd, toolCallId: "call-shell" }],
      // Not a command subject: a tool-call subject keeps the full_access reply it always had.
      ["a tool-call subject for an edit", { type: "tool_call", toolCall: { toolCallId: "call-edit", kind: "edit", title: "Edit file", rawInput: { path: "/synthetic/file.txt" } } }],
    ];
    for (const [label, subject] of accepted) {
      const { request, reply } = await askUnderFullAccess(opened, subject, label);
      assert.equal(request.status, "resolved", `${label}: the driver answered it`);
      assert.equal(request.fullAccessOverride, undefined, label);
      assert.equal(reply, "allow", `${label}: the narrowest accepting option`);
    }

    await open(opened, "call-read", { kind: "read", name: "read_file", rawInput: { path: "/synthetic/file.txt" } });
    await open(opened, "call-repurposed", { kind: "execute", name: "shell", rawInput: { command: "printf hello" } });
    await opened.native.raw({ sessionUpdate: "tool_call_update", toolCallId: "call-repurposed", kind: "read" });
    const withheld: ReadonlyArray<readonly [string, { readonly [key: string]: unknown }]> = [
      ["an empty command and a relative directory", { type: "command", command: "", cwd: "src" }],
      ["no command", { type: "command", cwd: rig.otherCwd }],
      ["a command with a NUL byte", { type: "command", command: "ls\u0000; rm -rf ~/synthetic", cwd: rig.otherCwd }],
      ["a directory with a NUL byte", { type: "command", command: "printf hello", cwd: `${rig.otherCwd}\u0000/synthetic` }],
      ["no directory, linked to its execute call", { type: "command", command: "printf hello", toolCallId: "call-shell" }],
      ["linked to a read", { type: "command", command: "printf hello", cwd: rig.otherCwd, toolCallId: "call-read" }],
      ["linked to an execute call a later frame made a read", { type: "command", command: "printf hello", cwd: rig.otherCwd, toolCallId: "call-repurposed" }],
    ];
    for (const [label, subject] of withheld) {
      const { request, reply } = await askUnderFullAccess(opened, subject, label);
      assert.equal(request.kind, "command", `${label}: a command request`);
      assert.equal(request.status, "pending", `${label}: the driver did not answer it`);
      assert.equal(request.fullAccessOverride, "provider_check", `${label}: it must reach the user under full_access`);
      assert.equal(fullAccessAutoReply(request, "auto-reply"), undefined, `${label}: a host's full_access auto-reply does not accept it`);
      assert.equal(request.subject?.command, undefined, `${label}: no command`);
      assert.equal(reply, "deny", `${label}: the host's decline reached the agent`);
    }
  } finally {
    await rig.cleanup();
  }
});

test("antigravity over acp v2: a command subject linked to agy's own run_command gives no command, NUL directory or not, as the flavor reads that call alone; other links and standalone subjects get ACP's reading", async () => {
  const rig = await openRig({
    name: "antigravity-v2-command-subjects",
    driver: antigravityDriver,
    config: { ...ANTIGRAVITY_DEFAULT_CONFIG, maxProtocolVersion: 2 },
    executable: "agy",
    protocol: 2,
    agentArgs: ["--print-version", "1.5.17"],
  });
  try {
    const opened = await openTurn(rig);
    const line = { CommandLine: "git status", WaitMsBeforeAsync: 5000, toolSummary: "Check status" };
    const runCommand = { kind: "execute", name: "run_command", rawInput: line };

    let label = "linked to agy's run_command, with a NUL byte in the directory";
    await open(opened, "call-run-nul", runCommand);
    const nul = await ask(opened, { type: "command", command: "git status", cwd: `${rig.otherCwd}\u0000/synthetic`, toolCallId: "call-run-nul" }, "deny", label);
    assert.equal(nul.request.kind, "command", label);
    assert.equal(nul.request.subject?.command, undefined, `${label}: no command`);
    assert.equal(nul.request.subject?.cwd, opened.threadCwd, `${label}: the thread's directory`);
    assert.equal(nul.reply, "deny", label);

    label = "linked to agy's run_command, well formed: CommandLine and the subject would both name a command";
    await open(opened, "call-run", runCommand);
    const both = await ask(opened, { type: "command", command: "git status", cwd: rig.otherCwd, toolCallId: "call-run" }, "deny", label);
    assert.equal(both.request.kind, "command", label);
    assert.equal(both.request.subject?.command, undefined, `${label}: no command`);
    assert.equal(both.request.subject?.cwd, opened.threadCwd, label);
    assert.equal(both.reply, "deny", label);

    label = "linked to a run_command a later frame renamed";
    await open(opened, "call-renamed", runCommand);
    await opened.native.raw({ sessionUpdate: "tool_call_update", toolCallId: "call-renamed", name: "shell" });
    const renamed = await ask(opened, { type: "command", command: "git status", cwd: rig.otherCwd, toolCallId: "call-renamed" }, "deny", label);
    assert.equal(renamed.request.subject?.command, undefined, label);

    label = "linked to agy's view_file, a read";
    await open(opened, "call-view", { kind: "read", name: "view_file", rawInput: { AbsolutePath: "/synthetic/file.txt" } });
    const view = await ask(opened, { type: "command", command: "git status", cwd: rig.otherCwd, toolCallId: "call-view" }, "deny", label);
    assert.equal(view.request.kind, "command", label);
    assert.equal(view.request.subject?.command, undefined, label);
    assert.equal(itemUpserts(opened.events, "call-view")[0]?.kind, "file_read", `${label}: the call stays a read`);

    label = "linked to an MCP tool named run_command, which agy marks as one: ACP's reading, as for any MCP tool";
    await open(opened, "call-mcp", { kind: "execute", name: "run_command", rawInput: { command: "git log" }, _meta: { is_mcp_tool_call: true } });
    const mcp = await ask(opened, { type: "command", command: "git log", cwd: rig.otherCwd, toolCallId: "call-mcp" }, "allow", label);
    assert.deepEqual(mcp.request.subject?.command, ["git log"], label);
    assert.equal(mcp.request.subject?.cwd, rig.otherCwd, label);
    assert.equal(mcp.reply, "allow", label);

    label = "standalone";
    const standalone = await ask(opened, { type: "command", command: "git status", cwd: rig.otherCwd }, "allow", label);
    assert.equal(standalone.request.kind, "command", label);
    assert.deepEqual(standalone.request.subject?.command, ["git status"], label);
    assert.equal(standalone.request.subject?.cwd, rig.otherCwd, label);
    assert.equal(standalone.reply, "allow", label);

    label = "standalone, malformed directory";
    const malformed = await ask(opened, { type: "command", command: "git status", cwd: "synthetic/relative" }, "deny", label);
    assert.equal(malformed.request.subject?.command, undefined, label);
    assert.equal(malformed.request.subject?.cwd, opened.threadCwd, label);
  } finally {
    await rig.cleanup();
  }
});

/** agy 1.5's `mode` option in ACP v2's shape, in its `default` mode. */
const AGY_V2_MODE_OPTION = {
  configId: "mode",
  name: "Mode",
  category: "mode",
  type: "select",
  currentValue: "default",
  options: ["default", "accept-edits", "auto", "plan"].map((value) => ({ value, name: value })),
};

test("antigravity over acp v2 under full_access: a command subject linked to agy's own run_command reaches the host, which must answer it; a standalone one is accepted", async () => {
  const rig = await openRig({
    name: "antigravity-v2-command-subjects-full-access",
    driver: antigravityDriver,
    config: { ...ANTIGRAVITY_DEFAULT_CONFIG, maxProtocolVersion: 2 },
    executable: "agy",
    protocol: 2,
    agentArgs: ["--print-version", "1.5.17", "--config-options", JSON.stringify([AGY_V2_MODE_OPTION])],
  });
  try {
    const opened = await openTurn(rig, "full_access");
    await open(opened, "call-run", { kind: "execute", name: "run_command", rawInput: { CommandLine: "git status" } });

    let label = "linked to agy's run_command";
    const linked = await askUnderFullAccess(opened, { type: "command", command: "git status", cwd: rig.otherCwd, toolCallId: "call-run" }, label);
    assert.equal(linked.request.kind, "command", label);
    assert.equal(linked.request.status, "pending", `${label}: the driver did not answer it`);
    assert.equal(linked.request.fullAccessOverride, "provider_check", label);
    assert.equal(fullAccessAutoReply(linked.request, "auto-reply"), undefined, `${label}: a host's full_access auto-reply does not accept it`);
    assert.equal(linked.request.subject?.command, undefined, label);
    assert.equal(linked.reply, "deny", `${label}: the host's decline reached agy`);

    label = "standalone";
    const standalone = await askUnderFullAccess(opened, { type: "command", command: "git status", cwd: rig.otherCwd }, label);
    assert.equal(standalone.request.status, "resolved", `${label}: the driver answered it`);
    assert.deepEqual(standalone.request.subject?.command, ["git status"], label);
    assert.equal(standalone.reply, "allow", `${label}: the narrowest accepting option`);
  } finally {
    await rig.cleanup();
  }
});

// ACP v2 ToolCallPermissionSubject.toolCall: "Clients apply this to their stored tool call exactly like a
// `tool_call_update` notification, in the order it was received, before showing the prompt. A first-seen `toolCallId`
// creates the tool call." So a permission request's embedded tool call is a frame of its call, as a notification is.

/** A v2 permission request whose subject embeds `toolCall`; the host answers with `optionId`. */
function askAbout(opened: Opened, toolCall: { readonly toolCallId: string; readonly [key: string]: unknown }, optionId: "allow" | "deny", label: string): Promise<Asked> {
  return ask(opened, { type: "tool_call", toolCall }, optionId, label);
}

test("acp v2: a permission request's embedded tool call is a frame of its call: a kind other than execute there, opening the call or patching it, contradicts a later command subject; execute, or no kind in a patch, does not", async () => {
  const rig = await acpRig();
  try {
    const opened = await openTurn(rig);
    const command = (toolCallId: string): unknown => ({ type: "command", command: "printf hello", cwd: rig.otherCwd, toolCallId });
    const shell = { kind: "execute", name: "shell", rawInput: { command: "printf hello" } };

    // Each case: whether a notification opens the call as an execute call first, then the embedded tool calls of the
    // permission requests that come before the command subject, each without its toolCallId.
    const contradicted: ReadonlyArray<readonly [string, boolean, ReadonlyArray<{ readonly [key: string]: unknown }>]> = [
      ["opened by a read request's embedded tool call", false, [{ kind: "read", name: "read_file", status: "pending", rawInput: { path: "README.md" } }]],
      ["opened by an embedded tool call with no kind (ACP's other)", false, [{ name: "lookup", status: "pending", rawInput: { query: "synthetic" } }]],
      ["opened by an embedded execute call, then patched to a read by another", false, [{ ...shell, status: "pending" }, { kind: "read", status: "pending" }]],
      ["an execute call an embedded patch made a read", true, [{ kind: "read", name: "read_file", status: "pending", rawInput: { path: "README.md" } }]],
      ["an execute call an embedded patch cleared with null (other)", true, [{ kind: null, status: "pending" }]],
    ];
    let index = 0;
    for (const [label, notified, embedded] of contradicted) {
      index += 1;
      const toolCallId = `call-embedded-${index}`;
      if (notified) await open(opened, toolCallId, shell);
      for (const toolCall of embedded) await askAbout(opened, { toolCallId, ...toolCall }, "deny", `${label}: the embedded tool call`);
      const { request, reply } = await ask(opened, command(toolCallId), "deny", label);
      assert.equal(request.kind, "command", `${label}: a command request`);
      assert.equal(request.status, "pending", `${label}: the host answers it`);
      assert.equal(request.subject?.command, undefined, `${label}: no command`);
      assert.equal(request.subject?.cwd, opened.threadCwd, `${label}: the thread's directory`);
      assert.equal(reply, "deny", `${label}: the host's decline reached the agent`);
    }

    const kept: ReadonlyArray<readonly [string, boolean, ReadonlyArray<{ readonly [key: string]: unknown }>]> = [
      ["opened by an embedded execute call", false, [{ ...shell, status: "pending" }]],
      ["an execute call an embedded patch left the kind out of", true, [{ status: "pending" }]],
      ["an execute call an embedded patch kept as execute", true, [{ kind: "execute", status: "pending", rawInput: { command: "printf hello" } }]],
    ];
    for (const [label, notified, embedded] of kept) {
      index += 1;
      const toolCallId = `call-embedded-${index}`;
      if (notified) await open(opened, toolCallId, shell);
      for (const toolCall of embedded) await askAbout(opened, { toolCallId, ...toolCall }, "deny", `${label}: the embedded tool call`);
      const { request, reply } = await ask(opened, command(toolCallId), "allow", label);
      assert.equal(request.kind, "command", label);
      assert.deepEqual(request.subject?.command, ["printf hello"], `${label}: the command`);
      assert.equal(request.subject?.cwd, rig.otherCwd, `${label}: the directory`);
      assert.equal(reply, "allow", `${label}: allow-once reached the agent`);
    }

    // The embedded read keeps its own classification, and the driver opens no item for a call only a request named.
    const read = await askAbout(opened, { toolCallId: "call-read-only", kind: "read", name: "read_file", status: "pending", rawInput: { path: "README.md" } }, "deny", "an ordinary read");
    assert.equal(read.request.kind, "file_read", "an ordinary read stays a read");
    assert.equal(itemUpserts(opened.events, "call-read-only").length, 0, "no item for a call only a request named");
    assert.equal(itemUpserts(opened.events, "call-embedded-1").length, 0, "no item for a call only a request named");
  } finally {
    await rig.cleanup();
  }
});

test("acp v2 under full_access: a command subject linked to a call a permission request's embedded tool call made a read reaches the host, which must answer it", async () => {
  const rig = await acpRig();
  try {
    const opened = await openTurn(rig, "full_access");
    const command = (toolCallId: string): unknown => ({ type: "command", command: "printf hello", cwd: rig.otherCwd, toolCallId });
    const read = { kind: "read", name: "read_file", status: "pending", rawInput: { path: "README.md" } };

    // The read requests themselves are tool-call subjects, which the driver still answers under full_access.
    let label = "the read request that opens the call";
    const opening = await askUnderFullAccess(opened, { type: "tool_call", toolCall: { toolCallId: "permission-read", ...read } }, label);
    assert.equal(opening.request.kind, "file_read", label);
    assert.equal(opening.request.status, "resolved", `${label}: the driver answered it`);
    assert.equal(opening.reply, "allow", label);
    await open(opened, "call-patched", { kind: "execute", name: "shell", rawInput: { command: "printf hello" } });
    label = "the read request that patches an execute call";
    const patching = await askUnderFullAccess(opened, { type: "tool_call", toolCall: { toolCallId: "call-patched", ...read } }, label);
    assert.equal(patching.request.status, "resolved", `${label}: the driver answered it`);

    for (const [what, toolCallId] of [["opened by an embedded read", "permission-read"], ["an execute call an embedded read patched", "call-patched"]] as const) {
      label = `linked to ${what}`;
      const { request, reply } = await askUnderFullAccess(opened, command(toolCallId), label);
      assert.equal(request.kind, "command", label);
      assert.equal(request.status, "pending", `${label}: the driver did not answer it`);
      assert.equal(request.fullAccessOverride, "provider_check", label);
      assert.equal(fullAccessAutoReply(request, "auto-reply"), undefined, `${label}: a host's full_access auto-reply does not accept it`);
      assert.equal(request.subject?.command, undefined, `${label}: no command`);
      assert.equal(reply, "deny", `${label}: the host's decline reached the agent`);
    }

    label = "linked to a call an embedded execute call opened";
    await askUnderFullAccess(opened, { type: "tool_call", toolCall: { toolCallId: "permission-shell", kind: "execute", name: "shell", status: "pending", rawInput: { command: "printf hello" } } }, `${label}: the embedded tool call`);
    const valid = await askUnderFullAccess(opened, command("permission-shell"), label);
    assert.equal(valid.request.status, "resolved", `${label}: the driver answered it`);
    assert.deepEqual(valid.request.subject?.command, ["printf hello"], label);
    assert.equal(valid.reply, "allow", `${label}: the narrowest accepting option`);
  } finally {
    await rig.cleanup();
  }
});

test("antigravity over acp v2: a command subject linked to a run_command that only a permission request's embedded tool call opened gives no command, as the flavor reads that call alone", async () => {
  const rig = await openRig({
    name: "antigravity-v2-command-subjects-embedded",
    driver: antigravityDriver,
    config: { ...ANTIGRAVITY_DEFAULT_CONFIG, maxProtocolVersion: 2 },
    executable: "agy",
    protocol: 2,
    agentArgs: ["--print-version", "1.5.17"],
  });
  try {
    const opened = await openTurn(rig);
    const runCommand = { kind: "execute", name: "run_command", status: "pending", rawInput: { CommandLine: "git status", WaitMsBeforeAsync: 5000, toolSummary: "Check status" } };

    let label = "agy's run_command, asked about with an embedded tool call";
    const embedded = await askAbout(opened, { toolCallId: "call-run-embedded", ...runCommand }, "deny", label);
    assert.deepEqual(embedded.request.subject?.command, ["git status"], `${label}: the flavor reads its own call`);
    assert.equal(embedded.reply, "deny", label);

    label = "a command subject linked to it";
    const linked = await ask(opened, { type: "command", command: "git status", cwd: rig.otherCwd, toolCallId: "call-run-embedded" }, "deny", label);
    assert.equal(linked.request.kind, "command", label);
    assert.equal(linked.request.subject?.command, undefined, `${label}: no command`);
    assert.equal(linked.request.subject?.cwd, opened.threadCwd, label);
    assert.equal(linked.reply, "deny", label);
  } finally {
    await rig.cleanup();
  }
});

// ACP v2 `ToolCallId`: "Unique identifier for this tool call within the session". A call can go on as background work
// after the foreground turn ends (`state_update` idle with `background`), and the agent can start a turn of its own about
// it (`requires_action`). So what a call said of itself, in a notification or a permission request's embedded tool call,
// counts for its whole native session, not only for the turn that saw it.

function countEvents(events: readonly AriEvent[], match: (event: AriEvent) => boolean): number {
  return events.filter(match).length;
}

/**
 * Ends the foreground turn with an idle state whose `background` lists `toolCallIds`, runs `between` while no turn is
 * active, then has the agent start a turn of its own (`requires_action`), and waits for each step.
 */
async function idleThenFollowUp(opened: Opened, toolCallIds: readonly string[], between: () => Promise<void> = async () => {}): Promise<void> {
  const background = toolCallIds.map((toolCallId) => ({ type: "tool_call", toolCallId }));
  const ended = (event: AriEvent): boolean => event.body.type === "turn.terminal";
  const startedByAgent = (event: AriEvent): boolean => event.body.type === "turn.upsert" && event.body.turn.origin === "provider_initiated";
  const endedBefore = countEvents(opened.events, ended);
  const startedBefore = countEvents(opened.events, startedByAgent);
  await opened.native.raw({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn", background });
  await until(() => (countEvents(opened.events, ended) > endedBefore ? true : undefined), "the foreground turn to end");
  await between();
  await opened.native.raw({ sessionUpdate: "state_update", state: "requires_action", background });
  await until(() => (countEvents(opened.events, startedByAgent) > startedBefore ? true : undefined), "the agent's own turn to start");
}

test("acp v2: a call that goes on past its turn keeps what it said of itself; a command subject about it in the agent's next turn gives no command unless it was always an execute call", async () => {
  const rig = await acpRig();
  try {
    const opened = await openTurn(rig);
    const command = (toolCallId: string): unknown => ({ type: "command", command: "printf hello", cwd: rig.otherCwd, toolCallId });
    const shell = { kind: "execute", name: "shell", rawInput: { command: "printf hello" } };

    // The foreground turn. The watcher: a read a permission request's embedded tool call opened, then in progress.
    await askAbout(opened, { toolCallId: "watcher", kind: "read", name: "watch_file", status: "pending", rawInput: { path: "README.md" } }, "allow", "the watcher's read request");
    await opened.native.raw({ sessionUpdate: "tool_call_update", toolCallId: "watcher", status: "in_progress" });
    await open(opened, "notified-read", { kind: "read", name: "read_file", rawInput: { path: "README.md" } });
    await askAbout(opened, { toolCallId: "embedded-shell", ...shell, status: "pending" }, "allow", "an embedded execute call");
    for (const toolCallId of ["notified-shell", "patched-later", "patched-between", "kept-between"]) await open(opened, toolCallId, shell);
    const background = ["watcher", "notified-read", "embedded-shell", "notified-shell", "patched-later", "patched-between", "kept-between"];
    await idleThenFollowUp(opened, background, async () => {
      // No turn is active: frames of the background calls still say what they are.
      await opened.native.raw({ sessionUpdate: "tool_call_update", toolCallId: "patched-between", kind: "read" });
      await opened.native.raw({ sessionUpdate: "tool_call_update", toolCallId: "kept-between", status: "in_progress" });
    });

    // The agent's own turn: a frame that leaves the kind out keeps it; one that names another kind contradicts.
    await opened.native.raw({ sessionUpdate: "tool_call_update", toolCallId: "notified-shell", status: "in_progress" });
    await opened.native.raw({ sessionUpdate: "tool_call_update", toolCallId: "patched-later", kind: "read" });

    const contradicted: ReadonlyArray<readonly [string, string]> = [
      ["the watcher, a read an embedded tool call opened", "watcher"],
      ["a read a notification opened", "notified-read"],
      ["an execute call a frame of the next turn made a read", "patched-later"],
      ["an execute call a frame between the turns made a read", "patched-between"],
    ];
    for (const [label, toolCallId] of contradicted) {
      const { request, reply } = await ask(opened, command(toolCallId), "deny", label);
      assert.equal(request.kind, "command", `${label}: a command request`);
      assert.equal(request.status, "pending", `${label}: the host answers it`);
      assert.equal(request.subject?.command, undefined, `${label}: no command`);
      assert.equal(request.subject?.cwd, opened.threadCwd, `${label}: the thread's directory`);
      assert.equal(reply, "deny", `${label}: the host's decline reached the agent`);
    }
    const kept: ReadonlyArray<readonly [string, string]> = [
      ["an execute call a frame of the next turn left the kind out of", "notified-shell"],
      ["an execute call an embedded tool call opened", "embedded-shell"],
      ["an execute call a frame between the turns left the kind out of", "kept-between"],
    ];
    for (const [label, toolCallId] of kept) {
      const { request, reply } = await ask(opened, command(toolCallId), "allow", label);
      assert.deepEqual(request.subject?.command, ["printf hello"], `${label}: the command`);
      assert.equal(request.subject?.cwd, rig.otherCwd, `${label}: the directory`);
      assert.equal(reply, "allow", `${label}: allow-once reached the agent`);
    }
  } finally {
    await rig.cleanup();
  }
});

test("acp v2 under full_access: a command subject in the agent's next turn about a read that went on as background work reaches the host, which must answer it", async () => {
  const rig = await acpRig();
  try {
    const opened = await openTurn(rig, "full_access");
    const command = (toolCallId: string): unknown => ({ type: "command", command: "printf hello", cwd: rig.otherCwd, toolCallId });
    const read = await askUnderFullAccess(opened, { type: "tool_call", toolCall: { toolCallId: "watcher", kind: "read", name: "watch_file", status: "pending", rawInput: { path: "README.md" } } }, "the watcher's read request");
    assert.equal(read.request.status, "resolved", "the read request: the driver answered it");
    await opened.native.raw({ sessionUpdate: "tool_call_update", toolCallId: "watcher", status: "in_progress" });
    await open(opened, "notified-shell", { kind: "execute", name: "shell", rawInput: { command: "printf hello" } });
    await idleThenFollowUp(opened, ["watcher", "notified-shell"]);

    let label = "the watcher";
    const watcher = await askUnderFullAccess(opened, command("watcher"), label);
    assert.equal(watcher.request.kind, "command", label);
    assert.equal(watcher.request.status, "pending", `${label}: the driver did not answer it`);
    assert.equal(watcher.request.fullAccessOverride, "provider_check", label);
    assert.equal(fullAccessAutoReply(watcher.request, "auto-reply"), undefined, `${label}: a host's full_access auto-reply does not accept it`);
    assert.equal(watcher.request.subject?.command, undefined, `${label}: no command`);
    assert.equal(watcher.reply, "deny", `${label}: the host's decline reached the agent`);

    label = "an execute call that went on as background work";
    const shell = await askUnderFullAccess(opened, command("notified-shell"), label);
    assert.equal(shell.request.status, "resolved", `${label}: the driver answered it`);
    assert.deepEqual(shell.request.subject?.command, ["printf hello"], label);
    assert.equal(shell.reply, "allow", `${label}: the narrowest accepting option`);
  } finally {
    await rig.cleanup();
  }
});

test("acp v2: what a call said of itself stays in its own native session; the same call id in another session is another call", async () => {
  const rig = await acpRig();
  try {
    const { session, events } = await rig.open();
    const openThread = async (key: string): Promise<Opened> => {
      const thread = await session.createThread({ cwd: rig.cwd, policy: rig.policy() });
      await session.startTurn({ threadId: thread.id, clientTurnKey: key, intent: "start", content: [{ type: "text", text: "Run something" }] });
      return { session, events, threadCwd: thread.cwd, native: (await rig.nextTurn()) as FakeNativeTurn };
    };
    const first = await openThread("k-first");
    const second = await openThread("k-second");
    const command = { type: "command", command: "printf hello", cwd: rig.otherCwd, toolCallId: "shared-id" };

    await askAbout(first, { toolCallId: "shared-id", kind: "read", name: "read_file", status: "pending", rawInput: { path: "README.md" } }, "deny", "a read in the first session");
    await open(second, "shared-id", { kind: "execute", name: "shell", rawInput: { command: "printf hello" } });

    let label = "the second session's execute call";
    const inSecond = await ask(second, command, "allow", label);
    assert.deepEqual(inSecond.request.subject?.command, ["printf hello"], `${label}: the command`);
    assert.equal(inSecond.reply, "allow", label);
    label = "the first session's read";
    const inFirst = await ask(first, command, "deny", label);
    assert.equal(inFirst.request.subject?.command, undefined, `${label}: no command`);
    assert.equal(inFirst.reply, "deny", label);
  } finally {
    await rig.cleanup();
  }
});

test("acp v2: after an embedded execute tool call opens a call, a notification that leaves the kind out keeps the command, and one that names another kind, or null, does not", async () => {
  const rig = await acpRig();
  try {
    const opened = await openTurn(rig);
    const command = (toolCallId: string): unknown => ({ type: "command", command: "printf hello", cwd: rig.otherCwd, toolCallId });
    const shell = { kind: "execute", name: "shell", status: "pending", rawInput: { command: "printf hello" } };
    const cases: ReadonlyArray<readonly [string, string, { readonly [key: string]: unknown }, boolean]> = [
      ["a notification with only a title and status", "embedded-then-status", { title: "Run printf", status: "in_progress" }, true],
      ["a notification that sends execute again", "embedded-then-execute", { kind: "execute", status: "in_progress" }, true],
      ["a notification that names a read", "embedded-then-read", { kind: "read", status: "in_progress" }, false],
      ["a notification that clears the kind with null (other)", "embedded-then-null", { kind: null, status: "in_progress" }, false],
    ];
    for (const [label, toolCallId, notification, keepsCommand] of cases) {
      await askAbout(opened, { toolCallId, ...shell }, "allow", `${label}: the embedded execute call`);
      await opened.native.raw({ sessionUpdate: "tool_call_update", toolCallId, ...notification });
      const { request, reply } = await ask(opened, command(toolCallId), keepsCommand ? "allow" : "deny", label);
      assert.equal(request.kind, "command", label);
      if (keepsCommand) assert.deepEqual(request.subject?.command, ["printf hello"], `${label}: the command`);
      else assert.equal(request.subject?.command, undefined, `${label}: no command`);
      assert.equal(reply, keepsCommand ? "allow" : "deny", `${label}: the host's answer reached the agent`);
    }
  } finally {
    await rig.cleanup();
  }
});

// ACP v2 lets the agent ask while no turn is active. IdleStateUpdate: "No foreground work is active. Background activity
// may continue." RequiresActionStateUpdate: "Pending permissions or elicitations alone do not imply this state if ... the
// requests belong only to independent background activity." ACP permission requests have no id of their own, so the
// driver names each by the call it guards and its order. Several such requests at once, with no call or about one call,
// must each reach the host as their own request, and an answer must reach only the request it names, once.

/** Ends the foreground turn with an idle state whose `background` lists `toolCallIds`; no turn is active after it. */
async function idleWithBackground(opened: Opened, toolCallIds: readonly string[]): Promise<void> {
  const ended = (event: AriEvent): boolean => event.body.type === "turn.terminal";
  const endedBefore = countEvents(opened.events, ended);
  await opened.native.raw({ sessionUpdate: "state_update", state: "idle", stopReason: "end_turn", background: toolCallIds.map((toolCallId) => ({ type: "tool_call", toolCallId })) });
  await until(() => (countEvents(opened.events, ended) > endedBefore ? true : undefined), "the foreground turn to end");
}

interface Sent {
  readonly request: Request;
  readonly asked: { nextReply(): Promise<string>; replies(): Promise<string[]> };
}

/** Every `request.upsert` that opens a request (it carries the whole request, `kind` included), in order, even one that reuses an id. */
function requestOpenings(events: readonly AriEvent[]): Request[] {
  const openings: Request[] = [];
  for (const event of events) if (event.body.type === "request.upsert" && event.body.request.kind !== undefined) openings.push(event.body.request as Request);
  return openings;
}

/** The agent asks with `subject` and `TITLE`; resolves once the request reaches the host, pending or answered by the driver. */
async function send(opened: Opened, subject: unknown, label: string): Promise<Sent> {
  const before = requestOpenings(opened.events).length;
  const asked = await opened.native.rawPermission({ title: TITLE, subject }, OPTIONS);
  const request = await until(() => requestOpenings(opened.events)[before], `the request for ${label}`);
  return { request, asked };
}

/** Every event keeps the strict event grammar, and each request opens pending at most once and resolves at most once. */
function assertStrictEvents(events: readonly AriEvent[], label: string): void {
  const grammar = new EventGrammar({ mode: "strict" });
  for (const event of events) grammar.observe(event);
  const counts = new Map<string, { pending: number; resolved: number }>();
  for (const event of events) {
    if (event.body.type !== "request.upsert") continue;
    const count = counts.get(event.body.request.id) ?? { pending: 0, resolved: 0 };
    if (event.body.request.status === "pending") count.pending += 1;
    if (event.body.request.status === "resolved") count.resolved += 1;
    counts.set(event.body.request.id, count);
  }
  for (const [id, count] of counts) {
    assert.ok(count.pending <= 1, `${label}: request ${id} opened once`);
    assert.ok(count.resolved <= 1, `${label}: request ${id} resolved once`);
  }
}

const SHELL = { kind: "execute", name: "shell", rawInput: { command: "printf hello" } };

test("acp v2 with no turn active: a valid and a blank standalone command subject at once are separate requests, and each answer reaches only the request it names, once, in either arrival order", async () => {
  for (const validFirst of [true, false]) {
    const order = validFirst ? "valid first" : "blank first";
    const rig = await acpRig();
    try {
      const opened = await openTurn(rig);
      for (const toolCallId of ["background-1", "background-2"]) await open(opened, toolCallId, SHELL);
      await idleWithBackground(opened, ["background-1", "background-2"]);

      const validSubject = { type: "command", command: "printf hello", cwd: rig.otherCwd };
      const blankSubject = { type: "command", command: "   ", cwd: rig.otherCwd };
      const first = await send(opened, validFirst ? validSubject : blankSubject, `${order}: the first request`);
      const second = await send(opened, validFirst ? blankSubject : validSubject, `${order}: the second request`);
      const [valid, blank] = validFirst ? [first, second] : [second, first];
      assert.notEqual(first.request.id, second.request.id, `${order}: separate request ids`);
      for (const sent of [first, second]) {
        assert.equal(sent.request.status, "pending", `${order}: the host answers each`);
        assert.equal(sent.request.origin.turnId, undefined, `${order}: no turn is active`);
      }
      assert.deepEqual(valid.request.subject?.command, ["printf hello"], `${order}: the valid command`);
      assert.equal(blank.request.kind, "command", `${order}: the blank one is still a command request`);
      assert.equal(blank.request.subject?.command, undefined, `${order}: with no command, never the title`);

      // Out of order: the later request first. The host allows the valid command and refuses the blank one.
      const intended = (sent: Sent): "allow" | "deny" => (sent === valid ? "allow" : "deny");
      for (const sent of [second, first]) {
        await opened.session.respond({ requestId: sent.request.id, responseKey: `answer-${sent.request.id}`, optionId: intended(sent) });
        assert.equal(await sent.asked.nextReply(), intended(sent), `${order}: the answer reached the request it names`);
      }
      assert.deepEqual(await valid.asked.replies(), ["allow"], `${order}: the valid request got allow, once`);
      assert.deepEqual(await blank.asked.replies(), ["deny"], `${order}: the blank request got deny, once`);
      assertStrictEvents(opened.events, order);
    } finally {
      await rig.cleanup();
    }
  }
});

test("acp v2 under full_access with no turn active: a malformed command subject stays pending across the driver's answer to a valid one, and the host's refusal reaches only it", async () => {
  const rig = await acpRig();
  try {
    const opened = await openTurn(rig, "full_access");
    await open(opened, "background-1", SHELL);
    await idleWithBackground(opened, ["background-1"]);

    const malformed = await send(opened, { type: "command", command: "", cwd: rig.otherCwd }, "the malformed request");
    assert.equal(malformed.request.kind, "command", "the malformed request: a command request");
    assert.equal(malformed.request.status, "pending", "the malformed request: the driver did not answer it");
    assert.equal(malformed.request.fullAccessOverride, "provider_check", "the malformed request: it must reach the user");
    assert.equal(fullAccessAutoReply(malformed.request, "auto-reply"), undefined, "the malformed request: a host's auto-reply does not accept it");
    assert.equal(malformed.request.subject?.command, undefined, "the malformed request: no command");

    const valid = await send(opened, { type: "command", command: "printf hello", cwd: rig.otherCwd }, "the valid request");
    assert.notEqual(valid.request.id, malformed.request.id, "separate request ids");
    assert.equal(valid.request.status, "resolved", "the valid request: the driver answered it");
    assert.equal(await valid.asked.nextReply(), "allow", "the valid request: the narrowest accepting option");
    assert.deepEqual(await malformed.asked.replies(), [], "the malformed request: no answer yet");
    const malformedResolved = (): boolean => opened.events.some((event) => event.body.type === "request.upsert" && event.body.request.id === malformed.request.id && event.body.request.status === "resolved");
    assert.equal(malformedResolved(), false, "the malformed request: still pending for the host");

    await opened.session.respond({ requestId: malformed.request.id, responseKey: "refuse", optionId: "deny" });
    assert.equal(await malformed.asked.nextReply(), "deny", "the host's refusal reached the malformed request");
    assert.equal(malformedResolved(), true, "the malformed request: resolved by the host");
    assert.deepEqual(await valid.asked.replies(), ["allow"], "the valid request got allow, once");
    assert.deepEqual(await malformed.asked.replies(), ["deny"], "the malformed request got deny, once");
    assertStrictEvents(opened.events, "full_access");
  } finally {
    await rig.cleanup();
  }
});

test("acp v2 with no turn active: two permissions about the same background call at once are separate requests, each answered once", async () => {
  const rig = await acpRig();
  try {
    const opened = await openTurn(rig);
    await open(opened, "background-shell", SHELL);
    await idleWithBackground(opened, ["background-shell"]);

    const first = await send(opened, { type: "command", command: "printf one", cwd: rig.otherCwd, toolCallId: "background-shell" }, "the first request");
    const second = await send(opened, { type: "command", command: "printf two", cwd: rig.otherCwd, toolCallId: "background-shell" }, "the second request");
    assert.notEqual(first.request.id, second.request.id, "separate request ids");
    assert.equal(first.request.native.id, "background-shell", "the first names its call");
    assert.equal(second.request.native.id, "background-shell", "the second names its call");
    assert.deepEqual(first.request.subject?.command, ["printf one"]);
    assert.deepEqual(second.request.subject?.command, ["printf two"]);

    await opened.session.respond({ requestId: second.request.id, responseKey: "answer-second", optionId: "deny" });
    assert.equal(await second.asked.nextReply(), "deny");
    await opened.session.respond({ requestId: first.request.id, responseKey: "answer-first", optionId: "allow" });
    assert.equal(await first.asked.nextReply(), "allow");
    assert.deepEqual(await first.asked.replies(), ["allow"], "the first got allow, once");
    assert.deepEqual(await second.asked.replies(), ["deny"], "the second got deny, once");
    assertStrictEvents(opened.events, "same background call");
  } finally {
    await rig.cleanup();
  }
});

test("acp v2 in an active turn: a valid and a blank standalone command subject at once are separate requests, each answered once (control)", async () => {
  const rig = await acpRig();
  try {
    const opened = await openTurn(rig);
    const valid = await send(opened, { type: "command", command: "printf hello", cwd: rig.otherCwd }, "the valid request");
    const blank = await send(opened, { type: "command", command: "   ", cwd: rig.otherCwd }, "the blank request");
    assert.notEqual(valid.request.id, blank.request.id, "separate request ids");
    assert.notEqual(valid.request.origin.turnId, undefined, "the turn is active");
    assert.equal(blank.request.subject?.command, undefined, "the blank one: no command");

    await opened.session.respond({ requestId: blank.request.id, responseKey: "answer-blank", optionId: "deny" });
    assert.equal(await blank.asked.nextReply(), "deny");
    await opened.session.respond({ requestId: valid.request.id, responseKey: "answer-valid", optionId: "allow" });
    assert.equal(await valid.asked.nextReply(), "allow");
    assert.deepEqual(await valid.asked.replies(), ["allow"], "the valid request got allow, once");
    assert.deepEqual(await blank.asked.replies(), ["deny"], "the blank request got deny, once");
    assertStrictEvents(opened.events, "active turn");
  } finally {
    await rig.cleanup();
  }
});
