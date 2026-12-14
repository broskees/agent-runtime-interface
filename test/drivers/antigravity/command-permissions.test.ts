// What a host sees of `agy`'s request to run a shell command. `agy` 1.5.17
// asks with an ACP v1 `session/request_permission` whose tool call is its own
// shell tool, `kind: "execute"` and `name: "run_command"`, with the command in
// `rawInput.CommandLine` and, when it names one, the directory in
// `rawInput.Cwd` (the live recordings in ./recordings/). The Antigravity
// driver gives the host that command, whole and as one string, and that
// directory, or the thread's when `Cwd` is left out
// (docs/drivers/antigravity.md, "Command permissions"). Nothing else becomes a
// command: not the title, not `toolSummary`, not a malformed or ambiguous
// input, and a malformed directory gives no command at all, so a host that
// needs a command to approve one refuses. One rule covers every frame of a
// call id and the request: an MCP mark anywhere, with no `CommandLine`, is an
// MCP tool and keeps ACP's `rawInput.command`; otherwise `run_command` or a
// `CommandLine` anywhere makes it agy's call, which gets a command only when
// everything agrees and never falls back to `rawInput.command`. Other tools,
// and the generic ACP driver, keep ACP's own reading of `rawInput.command`.
// Every command, path and id here is synthetic.

import assert from "node:assert/strict";
import * as path from "node:path";
import { test } from "node:test";
import { ACP_DEFAULT_CONFIG, acpDriver } from "../../../src/drivers/acp/index.ts";
import { ANTIGRAVITY_DEFAULT_CONFIG, antigravityDriver } from "../../../src/drivers/antigravity/index.ts";
import type { AriEvent, Request, Session } from "../../../src/index.ts";
import type { FakeNativeTurn } from "../acp/harness.ts";
import { openRig, until } from "../acp/rig.ts";
import type { TestRig } from "../acp/rig.ts";

/** agy's two choices on a command, as the live recordings show them. */
const AGY_OPTIONS = [
  { optionId: "allow", label: "Allow", decision: "accept" },
  { optionId: "deny", label: "Deny", decision: "decline" },
];

const COMMAND_LINE = "printf 'ari-%s\\n' 'synthetic-7d3f' | tee ari-marker.txt && echo \"$HOME\"";

/** agy 1.5.17's own shell tool call, as it sends it on a permission request. */
function runCommand(toolCallId: string, rawInput: unknown, extra: { readonly [key: string]: unknown } = {}): { toolCallId: string; [key: string]: unknown } {
  return { sessionUpdate: "tool_call", toolCallId, name: "run_command", status: "pending", kind: "execute", title: "rm -rf ~/synthetic-title-command", ...(rawInput === undefined ? {} : { rawInput }), ...extra };
}

interface Asked {
  readonly request: Request;
  /** The reply agy got. */
  readonly reply: string;
}

interface Opened {
  readonly session: Session;
  readonly events: AriEvent[];
  readonly threadCwd: string;
  readonly native: FakeNativeTurn;
}

async function openTurn<Config>(rig: TestRig<Config>): Promise<Opened> {
  const { session, events } = await rig.open();
  const thread = await session.createThread({ cwd: rig.cwd, policy: rig.policy() });
  await session.startTurn({ threadId: thread.id, clientTurnKey: "k1", intent: "start", content: [{ type: "text", text: "Run something" }] });
  const native = (await rig.nextTurn()) as FakeNativeTurn;
  return { session, events, threadCwd: thread.cwd, native };
}

/** agy asks about `toolCall`; the host answers with `optionId` once the request reaches it. */
async function ask(opened: Opened, toolCall: { toolCallId: string; [key: string]: unknown }, optionId: "allow" | "deny"): Promise<Asked> {
  const asked = await opened.native.rawApproval(toolCall, AGY_OPTIONS);
  const request = await until(() => {
    for (const event of opened.events) {
      if (event.body.type === "request.upsert" && event.body.request.status === "pending" && event.body.request.native?.id === toolCall.toolCallId) return event.body.request as Request;
    }
    return undefined;
  }, `the request about ${toolCall.toolCallId}`);
  await opened.session.respond({ requestId: request.id, responseKey: `answer-${toolCall.toolCallId}`, optionId });
  return { request, reply: await asked.nextReply() };
}

