// `hostTools.mcpServerFor` is optional. A host with no tools of its own
// leaves it out, or answers `unsupported`; `session/start` then carries only
// the launch MCP servers, the thread starts and a turn runs. With no server
// to give at all, the driver sends no `config` and needs no `sessionMcp`
// grant; it refuses only when there are servers to give and `muse serve`
// cannot take them. A host that offers a server still has it passed exactly
// as before, under the host's name, as `streamableHttp`.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { FakeHostOptions } from "../../../src/conformance/index.ts";
import { isAriError } from "../../../src/index.ts";
import type { LaunchContext } from "../../../src/index.ts";
import type { FakeMuseOptions } from "./fake-muse.ts";
import { museRig, policy, until } from "./rig.ts";
import type { MuseTestRig } from "./rig.ts";

const LAUNCH: LaunchContext = { mcpServers: [{ name: "launch-tools", transport: "http", url: "http://127.0.0.1:4555/mcp" }] };

/** Creates a thread and runs one turn on it to completion; returns the thread id and the `session/start` params. */
async function startAndRun(rig: MuseTestRig, launch: LaunchContext | undefined): Promise<{ threadId: string; started: { [key: string]: unknown } }> {
  const opened = await rig.open();
  const thread = await opened.session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd), ...(launch === undefined ? {} : { launch }) });
  const result = await opened.session.startTurn({ threadId: thread.id, clientTurnKey: "host-tools-1", intent: "start", content: [{ type: "text", text: "Hello." }] });
  assert.equal(result.status, "accepted");
  const native = await rig.nextTurn();
  await native.complete();
  const turnId = (result as { turnId: string }).turnId;
  const terminal = await until(() => opened.bodies("turn.terminal").find((body) => body.turnId === turnId), `turn.terminal for ${turnId}`);
  assert.equal(terminal.status, "completed");
  return { threadId: thread.id, started: rig.requests("session/start").at(-1)! };
}

function askedFor(rig: MuseTestRig): unknown[][] {
  return rig.host.calls.filter((call) => call.operation === "hostTools.mcpServerFor").map((call) => [...call.args]);
}

describe("muse driver: a host with no tool server", () => {
  const cases: ReadonlyArray<{ hostToolServer: FakeHostOptions["hostToolServer"]; fake: FakeMuseOptions }> = [
    { hostToolServer: "absent", fake: { grantSessionMcp: false } },
    { hostToolServer: "unsupported", fake: { grantSessionMcp: false } },
  ];
  for (const { hostToolServer, fake } of cases) {
    test(`a host whose hostTools.mcpServerFor is ${hostToolServer}, and no launch servers: session/start sends no config, needs no sessionMcp grant, and a turn completes`, async () => {
      const rig = await museRig({ host: { hostToolServer }, fake });
      try {
        const { threadId, started } = await startAndRun(rig, undefined);
        assert.equal(started["config"], undefined);
        const notes = rig.host.diagnosticEntries.filter((entry) => /tool server/.test(entry.msg));
        if (hostToolServer === "absent") {
          assert.deepEqual(askedFor(rig), []);
          assert.deepEqual(notes, [], "skipping a member the host lacks is silent");
        } else {
          assert.deepEqual(askedFor(rig), [[threadId, { transport: "http" }]]);
          assert.deepEqual(notes.map((entry) => entry.level), ["info"]);
        }
      } finally {
        await rig.cleanup();
      }
    });
  }

  for (const hostToolServer of ["absent", "unsupported"] as const) {
    test(`a host whose hostTools.mcpServerFor is ${hostToolServer}, with launch servers: session/start carries only the launch servers and a turn completes`, async () => {
      const rig = await museRig({ host: { hostToolServer } });
      try {
        const { started } = await startAndRun(rig, LAUNCH);
        assert.deepEqual(started["config"], { mcpServers: { "launch-tools": { transport: "streamableHttp", url: "http://127.0.0.1:4555/mcp" } } });
      } finally {
        await rig.cleanup();
      }
    });
  }

  test("launch servers to give on a muse serve without the sessionMcp grant are still refused, naming mcp.acceptsHostServers", async () => {
    const rig = await museRig({ host: { hostToolServer: "absent" }, fake: { grantSessionMcp: false } });
    try {
      const opened = await rig.open();
      await assert.rejects(opened.session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd), launch: LAUNCH }), (error) => isAriError(error, "unsupported") && error.callError.code === "unsupported" && error.callError.capability === "mcp.acceptsHostServers");
      assert.equal(rig.requests("session/start").length, 0);
    } finally {
      await rig.cleanup();
    }
  });

  test("a host that offers a tool server: session/start carries it under the host's name as streamableHttp, beside the launch servers", async () => {
    const rig = await museRig({ host: { mcpServerName: (threadId) => `host-chose-${threadId.slice(-6)}` } });
    try {
      const { threadId, started } = await startAndRun(rig, LAUNCH);
      assert.deepEqual(askedFor(rig), [[threadId, { transport: "http" }]]);
      assert.deepEqual(started["config"], {
        mcpServers: {
          "launch-tools": { transport: "streamableHttp", url: "http://127.0.0.1:4555/mcp" },
          [`host-chose-${threadId.slice(-6)}`]: { transport: "streamableHttp", url: `http://127.0.0.1/ari-conformance/mcp/${encodeURIComponent(threadId)}` },
        },
      });
    } finally {
      await rig.cleanup();
    }
  });
});
