// Kiro's quirks: its V3 launch command, its `autopilot` option as its mode
// switch (Kiro's own modes are its agents), and stored sessions loaded with
// `session/load`.

import assert from "node:assert/strict";
import { test } from "node:test";
import { KIRO_DEFAULT_CONFIG, kiroDriver } from "../../../src/drivers/kiro/index.ts";
import { isAriError } from "../../../src/index.ts";
import type { FakeNativeTurn } from "../acp/harness.ts";
import { openRig } from "../acp/rig.ts";
import { KIRO_MODES_V1, KIRO_OPTIONS_V1 } from "./fixtures.ts";

const KIRO_ARGS = ["--load", "--config-options", JSON.stringify(KIRO_OPTIONS_V1), "--modes", JSON.stringify(KIRO_MODES_V1), "--print-version", "kiro-cli 3.0.0"];

function clientRequests(frames: ReadonlyArray<{ from: string; message: unknown }>, method: string): Array<{ [key: string]: unknown }> {
  return frames
    .filter((frame) => frame.from === "client")
    .map((frame) => frame.message as { method?: string; params?: { [key: string]: unknown } })
    .filter((message) => message.method === method)
    .map((message) => message.params ?? {});
}

test("kiro runs `kiro-cli acp --agent-engine=v3 --auth-method=cli`, turns autopilot off for supervised threads and on under full_access, before the prompt, and leaves Kiro's agents alone", async () => {
  const rig = await openRig({ name: "kiro", driver: kiroDriver, config: { ...KIRO_DEFAULT_CONFIG }, executable: "kiro-cli", protocol: 1, agentArgs: KIRO_ARGS });
  try {
    const { session, waitFor } = await rig.open();
    // Before any thread, the modes autopilot gives are declared, so a guarded host may start the first thread in either.
    assert.deepEqual(session.capabilities().runtimePolicy, {
      modes: {
        read_only: { supported: false, enforcement: "native" },
        approval_required: { supported: true, enforcement: "native" },
        auto_accept_edits: { supported: false, enforcement: "native" },
        auto: { supported: false, enforcement: "native" },
        full_access: { supported: true, enforcement: "native" },
      },
      interactionModes: ["default"],
      switchInSession: true,
    });
    const runtime = rig.host.spawns.find((spawn) => spawn.purpose === "runtime")!;
    assert.equal(runtime.command, "kiro-cli");
    assert.deepEqual(runtime.args, ["acp", "--agent-engine=v3", "--auth-method=cli"]);
    const supervised = await session.createThread({ cwd: rig.cwd, policy: rig.policy("approval_required") });
    assert.equal(supervised.appliedConfig?.["autopilot"], "off");
    assert.deepEqual(supervised.effectiveMode, { mode: "approval_required", interaction: "default", source: "host" });
    const unattended = await session.createThread({ cwd: rig.cwd, policy: rig.policy("full_access") });
    assert.equal(unattended.appliedConfig?.["autopilot"], "on", "a session starts with autopilot on; full_access leaves it on");
    assert.deepEqual(clientRequests(rig.harness.frames, "session/set_config_option"), [{ sessionId: supervised.native.id, configId: "autopilot", value: "off" }]);
    assert.deepEqual(clientRequests(rig.harness.frames, "session/set_mode"), [], "Kiro's session modes are its agents, not its permission modes");
    // The supervised thread's prompt reaches Kiro with autopilot off; a turn that names full_access turns it on first.
    await session.startTurn({ threadId: supervised.id, clientTurnKey: "k1", intent: "start", content: [{ type: "text", text: "Go" }], policy: rig.policy("full_access") });
    const native = (await rig.nextTurn()) as FakeNativeTurn;
    assert.equal(native.options["autopilot"], "on");
    assert.equal(native.options["mode"], "vibe", "the agent stays as the user chose it");
    await native.complete();
    await waitFor((event) => event.body.type === "turn.terminal", "turn.terminal");
    // Kiro has no mode for auto: the driver refuses it rather than claim it.
    await assert.rejects(
      session.createThread({ cwd: rig.cwd, policy: rig.policy("auto") }),
      (error) => isAriError(error, "unsupported") && error.callError.code === "unsupported" && error.callError.capability === "runtimePolicy.modes.auto" && /autopilot option offers on, off/.test(error.message),
    );
    assert.deepEqual(session.capabilities().runtimePolicy.modes.auto, { supported: false, enforcement: "native" });
    assert.deepEqual(session.capabilities().runtimePolicy.modes.full_access, { supported: true, enforcement: "native" });
    // A stored Kiro session comes back through session/load in a new session.
    await session.close();
    const { session: second } = await rig.open();
    const resumed = await second.resumeThread({ native: { handle: supervised.handle! }, policy: rig.policy("approval_required") });
    assert.equal(resumed.id, supervised.id);
    assert.ok(rig.harness.frames.some((frame) => (frame.message as { method?: string }).method === "session/load"));
  } finally {
    await rig.cleanup();
  }
});

test("kiro: a policy without a mode leaves autopilot as the user set it, and the thread reports it as Kiro's mode", async () => {
  const rig = await openRig({ name: "kiro-own-mode", driver: kiroDriver, config: { ...KIRO_DEFAULT_CONFIG }, executable: "kiro-cli", protocol: 1, agentArgs: KIRO_ARGS });
  try {
    const { session, events } = await rig.open();
    const own = await session.createThread({ cwd: rig.cwd, policy: { interaction: "default", cwd: rig.cwd } });
    assert.deepEqual(clientRequests(rig.harness.frames, "session/set_config_option"), [], "the driver set autopilot for a policy that named no mode");
    // The fake Kiro starts its sessions with autopilot on: Kiro acts without asking.
    assert.equal(own.appliedConfig?.["autopilot"], "on");
    assert.deepEqual(own.effectiveMode, { mode: "full_access", source: "harness" });
    // The user turns autopilot off: the thread reports Kiro asking first.
    await session.startTurn({ threadId: own.id, clientTurnKey: "k1", intent: "start", content: [{ type: "text", text: "Go" }], config: { autopilot: "off" } });
    const native = await rig.nextTurn();
    const reports = events.flatMap((event) => (event.body.type === "thread.upsert" && event.body.thread.id === own.id && event.body.thread.effectiveMode !== undefined ? [event.body.thread.effectiveMode] : []));
    assert.deepEqual(reports.at(-1), { mode: "approval_required", source: "harness" });
    await native.complete();
    const supervised = await session.createThread({ cwd: rig.cwd, policy: rig.policy("approval_required") });
    assert.deepEqual(supervised.effectiveMode, { mode: "approval_required", interaction: "default", source: "host" });
  } finally {
    await rig.cleanup();
  }
});