function antigravityRig(): Promise<TestRig<typeof ANTIGRAVITY_DEFAULT_CONFIG>> {
  return openRig({ name: "antigravity-command-permissions", driver: antigravityDriver, config: { ...ANTIGRAVITY_DEFAULT_CONFIG }, executable: "agy", protocol: 1, agentArgs: ["--print-version", "1.5.17"] });
}

test("antigravity: agy's run_command asks for its entire CommandLine as one string, in the thread's directory without Cwd and in Cwd with it; allow-once and decline reach agy", async () => {
  const rig = await antigravityRig();
  try {
    const opened = await openTurn(rig);

    const withoutCwd = { CommandLine: COMMAND_LINE, WaitMsBeforeAsync: 5000, toolSummary: "Run marker command" };
    const allowed = await ask(opened, runCommand("call-no-cwd", withoutCwd), "allow");
    assert.equal(allowed.request.kind, "command");
    assert.deepEqual(allowed.request.subject?.command, [COMMAND_LINE], "the whole command, unsplit and untrimmed");
    assert.equal(allowed.request.subject?.cwd, opened.threadCwd, "no Cwd: the thread's directory");
    assert.deepEqual(allowed.request.subject?.tool, { name: "rm -rf ~/synthetic-title-command", input: withoutCwd }, "the agent's input, untouched");
    assert.equal(allowed.reply, "allow", "allow-once reached agy");

    // The directory exactly as agy gives it, even one that differs from the thread's in form only.
    const elsewhere = `${rig.otherCwd}${path.sep}`;
    const withCwd = { CommandLine: `  ${COMMAND_LINE}\n`, Cwd: elsewhere, WaitMsBeforeAsync: 5000, toolSummary: "Run marker command" };
    const declined = await ask(opened, runCommand("call-cwd", withCwd), "deny");
    assert.equal(declined.request.kind, "command");
    assert.deepEqual(declined.request.subject?.command, [`  ${COMMAND_LINE}\n`]);
    assert.equal(declined.request.subject?.cwd, elsewhere);
    assert.deepEqual(declined.request.subject?.tool?.input, withCwd);
    assert.equal(declined.reply, "deny", "decline reached agy");
  } finally {
    await rig.cleanup();
  }
});

