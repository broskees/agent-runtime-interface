// Grok's quirks: its launch command, which leaves the permission mode to the
// user's Grok config, its six permission modes, a probe that never starts the
// updater, and inherited xAI keys passed through unless the host strips them.

import assert from "node:assert/strict";
import { test } from "node:test";
import { GROK_ACP_ARGS, GROK_DEFAULT_CONFIG, grokDriver } from "../../../src/drivers/grok/index.ts";
import { isAriError } from "../../../src/index.ts";
import type { FakeNativeTurn } from "../acp/harness.ts";
import { openRig } from "../acp/rig.ts";

/** Grok's permission modes (`grok --help` of Grok 1.0.70), offered as v1 session modes, Grok in `current`. */
function grokModes(current: string): string {
  const ids = ["default", "acceptEdits", "auto", "dontAsk", "bypassPermissions", "plan"];
  return JSON.stringify({ currentModeId: current, availableModes: ids.map((id) => ({ id, name: id })) });
}

function sessionSetModes(frames: ReadonlyArray<{ from: string; message: unknown }>): unknown[] {
  return frames.filter((frame) => frame.from === "client" && (frame.message as { method?: string }).method === "session/set_mode").map((frame) => (frame.message as { params: unknown }).params);
}

test("grok runs `grok agent stdio` with no --permission-mode, probes with the updater off, and passes on an inherited XAI_API_KEY unless the host strips it", async () => {
  for (const stripAmbient of [[], ["XAI_*"]]) {
    const rig = await openRig({
      name: "grok",
      driver: grokDriver,
      config: { ...GROK_DEFAULT_CONFIG },
      executable: "grok",
      protocol: 1,
      fakeHost: { ambientEnvironment: { PATH: "/usr/bin", XAI_API_KEY: "xai-inherited", XAI_ORG: "inherited-org" }, envPolicy: { stripAmbient } },
    });
    try {
      await rig.instance.probe();
      const probe = rig.host.spawns.find((spawn) => spawn.purpose === "probe")!;
      assert.equal(probe.command, "grok");
      assert.deepEqual(probe.args, ["--version"]);
      assert.equal(probe.environment["GROK_DISABLE_AUTOUPDATER"], "1");
      await rig.open();
      const runtime = rig.host.spawns.find((spawn) => spawn.purpose === "runtime")!;
      assert.equal(runtime.command, "grok");
      // No --permission-mode: Grok runs in the permission mode the user configured.
      assert.deepEqual(runtime.args, ["agent", "stdio"]);
      assert.deepEqual(GROK_ACP_ARGS, ["agent", "stdio"]);
      const stripped = stripAmbient.length > 0;
      for (const spawn of [probe, runtime]) {
        assert.equal(spawn.environment["XAI_API_KEY"], stripped ? undefined : "xai-inherited", `XAI_API_KEY under stripAmbient ${JSON.stringify(stripAmbient)}`);
        assert.equal(spawn.environment["XAI_ORG"], stripped ? undefined : "inherited-org", `XAI_ORG under stripAmbient ${JSON.stringify(stripAmbient)}`);
      }
      assert.equal(runtime.environment["PATH"], "/usr/bin");
      assert.equal(runtime.environment["GROK_DISABLE_AUTOUPDATER"], undefined, "only the probe turns the updater off");
    } finally {
      await rig.cleanup();
    }
  }
});

test("grok: a policy without a mode reports Grok's own mode, each of its six permission modes mapped as Claude Code's are, and unknown when Grok reports none", async () => {
  const expected: Array<[string, unknown]> = [
    ["default", { mode: "approval_required", interaction: "default", source: "harness" }],
    ["acceptEdits", { mode: "auto_accept_edits", interaction: "default", source: "harness" }],
    ["auto", { mode: "auto", interaction: "default", source: "harness" }],
    ["bypassPermissions", { mode: "full_access", interaction: "default", source: "harness" }],
    ["dontAsk", { mode: "dontAsk", interaction: "default", source: "harness" }],
    ["plan", { interaction: "plan", source: "harness" }],
  ];
  for (const [current, report] of expected) {
    const rig = await openRig({ name: `grok-own-${current}`, driver: grokDriver, config: { ...GROK_DEFAULT_CONFIG }, executable: "grok", protocol: 1, agentArgs: ["--modes", grokModes(current)] });
    try {
      const { session } = await rig.open();
      const own = await session.createThread({ cwd: rig.cwd, policy: { interaction: "default", cwd: rig.cwd } });
      assert.deepEqual(own.effectiveMode, report, `Grok in ${current}`);
      assert.deepEqual(sessionSetModes(rig.harness.frames), [], "the driver changed Grok's mode");
    } finally {
      await rig.cleanup();
    }
  }
  const silent = await openRig({ name: "grok-no-modes", driver: grokDriver, config: { ...GROK_DEFAULT_CONFIG }, executable: "grok", protocol: 1 });
  try {
    const { session } = await silent.open();
    const own = await session.createThread({ cwd: silent.cwd, policy: { interaction: "default", cwd: silent.cwd } });
    assert.deepEqual(own.effectiveMode, { source: "harness" }, "Grok reports no mode, so the driver claims none");
  } finally {
    await silent.cleanup();
  }
});

