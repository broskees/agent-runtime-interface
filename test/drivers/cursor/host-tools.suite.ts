// `hostTools.mcpServerFor` is optional. A host with no tools of its own leaves
// it out, or answers `unsupported`; the thread starts, a run completes, and
// Cursor gets only the launch MCP servers (none at all when there are none).
// A host that offers a server still has it passed exactly as before, under
// the host's name, over HTTP, with every run.

import "./setup-env.ts";
import assert from "node:assert/strict";
import { after, describe, test } from "node:test";
import type { LaunchContext } from "../../../src/index.ts";
import { openCursorRig, policy } from "./rig.ts";
import type { CursorTestRig } from "./rig.ts";

const rigs: CursorTestRig[] = [];
after(async () => {
  for (const rig of rigs) await rig.close();
});

const LAUNCH: LaunchContext = { mcpServers: [{ name: "launch-docs", transport: "http", url: "http://127.0.0.1:9/mcp" }] };

/** Creates a thread and runs one turn on it to completion; returns the thread id. */
async function startAndRun(rig: CursorTestRig, launch: LaunchContext | undefined): Promise<string> {
  const { session, events } = await rig.open(launch === undefined ? {} : { launch });
  const thread = await session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd) });
  const { turnId, run } = await rig.turn(session, thread.id, "Hello.");
  await run.say("Hi.");
  await run.endTurn();
  run.finish();
  assert.equal((await rig.terminal(events, turnId)).status, "completed");
  return thread.id;
}

function askedFor(rig: CursorTestRig): unknown[][] {
  return rig.host.calls.filter((call) => call.operation === "hostTools.mcpServerFor").map((call) => [...call.args]);
}

describe("cursor driver: a host with no tool server", () => {
  for (const hostToolServer of ["absent", "unsupported"] as const) {
    test(`a host whose hostTools.mcpServerFor is ${hostToolServer}: the thread starts, a run completes, and Cursor gets only the launch servers`, async () => {
      const rig = await openCursorRig({ host: { hostToolServer } });
      rigs.push(rig);
      const threadId = await startAndRun(rig, LAUNCH);
      assert.deepEqual(rig.world.sends.at(-1)?.options?.mcpServers, { "launch-docs": { type: "http", url: "http://127.0.0.1:9/mcp" } });
      const notes = rig.host.diagnosticEntries.filter((entry) => /tool server/.test(entry.msg));
      if (hostToolServer === "absent") {
        assert.deepEqual(askedFor(rig), []);
        assert.deepEqual(notes, [], "skipping a member the host lacks is silent");
      } else {
        assert.deepEqual(askedFor(rig), [[threadId, { transport: "http" }]]);
        assert.deepEqual(notes.map((entry) => entry.level), ["info"]);
      }

      const bare = await openCursorRig({ host: { hostToolServer } });
      rigs.push(bare);
      await startAndRun(bare, undefined);
      assert.equal(bare.world.sends.at(-1)?.options?.mcpServers, undefined, "with no server to give, a run names none");
    });
  }

  test("a host that offers a tool server: every run carries it under the host's name, over HTTP, beside the launch servers", async () => {
    const rig = await openCursorRig({ host: { mcpServerName: (threadId) => `host-${threadId.slice(-6)}` } });
    rigs.push(rig);
    const threadId = await startAndRun(rig, LAUNCH);
    assert.deepEqual(askedFor(rig), [[threadId, { transport: "http" }]]);
    assert.deepEqual(rig.world.sends.at(-1)?.options?.mcpServers, {
      "launch-docs": { type: "http", url: "http://127.0.0.1:9/mcp" },
      [`host-${threadId.slice(-6)}`]: { type: "http", url: `http://127.0.0.1/ari-conformance/mcp/${encodeURIComponent(threadId)}` },
    });
  });
});