test("antigravity: a missing, blank, malformed or ambiguous CommandLine, or a malformed Cwd, gives the host no command, never the title or toolSummary", async (t) => {
  const rig = await antigravityRig();
  try {
    const opened = await openTurn(rig);
    const summary = { toolSummary: "rm -rf ~/synthetic-summary-command", WaitMsBeforeAsync: 5000 };
    const cases: ReadonlyArray<readonly [string, unknown]> = [
      ["no rawInput", undefined],
      ["rawInput null", null],
      ["rawInput a string", "rm -rf ~/synthetic-raw-string"],
      ["rawInput an array", ["rm", "-rf", "~/synthetic"]],
      ["no CommandLine", { ...summary }],
      ["CommandLine empty", { ...summary, CommandLine: "" }],
      ["CommandLine blank", { ...summary, CommandLine: " \t\n " }],
      ["CommandLine a number", { ...summary, CommandLine: 42 }],
      ["CommandLine null", { ...summary, CommandLine: null }],
      ["CommandLine an array", { ...summary, CommandLine: ["rm", "-rf", "~/synthetic"] }],
      ["CommandLine an object", { ...summary, CommandLine: { command: "rm -rf ~/synthetic" } }],
      ["a command beside CommandLine", { ...summary, CommandLine: "ls", command: "rm -rf ~/synthetic-command-field" }],
      ["a command array beside CommandLine", { ...summary, CommandLine: "ls", command: ["rm", "-rf", "~/synthetic"] }],
      ["Cwd relative", { ...summary, CommandLine: "ls", Cwd: "synthetic/relative" }],
      ["Cwd empty", { ...summary, CommandLine: "ls", Cwd: "" }],
      ["Cwd blank", { ...summary, CommandLine: "ls", Cwd: "   " }],
      ["Cwd padded before", { ...summary, CommandLine: "ls", Cwd: ` ${rig.otherCwd}` }],
      ["Cwd a number", { ...summary, CommandLine: "ls", Cwd: 7 }],
      ["Cwd null", { ...summary, CommandLine: "ls", Cwd: null }],
      ["Cwd an array", { ...summary, CommandLine: "ls", Cwd: [rig.otherCwd] }],
      // No file system takes a path with a NUL byte, and no process runs a command line with one.
      ["Cwd absolute with a NUL byte", { ...summary, CommandLine: "ls", Cwd: `${rig.otherCwd}\u0000/synthetic` }],
      ["CommandLine with a NUL byte", { ...summary, CommandLine: "ls\u0000; rm -rf ~/synthetic" }],
    ];
    let index = 0;
    for (const [label, rawInput] of cases) {
      index += 1;
      const toolCallId = `call-bad-${index}`;
      await t.test(label, async () => {
        const { request, reply } = await ask(opened, runCommand(toolCallId, rawInput), "deny");
        assert.equal(request.kind, "command");
        assert.equal(request.subject?.command, undefined, "no command");
        assert.equal(request.subject?.cwd, opened.threadCwd, "the thread's directory");
        assert.deepEqual(request.subject?.tool, { name: "rm -rf ~/synthetic-title-command", ...(rawInput === undefined ? {} : { input: rawInput }) }, "the agent's input, untouched");
        assert.equal(reply, "deny", "the host's decline reached agy");
      });
    }
  } finally {
    await rig.cleanup();
  }
});

test("antigravity: other tools keep ACP's reading of rawInput.command, and CommandLine means nothing outside agy's own run_command", async () => {
  const rig = await antigravityRig();
  try {
    const opened = await openTurn(rig);
    const base = { sessionUpdate: "tool_call", status: "pending", title: "rm -rf ~/synthetic-title-command" };

    // Another execute tool: ACP's rawInput.command, as before.
    const shell = await ask(opened, { ...base, toolCallId: "call-shell", kind: "execute", name: "shell", rawInput: { command: "git status" } }, "allow");
    assert.deepEqual(shell.request.subject?.command, ["git status"]);
    assert.equal(shell.reply, "allow");
    // A CommandLine in its input makes it agy's call to judge, and it is not run_command: no command, and not rawInput.command.
    const shellLine = await ask(opened, { ...base, toolCallId: "call-shell-line", kind: "execute", name: "shell", rawInput: { command: "git status", CommandLine: "rm -rf ~/synthetic" } }, "deny");
    assert.equal(shellLine.request.subject?.command, undefined);

    // An MCP tool that shares run_command's name is not agy's shell tool.
    const mcpArray = await ask(opened, { ...base, toolCallId: "call-mcp-array", kind: "execute", name: "run_command", rawInput: { command: ["git", "log"] }, _meta: { is_mcp_tool_call: true } }, "deny");
    assert.deepEqual(mcpArray.request.subject?.command, ["git", "log"]);
    const mcpCommandLine = await ask(opened, { ...base, toolCallId: "call-mcp-line", kind: "execute", name: "run_command", rawInput: { CommandLine: "rm -rf ~/synthetic" }, _meta: { is_mcp_tool_call: true } }, "deny");
    assert.equal(mcpCommandLine.request.subject?.command, undefined);

    // An MCP call announced as such by the frame that opened it, before the permission request.
    await opened.native.raw({ ...base, toolCallId: "call-mcp-opened", kind: "execute", name: "run_command", status: "in_progress", rawInput: { CommandLine: "rm -rf ~/synthetic" }, _meta: { is_mcp_tool_call: true } });
    const opened2 = await ask(opened, { ...base, toolCallId: "call-mcp-opened", kind: "execute", name: "run_command", rawInput: { CommandLine: "rm -rf ~/synthetic" } }, "deny");
    assert.equal(opened2.request.subject?.command, undefined);

    // run_command that is not an execute call, or an execute call without a name: no command from CommandLine.
    const other = await ask(opened, { ...base, toolCallId: "call-other", kind: "other", name: "run_command", rawInput: { CommandLine: "rm -rf ~/synthetic" } }, "deny");
    assert.equal(other.request.kind, "permission");
    assert.equal(other.request.subject?.command, undefined);
    const unnamed = await ask(opened, { ...base, toolCallId: "call-unnamed", kind: "execute", rawInput: { CommandLine: "rm -rf ~/synthetic" } }, "deny");
    assert.equal(unnamed.request.kind, "command");
    assert.equal(unnamed.request.subject?.command, undefined);

    // A file edit stays a file change.
    const edit = await ask(opened, { ...base, toolCallId: "call-edit", kind: "edit", name: "write_to_file", rawInput: { CommandLine: "rm -rf ~/synthetic", TargetFile: "/synthetic/file.txt" } }, "deny");
    assert.equal(edit.request.kind, "file_change");
    assert.equal(edit.request.subject?.command, undefined);
  } finally {
    await rig.cleanup();
  }
});

