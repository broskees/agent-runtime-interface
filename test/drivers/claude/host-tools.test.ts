// `hostTools.mcpServerFor` is optional. A host with no tools of its own leaves
// it out, or answers `unsupported`; the thread still starts and runs a turn,
// and Claude gets only the launch MCP servers. A host that offers a server
// still has it passed exactly as before: under the host's name, over HTTP,
// with `alwaysLoad`.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { openClaudeRig } from "./rig.ts";
import type { ClaudeRig } from "./rig.ts";

const LAUNCH_SERVER = { name: "launch-tools", transport: "stdio", command: "launch-tools-command" } as const;

function mcpServerSets(rig: ClaudeRig) {
  return rig.world.calls.flatMap((call) => (call.kind === "setMcpServers" ? [call.servers] : []));
}

function askedFor(rig: ClaudeRig): unknown[][] {
  return rig.host.calls.filter((call) => call.operation === "hostTools.mcpServerFor").map((call) => [...call.args]);
}

describe("claude driver: a host with no tool server", () => {
  test("a host without hostTools.mcpServerFor: the thread starts, a turn completes, and Claude gets only the launch servers", async () => {
    const rig = await openClaudeRig({ open: { launch: { mcpServers: [LAUNCH_SERVER] } }, host: { hostToolServer: "absent" } });
    try {
      assert.equal(rig.host.hostTools.mcpServerFor, undefined);
      const thread = await rig.thread();
      const turnId = await rig.simpleTurn(thread.id, "Hi.");
      assert.equal((await rig.terminal(turnId)).status, "completed");
      assert.deepEqual(mcpServerSets(rig), [{ [LAUNCH_SERVER.name]: { type: "stdio", command: LAUNCH_SERVER.command } }]);
      assert.deepEqual(askedFor(rig), []);
      assert.deepEqual(rig.host.diagnosticEntries.filter((entry) => /tool server/.test(entry.msg)), [], "skipping a member the host lacks is silent");
    } finally {
      await rig.cleanup();
    }
  });

  test("a host whose hostTools.mcpServerFor answers unsupported: the thread starts, a turn completes, and Claude gets no host server", async () => {
    const rig = await openClaudeRig({ host: { hostToolServer: "unsupported" } });
    try {
      const thread = await rig.thread();
      const turnId = await rig.simpleTurn(thread.id, "Hi.");
      assert.equal((await rig.terminal(turnId)).status, "completed");
      assert.deepEqual(mcpServerSets(rig), [{}]);
      assert.deepEqual(askedFor(rig), [[thread.id, { transport: "http" }]]);
      const notes = rig.host.diagnosticEntries.filter((entry) => /tool server/.test(entry.msg));
      assert.deepEqual(notes.map((entry) => entry.level), ["info"]);
    } finally {
      await rig.cleanup();
    }
  });

  test("a host that offers a tool server: Claude gets it under the host's name, over HTTP, with alwaysLoad, beside the launch servers", async () => {
    const rig = await openClaudeRig({ open: { launch: { mcpServers: [LAUNCH_SERVER] } }, host: { mcpServerName: (threadId) => `host-chose-${threadId.slice(-6)}` } });
    try {
      const thread = await rig.thread();
      await rig.simpleTurn(thread.id, "Hi.");
      assert.deepEqual(askedFor(rig), [[thread.id, { transport: "http" }]]);
      assert.deepEqual(mcpServerSets(rig), [
        {
          [LAUNCH_SERVER.name]: { type: "stdio", command: LAUNCH_SERVER.command },
          [`host-chose-${thread.id.slice(-6)}`]: { type: "http", url: `http://127.0.0.1/ari-conformance/mcp/${encodeURIComponent(thread.id)}`, alwaysLoad: true },
        },
      ]);
    } finally {
      await rig.cleanup();
    }
  });
});

describe("claude driver: a launch server's tool-call timeout", () => {
  test("toolTimeoutMs reaches Claude Code as that server's timeout, and a server without one keeps Claude Code's default", async () => {
    const slow = { name: "slow-tools", transport: "http", url: "http://127.0.0.1:4555/mcp", toolTimeoutMs: 1_500_000 } as const;
    const local = { ...LAUNCH_SERVER, toolTimeoutMs: 90_000 };
    const plain = { name: "plain-tools", transport: "http", url: "http://127.0.0.1:4556/mcp" } as const;
    const rig = await openClaudeRig({ open: { launch: { mcpServers: [slow, local, plain] } }, host: { hostToolServer: "absent" } });
    try {
      const thread = await rig.thread();
      await rig.simpleTurn(thread.id, "Hi.");
      assert.deepEqual(mcpServerSets(rig), [
        {
          [slow.name]: { type: "http", url: slow.url, timeout: 1_500_000 },
          [local.name]: { type: "stdio", command: local.command, timeout: 90_000 },
          [plain.name]: { type: "http", url: plain.url },
        },
      ]);
    } finally {
      await rig.cleanup();
    }
  });
});
