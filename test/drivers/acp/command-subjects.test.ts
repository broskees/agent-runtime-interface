// What a host sees of an ACP v2 `session/request_permission` whose subject is
// a command: `{ type: "command", command, cwd, toolCallId? }`, ACP v2's
// `CommandPermissionSubject` (vendor-schemas/acp/schema-v2.0.0-beta.3), with
// `command` a string and `cwd` an absolute path, both required, and the tool
// call it belongs to when the agent knows one. Such a request is a command
// request, whatever its subject holds. The host gets the subject's command,
// whole and exactly as sent, and its directory, only when both are well
// formed: a command that is a string, not blank, with no NUL byte, and a
// directory that is an absolute path with no NUL byte. A subject linked to a
// call the session saw also needs that call to be a command execution, and
// not a call a flavor reads itself (Antigravity's own `run_command`). Anything
// else reaches the host with no command and the thread's directory, so a host
// that needs a command to approve one refuses; the title never becomes a
// command, and the linked call stays what it was. The host still answers every
// such request: none is accepted for it.
// Every command, path and id here is synthetic.

import assert from "node:assert/strict";
import * as path from "node:path";
import { test } from "node:test";
import { ACP_DEFAULT_CONFIG, acpDriver } from "../../../src/drivers/acp/index.ts";
import { ANTIGRAVITY_DEFAULT_CONFIG, antigravityDriver } from "../../../src/drivers/antigravity/index.ts";
import type { AriEvent, Item, Request, Session } from "../../../src/index.ts";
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

async function openTurn<Config>(rig: TestRig<Config>): Promise<Opened> {
  const { session, events } = await rig.open();
  const thread = await session.createThread({ cwd: rig.cwd, policy: rig.policy() });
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