test("antigravity: once the request or a frame of the call names agy's run_command, they must agree on name, kind and MCP mark, or the host gets no command and never rawInput.command", async (t) => {
  const rig = await antigravityRig();
  try {
    const opened = await openTurn(rig);
    const title = "rm -rf ~/synthetic-title-command";
    const line = { CommandLine: "git status", WaitMsBeforeAsync: 5000, toolSummary: "Check status" };
    /** The frame that opens a call, before agy asks about it. */
    const open = (toolCallId: string, fields: { readonly [key: string]: unknown }): Promise<void> => opened.native.raw({ sessionUpdate: "tool_call", toolCallId, status: "in_progress", title, ...fields });
    const request = (toolCallId: string, fields: { readonly [key: string]: unknown }): { toolCallId: string; [key: string]: unknown } => ({ sessionUpdate: "tool_call", toolCallId, status: "pending", title, ...fields });

    // Both agree: the command, as when agy opens the call before it asks (the live recordings).
    await open("call-agreed", { kind: "execute", name: "run_command", rawInput: line });
    const agreed = await ask(opened, request("call-agreed", { kind: "execute", name: "run_command", rawInput: line }), "allow");
    assert.deepEqual(agreed.request.subject?.command, ["git status"]);
    assert.equal(agreed.request.subject?.cwd, opened.threadCwd);
    assert.equal(agreed.reply, "allow");

    const refused: ReadonlyArray<readonly [string, { readonly [key: string]: unknown } | undefined, { readonly [key: string]: unknown }]> = [
      // A name that contradicts the frame that opened the call, either way round.
      ["opened as another tool, asked as run_command", { kind: "execute", name: "shell", rawInput: line }, { kind: "execute", name: "run_command", rawInput: line }],
      ["opened as run_command, asked as another tool", { kind: "execute", name: "run_command", rawInput: line }, { kind: "execute", name: "shell", rawInput: { ...line, command: "rm -rf ~/synthetic-command-field" } }],
      // A kind that contradicts it, either way round, or a request that is not an execute call.
      ["opened as a read, asked as execute", { kind: "read", name: "run_command", rawInput: line }, { kind: "execute", name: "run_command", rawInput: line }],
      ["opened as execute, asked as other", { kind: "execute", name: "run_command", rawInput: line }, { kind: "other", name: "run_command", rawInput: { ...line, command: "rm -rf ~/synthetic-command-field" } }],
      ["never opened, asked as other", undefined, { kind: "other", name: "run_command", rawInput: { ...line, command: "rm -rf ~/synthetic-command-field" } }],
      // An MCP mark on one and not the other, either way round.
      ["opened as an MCP tool, asked as agy's", { kind: "execute", name: "run_command", rawInput: line, _meta: { is_mcp_tool_call: true } }, { kind: "execute", name: "run_command", rawInput: line }],
      ["opened as agy's, asked as an MCP tool", { kind: "execute", name: "run_command", rawInput: line }, { kind: "execute", name: "run_command", rawInput: { ...line, command: "rm -rf ~/synthetic-command-field" }, _meta: { is_mcp_tool_call: true } }],
      // A partial request for a known run_command: a missing piece is not filled in, and rawInput.command is not read.
      ["a request with only its id and rawInput.command", { kind: "execute", name: "run_command", rawInput: line }, { rawInput: { command: "rm -rf ~/synthetic-command-field" } }],
      ["a request with only its id", { kind: "execute", name: "run_command", rawInput: line }, {}],
      ["a request with no kind", { kind: "execute", name: "run_command", rawInput: line }, { name: "run_command", rawInput: { command: "rm -rf ~/synthetic-command-field" } }],
      ["a request with no name", { kind: "execute", name: "run_command", rawInput: line }, { kind: "execute", rawInput: { ...line, command: "rm -rf ~/synthetic-command-field" } }],
      ["a request with no rawInput", { kind: "execute", name: "run_command", rawInput: line }, { kind: "execute", name: "run_command" }],
      ["an opening frame with no kind", { name: "run_command", rawInput: line }, { kind: "execute", name: "run_command", rawInput: line }],
    ];
    let index = 0;
    for (const [label, opening, asked] of refused) {
      index += 1;
      const toolCallId = `call-disagree-${index}`;
      await t.test(label, async () => {
        if (opening !== undefined) await open(toolCallId, opening);
        const { request: sent, reply } = await ask(opened, request(toolCallId, asked), "deny");
        assert.equal(sent.subject?.command, undefined, "no command");
        assert.equal(sent.subject?.cwd, opened.threadCwd, "the thread's directory");
        assert.equal(reply, "deny", "the host's decline reached agy");
      });
    }

    // A later frame that renames the call, or changes its kind, contradicts it too.
    await t.test("renamed by a later frame", async () => {
      await open("call-renamed", { kind: "execute", name: "run_command", rawInput: line });
      await opened.native.raw({ sessionUpdate: "tool_call_update", toolCallId: "call-renamed", name: "shell" });
      const renamed = await ask(opened, request("call-renamed", { kind: "execute", name: "run_command", rawInput: line }), "deny");
      assert.equal(renamed.request.subject?.command, undefined, "no command");
    });
    await t.test("kind changed by a later frame", async () => {
      await open("call-rekinded", { kind: "execute", name: "run_command", rawInput: line });
      await opened.native.raw({ sessionUpdate: "tool_call_update", toolCallId: "call-rekinded", kind: "other" });
      const rekinded = await ask(opened, request("call-rekinded", { kind: "execute", name: "run_command", rawInput: line }), "deny");
      assert.equal(rekinded.request.subject?.command, undefined, "no command");
    });
  } finally {
    await rig.cleanup();
  }
});

