// `hostTools.mcpServerFor` is optional. A host with no tools of its own leaves
// it out, or answers `unsupported`; the thread starts, a turn runs, and Pi's
// bridge registers only the launch MCP servers (and nothing at all when there
// are none). A host that offers a server still has it registered exactly as
// before, under the host's name, over HTTP, with `alwaysLoad` as direct
// exposure.

import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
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

const LAUNCH_SERVER = { name: "acme-docs", transport: "stdio", command: "docs-mcp" } as const;

/** The servers each `/ari-mcp` registration gave Pi's bridge. */
function registrations(opened: PiTestRig): Array<Array<{ name: string; config: { [field: string]: unknown } }>> {
  return opened.harness.frames
    .filter((frame) => frame.direction === "in" && String(frame.record["message"] ?? "").startsWith("/ari-mcp "))
    .map((frame) => (JSON.parse(String(frame.record["message"]).slice("/ari-mcp ".length)) as { servers: Array<{ name: string; config: { [field: string]: unknown } }> }).servers);
}

/** Creates a thread and runs one turn on it to completion; returns the thread id. */
async function startAndRun(opened: PiTestRig, launch: boolean): Promise<string> {
  const session = await opened.open(launch ? { launch: { mcpServers: [LAUNCH_SERVER] } } : {});
  const thread = await session.session.createThread({ cwd: opened.cwd, policy: policy(opened.cwd) });
  const started = await session.session.startTurn({ threadId: thread.id, clientTurnKey: "host-tools-1", intent: "start", content: [{ type: "text", text: "Hello." }] });
  assert.equal(started.status, "accepted");
  if (started.status !== "accepted") throw new Error("not accepted");
  const native = await opened.nextTurn();
  await native.say("Hi.");
  await native.complete();
  assert.equal((await opened.terminal(session.events, started.turnId)).status, "completed");
  return thread.id;
}

function askedFor(opened: PiTestRig): unknown[][] {
  return opened.host.calls.filter((call) => call.operation === "hostTools.mcpServerFor").map((call) => [...call.args]);
}

describe("pi driver: a host with no tool server", () => {
  for (const hostToolServer of ["absent", "unsupported"] as const) {
    test(`a host whose hostTools.mcpServerFor is ${hostToolServer}: the thread starts, a turn completes, and Pi gets only the launch servers`, async () => {
      const withLaunch = await rig({ host: { hostToolServer } });
      const threadId = await startAndRun(withLaunch, true);
      assert.deepEqual(registrations(withLaunch), [[{ name: LAUNCH_SERVER.name, config: { type: "stdio", command: LAUNCH_SERVER.command } }]]);
      const notes = withLaunch.host.diagnosticEntries.filter((entry) => /tool server/.test(entry.msg));
      if (hostToolServer === "absent") {
        assert.deepEqual(askedFor(withLaunch), []);
        assert.deepEqual(notes, [], "skipping a member the host lacks is silent");
      } else {
        assert.deepEqual(askedFor(withLaunch), [[threadId, { transport: "http" }]]);
        assert.deepEqual(notes.map((entry) => entry.level), ["info"]);
      }

      const bare = await rig({ host: { hostToolServer } });
      await startAndRun(bare, false);
      assert.deepEqual(registrations(bare), [], "with no server to give, nothing is registered");
    });
  }

  test("a host that offers a tool server: Pi's bridge registers it under the host's name, over HTTP, with direct exposure, after the launch servers", async () => {
    const opened = await rig({ host: { mcpServerName: (threadId) => `acme-tools-${threadId.slice(-8)}` } });
    const threadId = await startAndRun(opened, true);
    assert.deepEqual(askedFor(opened), [[threadId, { transport: "http" }]]);
    assert.deepEqual(registrations(opened), [
      [
        { name: LAUNCH_SERVER.name, config: { type: "stdio", command: LAUNCH_SERVER.command } },
        { name: `acme-tools-${threadId.slice(-8)}`, config: { type: "http", url: `http://127.0.0.1/ari-conformance/mcp/${encodeURIComponent(threadId)}`, exposure: "direct" } },
      ],
    ]);
  });
});
