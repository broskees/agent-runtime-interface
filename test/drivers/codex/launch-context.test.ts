// No host prompts and host-chosen names: the driver writes no instructions of
// its own into Codex's frames, the host's instructions reach Codex only
// through the channel the driver declares, host tool servers appear only
// under the names the host chose, and nothing of the launch context is ever
// written to a file.

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, test } from "node:test";
import { isAriError, LaunchMcpServerSchema } from "../../../src/index.ts";
import { codexRig, policy } from "./rig.ts";
import type { CodexTestRig, OpenedCodexSession } from "./rig.ts";

let rig: CodexTestRig | undefined;
afterEach(async () => {
  await rig?.cleanup();
  rig = undefined;
});

/** Every `to_codex` request the fake took, as one JSON text per frame. */
function sentTexts(current: CodexTestRig): string[] {
  return current.world.requests.map((request) => JSON.stringify({ method: request.method, params: request.params }));
}

/** Codex cannot resume or fork a new thread until its first turn creates a rollout. */
async function finishFirstTurn(current: CodexTestRig, opened: OpenedCodexSession, threadId: string): Promise<void> {
  await opened.session.startTurn({ threadId, clientTurnKey: "one", intent: "start", content: [{ type: "text", text: "One." }] });
  await (await current.nextTurn()).complete();
  await opened.until(() => (opened.session.canRelease() ? true : undefined), "the turn to end");
}

async function retainedApproval(current: CodexTestRig) {
  const opened = await current.open();
  const server = { name: "fake-tools", transport: "stdio", command: "local-tools" };
  const launch = { mcpServers: [{ ...server, autoApproveTools: true }] };
  const thread = await opened.session.createThread({ cwd: current.cwd, policy: policy(current.cwd), launch });
  await finishFirstTurn(current, opened, thread.id);
  const appServer = current.world.requests.find((request) => request.method === "thread/start")!.server;
  appServer.retainOnUnsubscribe.add(thread.native.id!);
  await opened.session.unloadThread!(thread.id);
  const revoked = { native: { handle: thread.handle! }, launch: { mcpServers: [{ ...server, autoApproveTools: false }] } };
  return { ...opened, thread, revoked };
}

function walk(directory: string): string[] {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });
}

const MARKERS = {
  appendSystem: "MARKER-APPEND-SYSTEM-7f3a",
  developerPrompt: "MARKER-DEVELOPER-PROMPT-91c2",
  contextSystem: "MARKER-CONTEXT-SYSTEM-4be1",
  contextDeveloper: "MARKER-CONTEXT-DEVELOPER-0d77",
  turnDeveloper: "MARKER-TURN-DEVELOPER-62aa",
  synthetic: "MARKER-SYNTHETIC-c815",
};