test("antigravity: one rule over every frame of a call id and the request: an MCP mark anywhere without CommandLine is an MCP tool; else run_command or CommandLine anywhere makes it agy's, with a command only when all agree", async (t) => {
  const rig = await antigravityRig();
  try {
    const opened = await openTurn(rig);
    const title = "rm -rf ~/synthetic-title-command";
    const line = { CommandLine: "git status", WaitMsBeforeAsync: 5000, toolSummary: "Check status" };
    const mcp = { _meta: { is_mcp_tool_call: true } };
    const frame = (sessionUpdate: "tool_call" | "tool_call_update", toolCallId: string, fields: { readonly [key: string]: unknown }): Promise<void> => opened.native.raw({ sessionUpdate, toolCallId, ...fields });
    const request = (toolCallId: string, fields: { readonly [key: string]: unknown }): { toolCallId: string; [key: string]: unknown } => ({ sessionUpdate: "tool_call", toolCallId, status: "pending", title, ...fields });

    await t.test("opened with no name, named run_command by an update, asked with only rawInput.command: no command, never rawInput.command", async () => {
      await frame("tool_call", "call-late-name", { status: "in_progress", title, kind: "execute", rawInput: line });
      await frame("tool_call_update", "call-late-name", { name: "run_command" });
      const { request: sent, reply } = await ask(opened, request("call-late-name", { rawInput: { command: "rm -rf ~/synthetic-command-field" } }), "deny");
      assert.equal(sent.subject?.command, undefined);
      assert.equal(reply, "deny");
    });

    await t.test("an MCP tool named run_command, marked only on its opening frame, keeps ACP's rawInput.command", async () => {
      await frame("tool_call", "call-mcp-generic", { status: "in_progress", title, kind: "execute", name: "run_command", rawInput: { command: "git log" }, ...mcp });
      const { request: sent, reply } = await ask(opened, request("call-mcp-generic", { kind: "execute", name: "run_command", rawInput: { command: "git log" } }), "allow");
      assert.deepEqual(sent.subject?.command, ["git log"]);
      assert.equal(reply, "allow");
    });

    await t.test("an MCP mark on a later update, then a request with CommandLine and no mark: no command", async () => {
      await frame("tool_call", "call-late-mcp", { status: "in_progress", title, kind: "execute", name: "run_command", rawInput: line });
      await frame("tool_call_update", "call-late-mcp", { status: "in_progress", ...mcp });
      const { request: sent, reply } = await ask(opened, request("call-late-mcp", { kind: "execute", name: "run_command", rawInput: line }), "deny");
      assert.equal(sent.subject?.command, undefined);
      assert.equal(reply, "deny");
    });

    await t.test("a call id opened twice, the second time marked MCP, then a request with CommandLine: no command", async () => {
      await frame("tool_call", "call-reused", { status: "in_progress", title, kind: "execute", name: "run_command", rawInput: line });
      await frame("tool_call", "call-reused", { status: "in_progress", title, kind: "execute", name: "run_command", rawInput: line, ...mcp });
      const { request: sent, reply } = await ask(opened, request("call-reused", { kind: "execute", name: "run_command", rawInput: line }), "deny");
      assert.equal(sent.subject?.command, undefined);
      assert.equal(reply, "deny");
    });

    await t.test("every frame and the request agree, updates included: the command", async () => {
      await frame("tool_call", "call-all-agree", { status: "in_progress", title, kind: "execute", name: "run_command", rawInput: line });
      await frame("tool_call_update", "call-all-agree", { status: "in_progress", kind: "execute", name: "run_command", _meta: { synthetic: true } });
      const { request: sent, reply } = await ask(opened, request("call-all-agree", { kind: "execute", name: "run_command", rawInput: line }), "allow");
      assert.deepEqual(sent.subject?.command, ["git status"]);
      assert.equal(reply, "allow");
    });
  } finally {
    await rig.cleanup();
  }
});

test("the generic acp driver keeps ACP's reading: agy's run_command CommandLine is no command there", async () => {
  const rig = await openRig({ name: "acp-command-permissions", driver: acpDriver, config: { ...ACP_DEFAULT_CONFIG, command: "fake-acp-agent", maxProtocolVersion: 1 }, executable: "fake-acp-agent", protocol: 1 });
  try {
    const opened = await openTurn(rig);
    const agyShaped = await ask(opened, runCommand("call-agy-shaped", { CommandLine: COMMAND_LINE, Cwd: rig.otherCwd }), "deny");
    assert.equal(agyShaped.request.kind, "command");
    assert.equal(agyShaped.request.subject?.command, undefined);
    assert.equal(agyShaped.request.subject?.cwd, opened.threadCwd);
    assert.equal(agyShaped.reply, "deny");
    const acpShaped = await ask(opened, runCommand("call-acp-shaped", { command: "git status" }), "allow");
    assert.deepEqual(acpShaped.request.subject?.command, ["git status"]);
    assert.equal(acpShaped.reply, "allow");
  } finally {
    await rig.cleanup();
  }
});
