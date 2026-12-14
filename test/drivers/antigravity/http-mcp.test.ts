// Host HTTP MCP servers and `agy`. `agy` 1.5.x answers a v1 `initialize` with
// no `mcpCapabilities` at all, which ACP reads as stdio only, yet it accepts
// HTTP servers on `session/new` (docs/drivers/antigravity.md, "HTTP MCP
// servers"). The Antigravity driver accepts HTTP in that one case only: an
// `agy` that sends `mcpCapabilities` is taken at its word, SSE and ACP v2 gain
// nothing, and the generic ACP driver still refuses HTTP from an agent that
// advertises none. The fake agent leaves the field out as `agy` 1.5.24 does
// (`--mcp-capabilities absent`). Every name, URL and header here is synthetic.

import assert from "node:assert/strict";
import { test } from "node:test";
import { ACP_DEFAULT_CONFIG, acpDriver } from "../../../src/drivers/acp/index.ts";
import { ANTIGRAVITY_DEFAULT_CONFIG, antigravityDriver } from "../../../src/drivers/antigravity/index.ts";
import type { LaunchMcpServer } from "../../../src/generated/session.ts";
import { isAriError } from "../../../src/index.ts";
import type { RecordedFrame } from "../acp/harness.ts";
import { openRig } from "../acp/rig.ts";
import type { TestRig } from "../acp/rig.ts";

const HTTP_SERVER: LaunchMcpServer = { name: "host-tools", transport: "http", url: "http://127.0.0.1:47999/mcp", headers: { Authorization: "Bearer synthetic-test-token" } };
/** The server as ACP v1 carries it on `session/new` and `session/resume`. */
const HTTP_SERVER_ON_THE_WIRE = { type: "http", name: "host-tools", url: "http://127.0.0.1:47999/mcp", headers: [{ name: "Authorization", value: "Bearer synthetic-test-token" }] };
const SSE_SERVER: LaunchMcpServer = { name: "host-events", transport: "sse", url: "http://127.0.0.1:47999/sse", headers: { Authorization: "Bearer synthetic-test-token" } };
const STDIO_SERVER: LaunchMcpServer = { name: "host-stdio", transport: "stdio", command: "synthetic-mcp-server", args: ["--stdio"] };

/** `agy` 1.5.24's v1 handshake: no `mcpCapabilities`. */
const AGY_1_5_24 = ["--print-version", "1.5.24", "--mcp-capabilities", "absent"];

function antigravityRig(agentArgs: readonly string[], protocol: 1 | 2 = 1): Promise<TestRig<typeof ANTIGRAVITY_DEFAULT_CONFIG>> {
  return openRig({ name: "antigravity-http-mcp", driver: antigravityDriver, config: { ...ANTIGRAVITY_DEFAULT_CONFIG, maxProtocolVersion: protocol }, executable: "agy", protocol, agentArgs });
}

/** The requests the driver sent with this method, in order. */
function requests(frames: readonly RecordedFrame[], method: string): Array<{ connection: number; params: { [key: string]: unknown } }> {
  return frames.flatMap((frame) => {
    const message = frame.message as { method?: unknown; params?: { [key: string]: unknown } };
    return frame.from === "client" && message.method === method ? [{ connection: frame.connection, params: message.params ?? {} }] : [];
  });
}

/** What the agent answered `initialize` with, on the first connection. */
function initializeResult(frames: readonly RecordedFrame[]): { agentCapabilities: { [key: string]: unknown } } {
  const answer = frames.find((frame) => frame.from === "agent" && (frame.message as { id?: unknown; result?: { agentCapabilities?: unknown } }).result?.agentCapabilities !== undefined);
  return (answer!.message as { result: { agentCapabilities: { [key: string]: unknown } } }).result;
}

function refusedTransport(error: unknown): boolean {
  return isAriError(error, "unsupported") && error.callError.code === "unsupported" && error.callError.capability === "mcp.acceptsHostServers";
}

test("agy 1.5.24's v1 handshake has no mcpCapabilities, and the driver still gives the host's HTTP server to session/new and to a native session/resume, name, URL and Authorization header intact", async () => {
  const rig = await antigravityRig(AGY_1_5_24);
  try {
    const first = await rig.open();
    assert.equal(Object.hasOwn(initializeResult(rig.harness.frames).agentCapabilities, "mcpCapabilities"), false, "the fake answers as agy 1.5.24 does");
    assert.deepEqual(first.session.capabilities().mcp.acceptsHostServers, ["stdio", "http"]);

    const thread = await first.session.createThread({ cwd: rig.cwd, policy: rig.policy(), launch: { mcpServers: [HTTP_SERVER] } });
    const created = requests(rig.harness.frames, "session/new");
    assert.equal(created.length, 1);
    assert.deepEqual(created[0]!.params["mcpServers"], [HTTP_SERVER_ON_THE_WIRE]);
    await first.session.close();

    // A second session is a second agy process: it opens the stored conversation natively, through the same check.
    const second = await rig.open();
    const resumed = await second.session.resumeThread({ native: { handle: thread.handle! }, policy: rig.policy(), launch: { mcpServers: [HTTP_SERVER] } });
    assert.equal(resumed.native.id, thread.native.id, "the stored conversation, not a fresh one");
    const reopened = requests(rig.harness.frames, "session/resume");
    assert.equal(reopened.length, 1);
    assert.notEqual(reopened[0]!.connection, created[0]!.connection, "a new agy process");
    assert.deepEqual(reopened[0]!.params["mcpServers"], [HTTP_SERVER_ON_THE_WIRE]);
    assert.equal(requests(rig.harness.frames, "session/new").length, 1, "nothing was replaced");
  } finally {
    await rig.cleanup();
  }
});