describe("no host prompts and host-chosen names", () => {
  test("with no LaunchContext and no context, thread and turn frames carry no instruction text the driver wrote", async () => {
    rig = await codexRig();
    const first = await rig.open();
    const thread = await first.session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd) });
    const started = await first.session.startTurn({ threadId: thread.id, clientTurnKey: "t-1", intent: "start", content: [{ type: "text", text: "Hello." }] });
    await (await rig.nextTurn()).complete();
    await first.until(() => first.bodies("turn.terminal").find((body) => body.turnId === (started as { turnId: string }).turnId), "the turn to end");
    await first.session.close();
    const second = await rig.open();
    await second.session.resumeThread({ native: { handle: thread.handle! }, policy: policy(rig.cwd) });

    const start = rig.requests("thread/start").at(-1)!;
    assert.deepEqual(Object.keys(start).sort(), ["approvalPolicy", "approvalsReviewer", "cwd", "sandbox"]);
    const turn = rig.requests("turn/start").at(-1)!;
    assert.deepEqual(turn["input"], [{ type: "text", text: "Hello.", text_elements: [] }]);
    assert.equal(turn["additionalContext"], undefined);
    const resume = rig.requests("thread/resume").at(-1)!;
    for (const params of [start, turn, resume]) {
      for (const key of ["baseInstructions", "developerInstructions", "personality", "additionalContext"]) assert.equal(params[key], undefined, `${key} in ${JSON.stringify(params)}`);
    }
    // The resume config holds only the host's tool server, which the host named.
    assert.deepEqual(Object.keys(resume["config"] as object), [`mcp_servers.host-tools-${thread.id}`]);
  });

  test("a new thread gets the host's tools from launch.mcpServers at creation, and the host's per-thread server from its first resume, with no archive round trip", async () => {
    rig = await codexRig({ host: { mcpServerName: (threadId) => `orchestrator-${threadId.slice(-6)}` } });
    const first = await rig.open();
    const launch = { mcpServers: [{ name: "host-preview", transport: "http", url: "http://127.0.0.1:4555/mcp" }] };
    const thread = await first.session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd), launch });
    const hostName = `orchestrator-${thread.id.slice(-6)}`;
    // Codex names the thread only in thread/start's answer, so no per-thread server can be asked for before it.
    assert.deepEqual(rig.host.calls.filter((call) => call.operation === "hostTools.mcpServerFor"), []);
    assert.deepEqual(rig.requests("thread/start").at(-1)!["config"], { "mcp_servers.host-preview": { url: "http://127.0.0.1:4555/mcp" } });
    const started = await first.session.startTurn({ threadId: thread.id, clientTurnKey: "first", intent: "start", content: [{ type: "text", text: "Use the tools." }] });
    const turn = await rig.nextTurn();
    assert.deepEqual(turn.settings.mcpServers, ["host-preview"], "the first turn has the launch servers");
    await turn.complete();
    await first.until(() => first.bodies("turn.terminal").find((body) => body.turnId === (started as { turnId: string }).turnId), "the first turn to end");
    // No archive, unarchive or resume ran before the first turn: they would make Codex run its SessionStart hooks as "resume", not "startup".
    const methods = rig.world.requests.filter((request) => (request.params as { threadId?: string }).threadId === thread.native.id).map((request) => request.method);
    assert.equal(methods[0], "turn/start", `the first request naming the new thread is its first turn, not ${methods[0]}`);
    assert.deepEqual(methods.filter((method) => ["thread/archive", "thread/unarchive", "thread/resume"].includes(method)), []);
    await first.session.close();

    const second = await rig.open();
    await second.session.resumeThread({ native: { handle: thread.handle! }, policy: policy(rig.cwd), launch });
    assert.deepEqual(rig.host.calls.filter((call) => call.operation === "hostTools.mcpServerFor").map((call) => call.args), [[thread.id, { transport: "http" }]]);
    const resumedTurn = await second.session.startTurn({ threadId: thread.id, clientTurnKey: "second", intent: "start", content: [{ type: "text", text: "Again." }] });
    const again = await rig.nextTurn();
    assert.deepEqual([...again.settings.mcpServers].sort(), [hostName, "host-preview"].sort(), "after a resume the thread has the host's per-thread server too");
    await again.complete();
    await second.until(() => second.bodies("turn.terminal").find((body) => body.turnId === (resumedTurn as { turnId: string }).turnId), "the resumed turn to end");
  });

  test("the replacement thread after a failed resume keeps that resume's launch context", async () => {
    rig = await codexRig();
    const first = await rig.open();
    const thread = await first.session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd) });
    await first.session.close();
    rig.world.lock(thread.native.id!);
    const second = await rig.open();
    const launch = { appendSystemPrompt: [MARKERS.appendSystem], mcpServers: [{ name: "host-preview", transport: "http", url: "http://127.0.0.1:4555/mcp" }] };
    const replacement = await second.session.resumeThread({ native: { handle: thread.handle! }, policy: policy(rig.cwd), launch });
    assert.notEqual(replacement.native.id, thread.native.id);
    await second.until(() => second.bodies("session.replaced")[0], "session.replaced");
    const start = rig.requests("thread/start").at(-1)!;
    assert.match(String(start["developerInstructions"]), new RegExp(MARKERS.appendSystem));
    assert.deepEqual(Object.keys(start["config"] as object), ["mcp_servers.host-preview"]);
    const started = await second.session.startTurn({ threadId: replacement.id, clientTurnKey: "after", intent: "start", content: [{ type: "text", text: "Go on." }] });
    const turn = await rig.nextTurn();
    assert.equal(turn.nativeThreadId, replacement.native.id);
    assert.deepEqual(turn.settings.mcpServers, ["host-preview"]);
    assert.equal(rig.requests("thread/archive").length, 0);
    await turn.complete();
    await second.until(() => second.bodies("turn.terminal").find((body) => body.turnId === (started as { turnId: string }).turnId), "the turn to end");
  });

  test("a fork gets the source's launch MCP servers in thread/fork, with no archive round trip", async () => {
    rig = await codexRig();
    const opened = await rig.open();
    const launch = { mcpServers: [{ name: "host-preview", transport: "http", url: "http://127.0.0.1:4555/mcp" }] };
    const thread = await opened.session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd), launch });
    const started = await opened.session.startTurn({ threadId: thread.id, clientTurnKey: "one", intent: "start", content: [{ type: "text", text: "One." }] });
    await (await rig.nextTurn()).complete();
    await opened.until(() => opened.bodies("turn.terminal").find((body) => body.turnId === (started as { turnId: string }).turnId), "the turn to end");
    const fork = await opened.session.forkThread!({ threadId: thread.id, at: { type: "latest" } });
    assert.deepEqual(rig.requests("thread/fork").at(-1)!["config"], { "mcp_servers.host-preview": { url: "http://127.0.0.1:4555/mcp" } });
    assert.deepEqual(rig.host.calls.filter((call) => call.operation === "hostTools.mcpServerFor"), [], "the fork's id comes from Codex's answer, too late for a per-thread server");
    const forkStarted = await opened.session.startTurn({ threadId: fork.id, clientTurnKey: "fork", intent: "start", content: [{ type: "text", text: "On the fork." }] });
    const turn = await rig.nextTurn();
    assert.equal(turn.nativeThreadId, fork.native.id);
    assert.deepEqual(turn.settings.mcpServers, ["host-preview"]);
    assert.deepEqual(rig.requests("thread/archive"), []);
    await turn.complete();
    await opened.until(() => opened.bodies("turn.terminal").find((body) => body.turnId === (forkStarted as { turnId: string }).turnId), "the fork's turn to end");
  });

  test("launch.appendSystemPrompt and context markers reach Codex through the developer channel the driver lists", async () => {
    rig = await codexRig();
    const opened = await rig.open();
    assert.deepEqual(opened.session.capabilities().context.instructionChannels, ["developer"]);
    const thread = await opened.session.createThread({
      cwd: rig.cwd,
      policy: policy(rig.cwd),
      launch: { appendSystemPrompt: [MARKERS.appendSystem], developerPrompt: [MARKERS.developerPrompt] },
      context: { system: MARKERS.contextSystem, developer: MARKERS.contextDeveloper },
    });
    const instructions = String(rig.requests("thread/start").at(-1)!["developerInstructions"]);
    for (const marker of [MARKERS.appendSystem, MARKERS.developerPrompt, MARKERS.contextSystem, MARKERS.contextDeveloper]) assert.ok(instructions.includes(marker), `${marker} missing from developerInstructions`);

    await opened.session.startTurn({
      threadId: thread.id,
      clientTurnKey: "c-1",
      intent: "start",
      content: [{ type: "text", text: "Go." }],
      context: { developer: MARKERS.turnDeveloper, synthetic: [{ key: "file:README.md", text: MARKERS.synthetic }] },
    });
    const turn = rig.requests("turn/start").at(-1)!;
    assert.deepEqual(turn["additionalContext"], {
      "host.instructions": { kind: "application", value: MARKERS.turnDeveloper },
      "file:README.md": { kind: "untrusted", name: "file:README.md", value: MARKERS.synthetic },
    });
    await (await rig.nextTurn()).complete();
    // A fork keeps the thread's launch instructions; so does a resume that passes them again.
    await opened.until(() => (opened.session.canRelease() ? true : undefined), "the turn to end");
    await opened.session.forkThread!({ threadId: thread.id, at: { type: "latest" } });
    assert.ok(String(rig.requests("thread/fork").at(-1)!["developerInstructions"]).includes(MARKERS.appendSystem));
  });

  test("host tool MCP servers appear only under the names the host chose", async () => {
    rig = await codexRig({ host: { mcpServerName: (threadId) => `orchestrator-${threadId.slice(-6)}` } });
    const first = await rig.open();
    const launch = { mcpServers: [{ name: "host-preview", transport: "http", url: "http://127.0.0.1:4555/mcp", headers: { Authorization: "Bearer t" } }] };
    const thread = await first.session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd), launch });
    assert.deepEqual(rig.requests("thread/start").at(-1)!["config"], { "mcp_servers.host-preview": { url: "http://127.0.0.1:4555/mcp", http_headers: { Authorization: "Bearer t" } } });
    await first.session.close();

    const second = await rig.open();
    await second.session.resumeThread({ native: { handle: thread.handle! }, policy: policy(rig.cwd), launch });
    const asked = rig.host.calls.filter((call) => call.operation === "hostTools.mcpServerFor");
    assert.deepEqual(asked.at(-1)!.args, [thread.id, { transport: "http" }]);
    const hostName = `orchestrator-${thread.id.slice(-6)}`;
    assert.deepEqual(Object.keys(rig.requests("thread/resume").at(-1)!["config"] as object).sort(), [`mcp_servers.${hostName}`, "mcp_servers.host-preview"].sort());

    // No other MCP server name appears in anything the driver sent.
    const names = new Set(sentTexts(rig).flatMap((text) => [...text.matchAll(/mcp_servers\.([^"]+)"/g)].map((match) => match[1]!)));
    assert.deepEqual([...names].sort(), [hostName, "host-preview"].sort());
    await assert.rejects(second.session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd), launch: { mcpServers: [{ name: "old", transport: "sse", url: "http://127.0.0.1:1/sse" }] } }), (error) => isAriError(error, "unsupported"));
  });

  test("a launch server's toolTimeoutMs reaches Codex as that server's tool_timeout_sec, and a server without one keeps Codex's default", async () => {
    rig = await codexRig();
    const opened = await rig.open();
    const launch = {
      mcpServers: [
        { name: "slow-tools", transport: "http", url: "http://127.0.0.1:4555/mcp", toolTimeoutMs: 1_500_500 },
        { name: "local-tools", transport: "stdio", command: "local-tools", toolTimeoutMs: 90_000 },
        { name: "plain-tools", transport: "http", url: "http://127.0.0.1:4556/mcp" },
      ],
    };
    await opened.session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd), launch });
    assert.deepEqual(rig.requests("thread/start").at(-1)!["config"], {
      "mcp_servers.slow-tools": { url: "http://127.0.0.1:4555/mcp", tool_timeout_sec: 1500.5 },
      "mcp_servers.local-tools": { command: "local-tools", tool_timeout_sec: 90 },
      "mcp_servers.plain-tools": { url: "http://127.0.0.1:4556/mcp" },
    });
  });

  test("only boolean true opts a launch server into Codex tool approval, without changing the thread policy", async () => {
    rig = await codexRig();
    const opened = await rig.open();
    const local = { name: "local", transport: "stdio", command: "local-tools", args: ["serve"], toolTimeoutMs: 90_000 };
    const remote = { name: "remote", transport: "http", url: "https://example.org/mcp", headers: { "X-Team": "blue" }, toolTimeoutMs: 1500 };
    // An untyped caller can bypass schema validation. A truthy string must not grant approval.
    const malformed = { ...local, name: "malformed", autoApproveTools: "true" };
    const launch = {
      mcpServers: [
        { ...local, autoApproveTools: true },
        { ...remote, autoApproveTools: true },
        { name: "plain", transport: "stdio", command: "plain-tools" },
        { name: "off", transport: "http", url: "https://example.org/off", autoApproveTools: false },
        malformed as typeof local,
      ],
    };
    await opened.session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd, "read_only"), launch });
    assert.deepEqual(rig.requests("thread/start").at(-1), {
      cwd: rig.cwd, approvalPolicy: "on-request", approvalsReviewer: "user", sandbox: "read-only",
      config: {
        "mcp_servers.local": { command: local.command, args: local.args, tool_timeout_sec: 90, default_tools_approval_mode: "approve" },
        "mcp_servers.remote": { url: remote.url, http_headers: remote.headers, tool_timeout_sec: 1.5, default_tools_approval_mode: "approve" },
        "mcp_servers.plain": { command: "plain-tools" },
        "mcp_servers.off": { url: "https://example.org/off" },
        "mcp_servers.malformed": { command: local.command, args: local.args, tool_timeout_sec: 90 },
      },
    });
    assert.equal(LaunchMcpServerSchema.is(malformed), false);
    for (const server of launch.mcpServers.slice(0, -1)) assert.ok(LaunchMcpServerSchema.is(server));
  });

  test("a fork takes the timeout and instructions from the source's latest cold resume, not its initial launch", async () => {
    rig = await codexRig({ host: { hostToolServer: "absent" } });
    const opened = await rig.open();
    const server = { name: "local", transport: "stdio", command: "local-tools" };
    const thread = await opened.session.createThread({
      cwd: rig.cwd, policy: policy(rig.cwd),
      launch: { developerPrompt: ["Initial instructions."], mcpServers: [{ ...server, toolTimeoutMs: 90_000 }] },
    });
    await opened.session.startTurn({ threadId: thread.id, clientTurnKey: "one", intent: "start", content: [{ type: "text", text: "One." }] });
    await (await rig.nextTurn()).complete();
    await opened.until(() => (opened.session.canRelease() ? true : undefined), "the turn to end");
    await opened.session.unloadThread!(thread.id);
    await opened.session.resumeThread({
      native: { handle: thread.handle! },
      launch: { developerPrompt: ["Current instructions."], mcpServers: [{ ...server, toolTimeoutMs: 15_000 }] },
    });
    await opened.session.forkThread!({ threadId: thread.id, at: { type: "latest" } });
    for (const method of ["thread/resume", "thread/fork"]) {
      const frame: Record<string, unknown> = rig.requests(method).at(-1)!;
      assert.deepEqual({ config: frame["config"], instructions: frame["developerInstructions"] }, {
        config: { "mcp_servers.local": { command: server.command, tool_timeout_sec: 15 } },
        instructions: "Current instructions.",
      }, method);
    }
  });

  test("a fork inherits the source launch; resuming with approval off restores the provider default for later forks", async () => {
    rig = await codexRig({ host: { mcpServerName: () => "per-thread" } });
    const opened = await rig.open();
    const server = { name: "local", transport: "stdio", command: "local-tools" };
    const launch = { mcpServers: [{ ...server, autoApproveTools: true }] };
    const thread = await opened.session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd), launch });
    await opened.session.startTurn({ threadId: thread.id, clientTurnKey: "one", intent: "start", content: [{ type: "text", text: "One." }] });
    await (await rig.nextTurn()).complete();
    await opened.until(() => (opened.session.canRelease() ? true : undefined), "the turn to end");
    const native = { handle: thread.handle! };
    const defaults = { mcpServers: [{ ...server, autoApproveTools: false }] };
    await assert.rejects(opened.session.resumeThread({ native, launch: defaults }), (error) => isAriError(error, "invalid_state"));
    await opened.session.unloadThread!(thread.id);
    await opened.session.resumeThread({ native, launch });
    const approved = { command: server.command, default_tools_approval_mode: "approve" };
    const resumed = rig.requests("thread/resume").at(-1)!["config"] as Record<string, object>;
    assert.deepEqual(resumed["mcp_servers.local"], approved);
    assert.ok(!("default_tools_approval_mode" in resumed["mcp_servers.per-thread"]!));
    await opened.session.forkThread!({ threadId: thread.id, at: { type: "latest" } });
    assert.deepEqual(rig.requests("thread/fork").at(-1)!["config"], { "mcp_servers.local": approved });

    await opened.session.unloadThread!(thread.id);
    await opened.session.resumeThread({ native, launch: defaults });
    const restored = rig.requests("thread/resume").at(-1)!["config"] as Record<string, object>;
    assert.deepEqual(restored["mcp_servers.local"], { command: server.command });
    await opened.session.forkThread!({ threadId: thread.id, at: { type: "latest" } });
    assert.deepEqual(rig.requests("thread/fork").at(-1)!["config"], { "mcp_servers.local": { command: server.command } });
  });

  test("editing the original launch cannot revoke approval on a loaded thread or change a fork", async () => {
    rig = await codexRig({ host: { hostToolServer: "absent" } });
    const opened = await rig.open();
    const server = { name: "local", transport: "stdio", command: "local-tools", autoApproveTools: true };
    const launch = { mcpServers: [server] };
    const thread = await opened.session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd), launch });
    await finishFirstTurn(rig, opened, thread.id);

    server.autoApproveTools = false;
    const native = { handle: thread.handle! };
    await assert.rejects(opened.session.resumeThread({ native, launch }), (error) => isAriError(error, "invalid_state"));
    await opened.session.forkThread!({ threadId: thread.id, at: { type: "latest" } });
    assert.deepEqual(rig.requests("thread/fork").at(-1)!["config"], {
      "mcp_servers.local": { command: server.command, default_tools_approval_mode: "approve" },
    });
  });

  test("create and resume snapshot launch inputs before yielding to the caller", async () => {
    rig = await codexRig({ host: { hostToolServer: "absent" } });
    const opened = await rig.open();
    const server = { name: "local", transport: "stdio", command: "local-tools", autoApproveTools: false };
    const launch = { mcpServers: [server] };
    const creating = opened.session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd), launch });
    server.autoApproveTools = true;
    const thread = await creating;
    const expected = { "mcp_servers.local": { command: server.command } };
    assert.deepEqual(rig.requests("thread/start").at(-1)!["config"], expected);
    await finishFirstTurn(rig, opened, thread.id);
    await opened.session.unloadThread!(thread.id);
    server.autoApproveTools = false;
    const resuming = opened.session.resumeThread({ native: { handle: thread.handle! }, launch });
    server.autoApproveTools = true;
    await resuming;
    assert.deepEqual(rig.requests("thread/resume").at(-1)!["config"], expected);
  });

  test("editing a cold resume's launch cannot grant approval to a fork or a reload", async () => {
    rig = await codexRig({ host: { hostToolServer: "absent" } });
    const opened = await rig.open();
    const thread = await opened.session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd) });
    await finishFirstTurn(rig, opened, thread.id);
    await opened.session.unloadThread!(thread.id);
    const native = { handle: thread.handle! };
    const server = { name: "remote", transport: "http", url: "https://example.org/mcp", headers: { "X-Team": "blue" }, autoApproveTools: false };
    const launch = { mcpServers: [server] };
    await opened.session.resumeThread({ native, launch });
    server.autoApproveTools = true;
    server.headers["X-Team"] = "red";
    const original = { "mcp_servers.remote": { url: server.url, http_headers: { "X-Team": "blue" } } };
    await opened.session.forkThread!({ threadId: thread.id, at: { type: "latest" } });
    assert.deepEqual(rig.requests("thread/fork").at(-1)!["config"], original);
    await assert.rejects(opened.session.resumeThread({ native, launch }), (error) => isAriError(error, "invalid_state"));
    await opened.session.release();
    await opened.session.resumeThread({ native });
    assert.deepEqual(rig.requests("thread/resume").at(-1)!["config"], original);
  });

  test("two conflicting resumes cannot both claim the same cold runtime", async () => {
    rig = await codexRig({ host: { hostToolServer: "absent" } });
    const opened = await rig.open();
    const thread = await opened.session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd) });
    await finishFirstTurn(rig, opened, thread.id);
    await opened.session.unloadThread!(thread.id);
    const native = { handle: thread.handle! };
    const server = { name: "local", transport: "stdio", command: "local-tools" };
    const first = opened.session.resumeThread({ native, launch: { mcpServers: [{ ...server, autoApproveTools: true }] } });
    await assert.rejects(opened.session.resumeThread({ native, launch: { mcpServers: [server] } }), (error) => isAriError(error, "invalid_state"));
    await first;
    await opened.session.forkThread!({ threadId: thread.id, at: { type: "latest" } });
    assert.deepEqual(rig.requests("thread/fork").at(-1)!["config"], rig.world.storedThread(thread.native.id!)!.launches.at(-1)!["config"]);
  });

  test("a retained runtime cannot confirm revocation; a cold retry applies it without losing the thread", async () => {
    rig = await codexRig({ host: { hostToolServer: "absent" } });
    const opened = await rig.open();
    const server = { name: "local", transport: "stdio", command: "local-tools" };
    const launch = { mcpServers: [{ ...server, autoApproveTools: true }] };
    const thread = await opened.session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd), launch });
    await finishFirstTurn(rig, opened, thread.id);
    const appServer = rig.world.requests.find((request) => request.method === "thread/start")!.server;
    appServer.retainOnUnsubscribe.add(thread.native.id!);
    const native = { handle: thread.handle! };
    // The session cannot discard the process to force a cold load while another thread is working.
    const sibling = await opened.session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd) });
    await opened.session.startTurn({ threadId: sibling.id, clientTurnKey: "sibling", intent: "start", content: [{ type: "text", text: "Keep working." }] });
    const working = await rig.nextTurn();
    // Rejoining with the same launch needs no change to the live runtime.
    await opened.session.unloadThread!(thread.id);
    assert.equal((await opened.session.resumeThread({ native, launch })).id, thread.id);
    await opened.session.unloadThread!(thread.id);
    const revoked = { native, launch: { mcpServers: [{ ...server, autoApproveTools: false }] } };
    await assert.rejects(opened.session.resumeThread(revoked), (error) => isAriError(error, "invalid_state"));
    await assert.rejects(opened.session.resumeThread({ native, launch: { mcpServers: [] } }), (error) => isAriError(error, "invalid_state"));
    assert.deepEqual(rig.world.storedThread(thread.native.id!)!.launches.at(-1)!["config"], {
      "mcp_servers.local": { command: server.command, default_tools_approval_mode: "approve" },
    });
    await assert.rejects(opened.session.startTurn({ threadId: thread.id, clientTurnKey: "unsafe", intent: "start", content: [{ type: "text", text: "Not yet." }] }),
      (error) => isAriError(error, "invalid_state"));
    await assert.rejects(opened.session.forkThread!({ threadId: thread.id, at: { type: "latest" } }), (error) => isAriError(error, "invalid_state"));
    await working.complete();
    await opened.until(() => (opened.session.canRelease() ? true : undefined), "the sibling turn to end");
    await opened.session.release();
    assert.equal((await opened.session.resumeThread(revoked)).id, thread.id);
    const expected = { "mcp_servers.local": { command: server.command } };
    assert.deepEqual(rig.world.storedThread(thread.native.id!)!.launches.at(-1)!["config"], expected);
    await opened.session.forkThread!({ threadId: thread.id, at: { type: "latest" } });
    assert.deepEqual(rig.requests("thread/fork").at(-1)!["config"], expected);
    assert.deepEqual(opened.bodies("session.replaced"), []);
  });

  test("alternate Codex UUID spellings cannot bypass a retained runtime or replace its launch through history", async () => {
    rig = await codexRig({ host: { hostToolServer: "absent" } });
    const { session, thread, revoked } = await retainedApproval(rig);
    const id = thread.native.id!;
    for (const alias of [id.toUpperCase(), id.replaceAll("-", ""), `{${id}}`, `urn:uuid:${id}`]) {
      for (const native of [{ handle: alias }, { id: alias, strength: "strong" as const }]) {
        await assert.rejects(session.resumeThread({ ...revoked, native }), (error) => isAriError(error, "invalid_state"));
        const history = await session.resumeThread({ ...revoked, native, purpose: "history" });
        assert.equal(history.id, thread.id);
        assert.equal(history.status, "unloaded");
      }
    }
    assert.equal(rig.requests("thread/resume").length, 0);
    assert.equal((await session.readSnapshot!(thread.id)).turns.length, 1);
    await session.release();
    const resumed = await session.resumeThread({ ...revoked, native: { handle: id.toUpperCase() } });
    assert.equal(resumed.id, thread.id);
    assert.equal(resumed.handle, id);
    assert.deepEqual(rig.world.storedThread(id)!.launches.at(-1)!["config"], { "mcp_servers.fake-tools": { command: "local-tools" } });
    await assert.rejects(session.resumeThread({ native: { handle: `{${id}}` }, launch: { mcpServers: [] } }), (error) => isAriError(error, "invalid_state"));
    assert.equal(rig.requests("thread/resume").length, 1, "the loaded thread rejects another launch before sending a resume");
  });

  test("a non-UUID handle reaches Codex unchanged", async () => {
    rig = await codexRig({ host: { hostToolServer: "absent" } });
    const { session } = await rig.open();
    const handle = "Mixed-Case-Handle";
    await assert.rejects(session.resumeThread({ native: { handle } }), (error) => isAriError(error, "invalid_state"));
    assert.equal(rig.requests("thread/resume").at(-1)!["threadId"], handle);
  });

  test("a history-only source stays readable and forkable without loading its runtime", async () => {
    rig = await codexRig();
    const first = await rig.open();
    const thread = await first.session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd) });
    await finishFirstTurn(rig, first, thread.id);
    await first.session.close();
    const { session } = await rig.open();
    const history = await session.resumeThread({ native: { handle: thread.handle! }, purpose: "history" });
    assert.equal((await session.readSnapshot!(history.id)).turns.length, 1);
    await session.ext!("codex.readState", "read", { threadId: history.id });
    const fork = await session.forkThread!({ threadId: history.id, at: { type: "latest" } });
    assert.notEqual(fork.id, history.id);
    assert.equal(rig.world.inspect(thread.native.id!)!.loaded, false);
    assert.deepEqual(rig.requests("thread/resume"), []);
  });

  test("a refused resume leaves the thread readable but cannot start a goal or review", async () => {
    rig = await codexRig({ host: { hostToolServer: "absent" } });
    const { session, thread, revoked } = await retainedApproval(rig);
    await assert.rejects(session.resumeThread(revoked), (error) => isAriError(error, "invalid_state"));
    assert.equal((await session.readSnapshot!(thread.id)).turns.length, 1);
    await assert.rejects(session.ext!("ari.goal", "set", { threadId: thread.id, objective: "Keep working." }), (error) => isAriError(error, "invalid_state"));
    await assert.rejects(session.ext!("codex.review", "start", { threadId: thread.id, target: { type: "uncommittedChanges" } }), (error) => isAriError(error, "invalid_state"));
    assert.deepEqual(rig.requests("thread/goal/set"), []);
    assert.deepEqual(rig.requests("review/start"), []);
  });

  test("a refused resume blocks MCP calls until a successful interactive retry", async () => {
    rig = await codexRig({ host: { hostToolServer: "absent" } });
    const { session, thread, revoked } = await retainedApproval(rig);
    await assert.rejects(session.resumeThread(revoked), (error) => isAriError(error, "invalid_state"));
    const call = () => session.mcpApps!.callTool(thread.id, "fake-tools", "echo", { text: "hello" });
    await assert.rejects(call(), (error) => isAriError(error, "invalid_state"));
    assert.deepEqual(rig.requests("mcpServer/tool/call"), []);
    await session.release();
    await session.resumeThread(revoked);
    assert.equal((await call()).isError, false);
    assert.equal(rig.requests("mcpServer/tool/call").length, 1);
  });

  test("after a refused resume, observing a retained terminal exit clears the release veto without reloading", async () => {
    rig = await codexRig({ host: { hostToolServer: "absent" } });
    const { session, until, bodies } = await rig.open();
    const server = { name: "fake-tools", transport: "stdio", command: "local-tools" };
    const launch = { mcpServers: [{ ...server, autoApproveTools: true }] };
    const thread = await session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd), launch });
    await session.startTurn({ threadId: thread.id, clientTurnKey: "terminal", intent: "start", content: [{ type: "text", text: "Start a task." }] });
    const turn = await rig.nextTurn();
    await turn.startBackgroundTask!({ title: "watch" });
    await turn.complete();
    await until(() => bodies("turn.terminal")[0], "the turn to end");
    const tasks = session.backgroundTasks!;
    const [running] = await tasks.list(thread.id);
    assert.equal(running?.status, "running");
    rig.world.requests.find((request) => request.method === "thread/start")!.server.retainOnUnsubscribe.add(thread.native.id!);
    await session.unloadThread!(thread.id);
    const revoked = { native: { handle: thread.handle! }, launch: { mcpServers: [server] } };
    await assert.rejects(session.resumeThread(revoked), (error) => isAriError(error, "invalid_state"));
    assert.deepEqual(await tasks.list(thread.id), [running]);
    assert.equal(session.canRelease(), false);
    await assert.rejects(session.release(), (error) => isAriError(error, "invalid_state"));

    // The process exits on its own, not through backgroundTasks.stop.
    rig.world.storedThread(thread.native.id!)!.terminals[0]!.running = false;
    assert.deepEqual(await tasks.await({ threadId: thread.id, taskIds: [running!.id], awaited: true }), { matched: [] });
    assert.equal(session.canRelease(), true);
    assert.deepEqual(await tasks.list(thread.id), []);
    await assert.rejects(session.mcpApps!.callTool(thread.id, server.name, "echo", {}), (error) => isAriError(error, "invalid_state"));
    assert.deepEqual(rig.requests("mcpServer/tool/call"), []);
    assert.deepEqual(rig.requests("thread/resume"), []);
    await session.release();
    assert.equal((await session.resumeThread(revoked)).id, thread.id);
    assert.deepEqual(rig.world.storedThread(thread.native.id!)!.launches.at(-1)!["config"], { "mcp_servers.fake-tools": { command: server.command } });
  });

  test("a retained grant cannot silently follow changed headers, a new endpoint or a same-name host override", async () => {
    let hostName = "per-thread";
    rig = await codexRig({ host: { mcpServerName: () => hostName } });
    const opened = await rig.open();
    const remote = { name: "remote", transport: "http", url: "https://example.org/mcp", headers: { "X-Team": "blue" }, autoApproveTools: true };
    const launch = { mcpServers: [remote] };
    const thread = await opened.session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd), launch });
    await finishFirstTurn(rig, opened, thread.id);
    const native = { handle: thread.handle! };
    await opened.session.unloadThread!(thread.id);
    await opened.session.resumeThread({ native, launch });
    const appServer = rig.world.requests.find((request) => request.method === "thread/resume")!.server;
    appServer.retainOnUnsubscribe.add(thread.native.id!);
    const sibling = await opened.session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd) });
    await opened.session.startTurn({ threadId: sibling.id, clientTurnKey: "sibling", intent: "start", content: [{ type: "text", text: "Keep working." }] });
    const working = await rig.nextTurn();
    await opened.session.unloadThread!(thread.id);
    for (const changed of [{ ...remote, headers: { "X-Team": "red" } }, { ...remote, url: "https://example.org/other" }]) {
      await assert.rejects(opened.session.resumeThread({ native, launch: { mcpServers: [changed] } }), (error) => isAriError(error, "invalid_state"));
    }
    // The host server now replaces the approved launch entry, even though the caller's launch is unchanged.
    hostName = remote.name;
    await assert.rejects(opened.session.resumeThread({ native, launch }), (error) => isAriError(error, "invalid_state"));
    await working.complete();
    await opened.until(() => (opened.session.canRelease() ? true : undefined), "the sibling turn to end");
    await opened.session.release();
    await opened.session.resumeThread({ native, launch });
    const applied = rig.world.storedThread(thread.native.id!)!.launches.at(-1)!["config"];
    assert.deepEqual(applied, { "mcp_servers.remote": { url: `http://127.0.0.1/ari-conformance/mcp/${encodeURIComponent(thread.id)}` } });
  });

  test("opting in does not answer a server's form or approve verification", async () => {
    rig = await codexRig();
    const opened = await rig.open();
    const launch = { mcpServers: [{ name: "local", transport: "stdio", command: "local-tools", autoApproveTools: true }] };
    const thread = await opened.session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd), launch });
    await opened.session.startTurn({ threadId: thread.id, clientTurnKey: "form", intent: "start", content: [{ type: "text", text: "Choose a branch." }] });
    const turn = await rig.nextTurn();
    const server = rig.world.requests.find((request) => request.method === "turn/start")!.server;
    const result = server.request("mcpServer/elicitation/request", {
      threadId: turn.nativeThreadId, turnId: turn.nativeTurnId, serverName: "local", mode: "form", message: "Which branch?",
      requestedSchema: { type: "object", properties: { branch: { type: "string" } }, required: ["branch"] },
    });
    const request = await opened.until(() => opened.bodies("request.upsert").find((body) => body.request.status === "pending")?.request, "the MCP form");
    assert.equal(request.questions?.[0]?.id, "branch");
    await opened.session.respond({ requestId: request.id, responseKey: "answer", answers: { branch: { text: "main" } } });
    assert.deepEqual(await result, { action: "accept", content: { branch: "main" } });

    // An unsupported challenge can be declined immediately or left for the host to decline.
    let answered = false;
    const verification = server.request("mcpServer/elicitation/request", {
      threadId: turn.nativeThreadId, turnId: turn.nativeTurnId, serverName: "local", mode: "openai/userVerification",
      challenge: "proof", title: "Verify", description: "Verify identity",
    }).then((reply) => {
      answered = true;
      return reply;
    });
    const challenge = await opened.until(() => answered ? true as const : opened.bodies("request.upsert").find(
      (body) => body.request.id !== request.id && body.request.status === "pending",
    )?.request, "verification handling");
    if (challenge !== true) await opened.session.respond({ requestId: challenge.id, responseKey: "deny", optionId: "decline" });
    assert.deepEqual(await verification, { action: "decline" });
    await turn.complete();
  });

  test("LaunchContext values are never written to a file under Codex's config directories or the instance's paths", async () => {
    rig = await codexRig();
    const home = path.join(rig.root, "home");
    const codexHome = path.join(home, ".codex");
    fs.mkdirSync(codexHome, { recursive: true });
    fs.writeFileSync(path.join(codexHome, "config.toml"), 'model = "fake-large"\n');
    const before = fs.readFileSync(path.join(codexHome, "config.toml"), "utf8");
    const opened = await rig.open();
    const launch = {
      appendSystemPrompt: [MARKERS.appendSystem],
      developerPrompt: [MARKERS.developerPrompt],
      mcpServers: [{ name: "host-tools", transport: "stdio", command: "host-tools", args: [MARKERS.synthetic] }],
    };
    const thread = await opened.session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd), launch, context: { developer: MARKERS.contextDeveloper } });
    await opened.session.startTurn({ threadId: thread.id, clientTurnKey: "f-1", intent: "start", content: [{ type: "text", text: "Go." }], context: { developer: MARKERS.turnDeveloper } });
    await (await rig.nextTurn()).complete();
    await opened.session.close();
    const again = await rig.open();
    await again.session.resumeThread({ native: { handle: thread.handle! }, policy: policy(rig.cwd), launch });
    await again.session.close();
    // The markers did reach Codex, in frames only.
    assert.ok(sentTexts(rig).some((text) => text.includes(MARKERS.appendSystem)));
    const spawnedHome = rig.host.spawns.find((spawn) => spawn.args?.[0] === "app-server")!.environment["HOME"];
    assert.equal(spawnedHome, home, "the app-server ran with the temporary HOME");

    const files = [...walk(home), ...walk(rig.host.paths.stateDir), ...walk(rig.host.paths.cacheDir), ...walk(rig.host.paths.tmpDir)];
    for (const file of files) {
      const text = fs.readFileSync(file, "utf8");
      for (const marker of Object.values(MARKERS)) assert.ok(!text.includes(marker), `${file} holds ${marker}`);
    }
    assert.equal(fs.readFileSync(path.join(codexHome, "config.toml"), "utf8"), before);
  });
});