test("grok: a host's mode puts Grok in the matching permission mode with session/set_mode, on create and mid-thread, before the prompt", async () => {
  const rig = await openRig({ name: "grok-host-mode", driver: grokDriver, config: { ...GROK_DEFAULT_CONFIG }, executable: "grok", protocol: 1, agentArgs: ["--modes", grokModes("default")] });
  try {
    const { session, waitFor } = await rig.open();
    const thread = await session.createThread({ cwd: rig.cwd, policy: rig.policy("full_access") });
    assert.deepEqual(sessionSetModes(rig.harness.frames), [{ sessionId: thread.native.id, modeId: "bypassPermissions" }]);
    assert.deepEqual(thread.effectiveMode, { mode: "full_access", interaction: "default", source: "host" });
    const turn = async (key: string, policy: ReturnType<typeof rig.policy>): Promise<string | null> => {
      const started = await session.startTurn({ threadId: thread.id, clientTurnKey: key, intent: "start", content: [{ type: "text", text: key }], policy });
      assert.equal(started.status, "accepted", key);
      const native = (await rig.nextTurn()) as FakeNativeTurn;
      await native.complete();
      await waitFor((event) => event.body.type === "turn.terminal" && event.turnId === (started.status === "accepted" ? started.turnId : ""), key);
      return native.mode;
    };
    assert.equal(await turn("auto", rig.policy("auto")), "auto");
    assert.equal(await turn("edits", rig.policy("auto_accept_edits")), "acceptEdits");
    assert.equal(await turn("supervised", rig.policy("approval_required")), "default");
    assert.equal(await turn("plan", { ...rig.policy("approval_required"), interaction: "plan" }), "plan");
    assert.deepEqual(
      sessionSetModes(rig.harness.frames).map((params) => (params as { modeId: string }).modeId),
      ["bypassPermissions", "auto", "acceptEdits", "default", "plan"],
    );
    // read_only is none of Grok's modes.
    await assert.rejects(session.createThread({ cwd: rig.cwd, policy: rig.policy("read_only") }), (error) => isAriError(error, "unsupported") && /bypassPermissions/.test(error.message));
  } finally {
    await rig.cleanup();
  }
});

test("grok: modes that name none of Grok's permission modes, such as reasoning efforts, are not taken for them: the driver sets nothing and enforces the host's mode at the client boundary", async () => {
  const efforts = JSON.stringify({ currentModeId: "high", availableModes: [{ id: "low", name: "Low" }, { id: "high", name: "High" }] });
  const rig = await openRig({ name: "grok-efforts", driver: grokDriver, config: { ...GROK_DEFAULT_CONFIG }, executable: "grok", protocol: 1, agentArgs: ["--modes", efforts] });
  try {
    const { session } = await rig.open();
    const own = await session.createThread({ cwd: rig.cwd, policy: { interaction: "default", cwd: rig.cwd } });
    assert.deepEqual(own.effectiveMode, { source: "harness" }, "an effort is not a permission mode");
    const hosted = await session.createThread({ cwd: rig.cwd, policy: rig.policy("approval_required") });
    assert.deepEqual(hosted.effectiveMode, { mode: "approval_required", interaction: "default", source: "host" });
    assert.deepEqual(sessionSetModes(rig.harness.frames), []);
    assert.equal(session.capabilities().runtimePolicy.modes.full_access.enforcement, "client_boundary");
  } finally {
    await rig.cleanup();
  }
});
