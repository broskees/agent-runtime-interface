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
// needs a command to approve one refuses. Other tools, and the generic ACP
// driver, keep ACP's own reading of `rawInput.command`. Every command, path
// and id here is synthetic.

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

test("antigravity: a missing, blank, malformed or ambiguous CommandLine, or a malformed Cwd, gives the host no command, never the title or toolSummary", async () => {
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
    ];
    let index = 0;
    for (const [label, rawInput] of cases) {
      index += 1;
      const { request, reply } = await ask(opened, runCommand(`call-bad-${index}`, rawInput), "deny");
      assert.equal(request.kind, "command", label);
      assert.equal(request.subject?.command, undefined, `${label}: no command`);
      assert.equal(request.subject?.cwd, opened.threadCwd, `${label}: the thread's directory`);
      assert.deepEqual(request.subject?.tool, { name: "rm -rf ~/synthetic-title-command", ...(rawInput === undefined ? {} : { input: rawInput }) }, `${label}: the agent's input, untouched`);
      assert.equal(reply, "deny", `${label}: the host's decline reached agy`);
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
    const shell = await ask(opened, { ...base, toolCallId: "call-shell", kind: "execute", name: "shell", rawInput: { command: "git status", CommandLine: "rm -rf ~/synthetic" } }, "allow");
    assert.deepEqual(shell.request.subject?.command, ["git status"]);
    assert.equal(shell.reply, "allow");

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