test("an agy that sends mcpCapabilities is taken at its word: http false refuses the host's HTTP server before session/new", async () => {
  const rig = await antigravityRig(["--print-version", "1.5.24", "--mcp-capabilities", JSON.stringify({ http: false, sse: false })]);
  try {
    const { session } = await rig.open();
    assert.deepEqual(session.capabilities().mcp.acceptsHostServers, ["stdio"]);
    await assert.rejects(session.createThread({ cwd: rig.cwd, policy: rig.policy(), launch: { mcpServers: [HTTP_SERVER] } }), refusedTransport);
    assert.deepEqual(requests(rig.harness.frames, "session/new"), [], "agy never saw the server");
  } finally {
    await rig.cleanup();
  }
});

test("an agy that sends mcpCapabilities: null has sent the field, malformed, not left it out: no unadvertised HTTP", async () => {
  const rig = await antigravityRig(["--print-version", "1.5.24", "--mcp-capabilities", "null"]);
  try {
    const { session } = await rig.open();
    assert.equal(initializeResult(rig.harness.frames).agentCapabilities["mcpCapabilities"], null, "the fake sends the field as null");
    assert.deepEqual(session.capabilities().mcp.acceptsHostServers, ["stdio"]);
    await assert.rejects(session.createThread({ cwd: rig.cwd, policy: rig.policy(), launch: { mcpServers: [HTTP_SERVER] } }), refusedTransport);
    assert.deepEqual(requests(rig.harness.frames, "session/new"), [], "agy never saw the server");
  } finally {
    await rig.cleanup();
  }
});

test("an agy that advertises http keeps it, once", async () => {
  const rig = await antigravityRig(["--print-version", "1.5.24", "--mcp-capabilities", JSON.stringify({ http: true })]);
  try {
    const { session } = await rig.open();
    assert.deepEqual(session.capabilities().mcp.acceptsHostServers, ["stdio", "http"]);
    await session.createThread({ cwd: rig.cwd, policy: rig.policy(), launch: { mcpServers: [HTTP_SERVER] } });
    assert.deepEqual(requests(rig.harness.frames, "session/new")[0]!.params["mcpServers"], [HTTP_SERVER_ON_THE_WIRE]);
  } finally {
    await rig.cleanup();
  }
});

test("SSE gains nothing from agy's missing mcpCapabilities, and stdio still works", async () => {
  const rig = await antigravityRig(AGY_1_5_24);
  try {
    const { session } = await rig.open();
    assert.equal(session.capabilities().mcp.acceptsHostServers.includes("sse"), false);
    await assert.rejects(session.createThread({ cwd: rig.cwd, policy: rig.policy(), launch: { mcpServers: [SSE_SERVER] } }), refusedTransport);
    await session.createThread({ cwd: rig.cwd, policy: rig.policy(), launch: { mcpServers: [STDIO_SERVER] } });
    assert.deepEqual(requests(rig.harness.frames, "session/new").map((request) => request.params["mcpServers"]), [[{ name: "host-stdio", command: "synthetic-mcp-server", args: ["--stdio"], env: [] }]]);
  } finally {
    await rig.cleanup();
  }
});

test("on ACP v2 agy gains no HTTP it does not advertise: the session's mcp capability alone decides", async () => {
  const rig = await antigravityRig(["--print-version", "1.5.24", "--mcp-capabilities", JSON.stringify({ stdio: {} })], 2);
  try {
    const { session } = await rig.open();
    assert.deepEqual(session.capabilities().mcp.acceptsHostServers, ["stdio"]);
    await assert.rejects(session.createThread({ cwd: rig.cwd, policy: rig.policy(), launch: { mcpServers: [HTTP_SERVER] } }), refusedTransport);
    assert.deepEqual(requests(rig.harness.frames, "session/new"), []);
  } finally {
    await rig.cleanup();
  }
});

test("the exception is Antigravity's: the generic ACP driver still refuses HTTP from a v1 agent that advertises no mcpCapabilities", async () => {
  const rig = await openRig({ name: "acp-http-mcp", driver: acpDriver, config: { ...ACP_DEFAULT_CONFIG, command: "fake-acp-agent", maxProtocolVersion: 1 }, executable: "fake-acp-agent", protocol: 1, agentArgs: ["--mcp-capabilities", "absent"] });
  try {
    const { session } = await rig.open();
    assert.deepEqual(session.capabilities().mcp.acceptsHostServers, ["stdio"]);
    await assert.rejects(session.createThread({ cwd: rig.cwd, policy: rig.policy(), launch: { mcpServers: [HTTP_SERVER] } }), refusedTransport);
    assert.deepEqual(requests(rig.harness.frames, "session/new"), []);
  } finally {
    await rig.cleanup();
  }
});
