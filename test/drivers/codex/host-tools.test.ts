// `hostTools.mcpServerFor` is optional. Codex asks the host for its tool
// server when it resumes a known thread. A host with no tools of its own
// leaves the member out, or answers `unsupported`; the resume still loads the
// thread, a turn runs on it, and Codex gets only the launch MCP servers. A
// host that offers a server still has it passed exactly as before, under the
// host's name.

import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import type { FakeHostOptions } from "../../../src/conformance/index.ts";
import { codexRig, policy } from "./rig.ts";
import type { CodexTestRig } from "./rig.ts";

let rig: CodexTestRig | undefined;
afterEach(async () => {
  await rig?.cleanup();
  rig = undefined;
});

const LAUNCH = { mcpServers: [{ name: "host-preview", transport: "http", url: "http://127.0.0.1:4555/mcp" }] };

/** Creates a thread with a turn in one session, then resumes it in a second session and runs a turn there. */
async function resumeAndRun(current: CodexTestRig): Promise<{ threadId: string; resumeConfig: unknown; turnServers: readonly string[] }> {
  const first = await current.open();
  const thread = await first.session.createThread({ cwd: current.cwd, policy: policy(current.cwd), launch: LAUNCH });
  const started = await first.session.startTurn({ threadId: thread.id, clientTurnKey: "first", intent: "start", content: [{ type: "text", text: "One." }] });
  await (await current.nextTurn()).complete();
  await first.until(() => first.bodies("turn.terminal").find((body) => body.turnId === (started as { turnId: string }).turnId), "the first turn to end");
  await first.session.close();

  const second = await current.open();
  const resumed = await second.session.resumeThread({ native: { handle: thread.handle! }, policy: policy(current.cwd), launch: LAUNCH });
  assert.equal(resumed.id, thread.id);
  const again = await second.session.startTurn({ threadId: thread.id, clientTurnKey: "second", intent: "start", content: [{ type: "text", text: "Two." }] });
  assert.equal(again.status, "accepted");
  const turn = await current.nextTurn();
  const turnServers = [...turn.settings.mcpServers].sort();
  await turn.complete();
  const terminal = await second.until(() => second.bodies("turn.terminal").find((body) => body.turnId === (again as { turnId: string }).turnId), "the resumed turn to end");
  assert.equal(terminal.status, "completed");
  return { threadId: thread.id, resumeConfig: current.requests("thread/resume").at(-1)!["config"], turnServers };
}

function askedFor(current: CodexTestRig): unknown[][] {
  return current.host.calls.filter((call) => call.operation === "hostTools.mcpServerFor").map((call) => [...call.args]);
}

describe("codex driver: a host with no tool server", () => {
  for (const hostToolServer of ["absent", "unsupported"] as const satisfies ReadonlyArray<FakeHostOptions["hostToolServer"]>) {
    test(`a host whose hostTools.mcpServerFor is ${hostToolServer}: a resume loads the thread, a turn completes, and Codex gets only the launch servers`, async () => {
      rig = await codexRig({ host: { hostToolServer } });
      const { threadId, resumeConfig, turnServers } = await resumeAndRun(rig);
      assert.deepEqual(resumeConfig, { "mcp_servers.host-preview": { url: "http://127.0.0.1:4555/mcp" } });
      assert.deepEqual(turnServers, ["host-preview"]);
      const notes = rig.host.diagnosticEntries.filter((entry) => /tool server/.test(entry.msg));
      if (hostToolServer === "absent") {
        assert.deepEqual(askedFor(rig), []);
        assert.deepEqual(notes, [], "skipping a member the host lacks is silent");
      } else {
        assert.deepEqual(askedFor(rig), [[threadId, { transport: "http" }]]);
        assert.deepEqual(notes.map((entry) => entry.level), ["info"]);
      }
    });
  }

  test("a host that offers a tool server: the resume passes it under the host's name beside the launch servers", async () => {
    rig = await codexRig({ host: { mcpServerName: (threadId) => `orchestrator-${threadId.slice(-6)}` } });
    const { threadId, resumeConfig, turnServers } = await resumeAndRun(rig);
    const hostName = `orchestrator-${threadId.slice(-6)}`;
    assert.deepEqual(askedFor(rig), [[threadId, { transport: "http" }]]);
    assert.deepEqual(resumeConfig, {
      "mcp_servers.host-preview": { url: "http://127.0.0.1:4555/mcp" },
      [`mcp_servers.${hostName}`]: { url: `http://127.0.0.1/ari-conformance/mcp/${encodeURIComponent(threadId)}` },
    });
    assert.deepEqual(turnServers, [hostName, "host-preview"].sort());
  });
});
