// `hostTools.mcpServerFor` is optional. A host with no tools of its own leaves
// it out, or answers `unsupported`; on OpenCode 1.x and 2.x alike the thread
// starts, a turn completes, and OpenCode gets only the launch MCP servers. A
// host that offers a server still has it added exactly as before, under the
// host's name, as a remote server.

import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import type { Generation } from "./fake-opencode.ts";
import { openOpencodeTestRig, policy } from "./rig.ts";
import type { OpencodeTestRig } from "./rig.ts";

const rigs: OpencodeTestRig[] = [];
after(async () => {
  for (const rig of rigs.splice(0)) await rig.close();
});

const LAUNCH = { mcpServers: [{ name: "launch-tools", transport: "http", url: "http://127.0.0.1:1/mcp" }] };

/** Creates a thread and runs one turn on it to completion; returns the thread id. */
async function startAndRun(rig: OpencodeTestRig): Promise<string> {
  const opened = await rig.open({ launch: LAUNCH });
  const thread = await opened.session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd) });
  const started = await opened.session.startTurn({ threadId: thread.id, clientTurnKey: "host-tools-1", intent: "start", content: [{ type: "text", text: "Hello." }] });
  assert.equal(started.status, "accepted");
  if (started.status !== "accepted") throw new Error("not accepted");
  await (await rig.nextTurn()).complete();
  assert.equal((await rig.terminal(opened.events, started.turnId)).status, "completed");
  return thread.id;
}

/** The MCP entries OpenCode holds for the workspace, by name. */
function entries(rig: OpencodeTestRig): { [name: string]: unknown } {
  return Object.fromEntries([...rig.world.servers].filter((server) => server.alive).flatMap((server) => [...(server.mcp.get(rig.cwd) ?? new Map<string, unknown>())]));
}

function askedFor(rig: OpencodeTestRig): unknown[][] {
  return rig.host.calls.filter((call) => call.operation === "hostTools.mcpServerFor").map((call) => [...call.args]);
}

for (const generation of [1, 2] as Generation[]) {
  describe(`opencode driver (${generation}.x): a host with no tool server`, () => {
    for (const hostToolServer of ["absent", "unsupported"] as const) {
      test(`a host whose hostTools.mcpServerFor is ${hostToolServer}: the thread starts, a turn completes, and OpenCode gets only the launch servers`, async () => {
        const rig = await openOpencodeTestRig({ generation, host: { hostToolServer } });
        rigs.push(rig);
        const threadId = await startAndRun(rig);
        assert.deepEqual(Object.keys(entries(rig)), ["launch-tools"]);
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

    test("a host that offers a tool server: OpenCode gets it under the host's name, as a remote server, beside the launch servers", async () => {
      const rig = await openOpencodeTestRig({ generation, host: { mcpServerName: (threadId) => `host-chosen-${threadId.slice(-6)}` } });
      rigs.push(rig);
      const threadId = await startAndRun(rig);
      assert.deepEqual(askedFor(rig), [[threadId, { transport: "http" }]]);
      const held = entries(rig);
      assert.deepEqual(Object.keys(held).sort(), ["launch-tools", `host-chosen-${threadId.slice(-6)}`].sort());
      assert.deepEqual(held[`host-chosen-${threadId.slice(-6)}`], { type: "remote", url: `http://127.0.0.1/ari-conformance/mcp/${encodeURIComponent(threadId)}` });
    });
  });
}
