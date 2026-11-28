// Grok's quirks: its permission mode on its command line, fixed for the
// session's one process by the first thread; a probe that never starts the
// updater; and inherited xAI keys passed through unless the host strips them.

import assert from "node:assert/strict";
import { test } from "node:test";
import { GROK_ACP_ARGS, GROK_DEFAULT_CONFIG, GROK_LAUNCH_ARGS, grokDriver } from "../../../src/drivers/grok/index.ts";
import type { RuntimePolicy } from "../../../src/index.ts";
import { isAriError } from "../../../src/index.ts";
import type { FakeNativeTurn } from "../acp/harness.ts";
import { openRig, until } from "../acp/rig.ts";

/** The arguments of each Grok process the rig's host started, in order. */
function runtimeArgs(rig: { host: { spawns: ReadonlyArray<{ purpose?: string | undefined; args?: readonly string[] | undefined }> } }): Array<readonly string[]> {
  return rig.host.spawns.filter((spawn) => spawn.purpose === "runtime").map((spawn) => spawn.args ?? []);
}

function clientMethods(frames: ReadonlyArray<{ from: string; message: unknown }>, method: string): number {
  return frames.filter((frame) => frame.from === "client" && (frame.message as { method?: string }).method === method).length;
}

test("grok runs `grok agent stdio` with no mode named, probes with the updater off, and passes on an inherited XAI_API_KEY unless the host strips it", async () => {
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
      const { session } = await rig.open();
      const own = await session.createThread({ cwd: rig.cwd, policy: { interaction: "default", cwd: rig.cwd } });
      // No mode named: Grok runs in the permission mode the user configured, and says nothing of it.
      assert.deepEqual(runtimeArgs(rig), [["agent", "stdio"]]);
      assert.deepEqual(GROK_ACP_ARGS, ["agent", "stdio"]);
      assert.deepEqual(own.effectiveMode, { source: "harness" });
      const runtime = rig.host.spawns.find((spawn) => spawn.purpose === "runtime")!;
      assert.equal(runtime.command, "grok");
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

test("grok: a session's first thread decides Grok's launch, in its mode's arguments, before the thread's session exists", async () => {
  const expected: Array<[string, readonly string[]]> = [
    ["approval_required", ["--permission-mode", "default", "agent", "stdio"]],
    ["auto", ["--permission-mode", "auto", "agent", "stdio"]],
    ["full_access", ["agent", "--always-approve", "stdio"]],
  ];
  assert.deepEqual(Object.entries(GROK_LAUNCH_ARGS), expected);
  const rig = await openRig({ name: "grok-launch", driver: grokDriver, config: { ...GROK_DEFAULT_CONFIG }, executable: "grok", protocol: 1 });
  try {
    for (const [mode, args] of expected) {
      const { session } = await rig.open();
      const before = runtimeArgs(rig).length;
      const thread = await session.createThread({ cwd: rig.cwd, policy: rig.policy(mode) });
      // The session opened Grok with no mode named; the first thread's mode restarts it with that mode's arguments.
      assert.deepEqual(runtimeArgs(rig).slice(before - 1), [["agent", "stdio"], args], mode);
      assert.deepEqual(thread.effectiveMode, { mode, interaction: "default", source: "host" });
    }
    assert.equal(clientMethods(rig.harness.frames, "session/set_mode"), 0, "Grok's ACP modes play no part");
  } finally {
    await rig.cleanup();
  }
});

test("grok: auto_accept_edits, read_only and the plan interaction are refused with unsupported, before anything starts", async () => {
  const rig = await openRig({ name: "grok-refused", driver: grokDriver, config: { ...GROK_DEFAULT_CONFIG }, executable: "grok", protocol: 1 });
  try {
    const { session } = await rig.open();
    const refusals: Array<[RuntimePolicy, string]> = [
      [rig.policy("auto_accept_edits"), "runtimePolicy.modes.auto_accept_edits"],
      [rig.policy("read_only"), "runtimePolicy.modes.read_only"],
      [{ ...rig.policy("approval_required"), interaction: "plan" }, "runtimePolicy.interactionModes"],
    ];
    for (const [policy, capability] of refusals) {
      await assert.rejects(session.createThread({ cwd: rig.cwd, policy }), (error) => isAriError(error, "unsupported") && error.callError.code === "unsupported" && error.callError.capability === capability, capability);
    }
    assert.equal(runtimeArgs(rig).length, 1, "no Grok started for a refused mode");
    assert.equal(clientMethods(rig.harness.frames, "session/new"), 0);
    // The refusals decided nothing: the first thread that runs still picks the launch.
    await session.createThread({ cwd: rig.cwd, policy: rig.policy("auto") });
    assert.deepEqual(runtimeArgs(rig).at(-1), GROK_LAUNCH_ARGS["auto"]);
  } finally {
    await rig.cleanup();
  }
});

test("grok: the mode is fixed for the session's Grok process: another mode on a thread, resume, fork or turn is refused naming the session's, the same mode and none are fine, and a restart relaunches the same", async () => {
  const rig = await openRig({ name: "grok-fixed", driver: grokDriver, config: { ...GROK_DEFAULT_CONFIG }, executable: "grok", protocol: 1, agentArgs: ["--fork"] });
  try {
    const { session, waitFor } = await rig.open();
    const thread = await session.createThread({ cwd: rig.cwd, policy: rig.policy("approval_required") });
    const fixed = (error: unknown): boolean => isAriError(error, "unsupported") && error.callError.code === "unsupported" && error.callError.capability === "runtimePolicy.switchInSession" && /started in approval_required/.test(error.message);
    await assert.rejects(session.createThread({ cwd: rig.cwd, policy: rig.policy("full_access") }), fixed);
    await assert.rejects(session.resumeThread({ native: { handle: thread.handle! }, policy: rig.policy("auto") }), fixed);
    await assert.rejects(session.forkThread!({ threadId: thread.id, at: { type: "latest" }, policy: rig.policy("full_access") }), fixed);
    assert.deepEqual(
      await session.startTurn({ threadId: thread.id, clientTurnKey: "switch", intent: "start", content: [{ type: "text", text: "Go" }], policy: rig.policy("auto") }),
      { status: "unsupported", capability: "runtimePolicy.switchInSession" },
    );
    assert.equal(clientMethods(rig.harness.frames, "session/prompt"), 0);
    // The same mode, and none, run in the session's process; a thread that names none reports the launch's mode.
    const same = await session.createThread({ cwd: rig.cwd, policy: rig.policy("approval_required") });
    assert.deepEqual(same.effectiveMode, { mode: "approval_required", interaction: "default", source: "host" });
    const own = await session.createThread({ cwd: rig.cwd, policy: { interaction: "default", cwd: rig.cwd } });
    assert.deepEqual(own.effectiveMode, { mode: "approval_required", interaction: "default", source: "harness" });
    assert.equal(runtimeArgs(rig).length, 2, "one restart, for the first thread");
    // A restarted Grok starts with the session's arguments again.
    const started = await session.startTurn({ threadId: thread.id, clientTurnKey: "k1", intent: "start", content: [{ type: "text", text: "First" }], policy: rig.policy("approval_required") });
    assert.equal(started.status, "accepted");
    await rig.nextTurn();
    await session.interruptTurn({ turnId: started.status === "accepted" ? started.turnId : "", restartRuntime: true });
    await waitFor((event) => event.body.type === "turn.terminal", "the interrupted turn");
    await session.startTurn({ threadId: thread.id, clientTurnKey: "k2", intent: "start", content: [{ type: "text", text: "Second" }] });
    await (await rig.nextTurn()).complete();
    assert.deepEqual(runtimeArgs(rig).at(-1), GROK_LAUNCH_ARGS["approval_required"]);
    assert.equal(session.capabilities().runtimePolicy.switchInSession, false);
  } finally {
    await rig.cleanup();
  }
  // A session that started with no mode named runs Grok's own: naming one later is refused.
  const own = await openRig({ name: "grok-fixed-none", driver: grokDriver, config: { ...GROK_DEFAULT_CONFIG }, executable: "grok", protocol: 1 });
  try {
    const { session } = await own.open();
    await session.createThread({ cwd: own.cwd, policy: { interaction: "default", cwd: own.cwd } });
    await assert.rejects(
      session.createThread({ cwd: own.cwd, policy: own.policy("approval_required") }),
      (error) => isAriError(error, "unsupported") && error.callError.code === "unsupported" && error.callError.capability === "runtimePolicy.switchInSession" && /no mode named/.test(error.message),
    );
    assert.deepEqual(runtimeArgs(own), [["agent", "stdio"]]);
  } finally {
    await own.cleanup();
  }
});

test("grok: under auto every permission request reaches the host, which answers it; under full_access the driver answers one itself", async () => {
  const rig = await openRig({ name: "grok-auto", driver: grokDriver, config: { ...GROK_DEFAULT_CONFIG }, executable: "grok", protocol: 1 });
  try {
    for (const mode of ["auto", "full_access"] as const) {
      const { session, events, waitFor } = await rig.open();
      const thread = await session.createThread({ cwd: rig.cwd, policy: rig.policy(mode) });
      await session.startTurn({ threadId: thread.id, clientTurnKey: mode, intent: "start", content: [{ type: "text", text: "Run it" }] });
      const native = (await rig.nextTurn()) as FakeNativeTurn;
      // Under auto, Grok asks only about what its classifier refused.
      const handle = await native.requestApproval({ kind: "command", command: ["rm", "-rf", "build"], options: [{ optionId: "allow", label: "Allow", decision: "accept" }, { optionId: "deny", label: "Deny", decision: "decline" }] });
      if (mode === "auto") {
        const pending = await waitFor((event) => event.body.type === "request.upsert" && event.body.request.status === "pending", "the request reaching the host");
        assert.deepEqual(await handle.replies(), [], "the driver did not answer it");
        await session.respond({ requestId: pending.body.type === "request.upsert" ? pending.body.request.id : "", responseKey: "r1", optionId: "deny" });
        assert.equal(await handle.nextReply(), "deny");
      } else {
        assert.equal(await handle.nextReply(), "allow", "the driver answered with the narrowest accepting option");
        await until(() => (events.some((event) => event.body.type === "request.upsert" && event.body.request.status === "resolved") ? true : undefined), "the resolved request");
        assert.ok(!events.some((event) => event.body.type === "request.upsert" && event.body.request.status === "pending"));
      }
      await native.complete();
      await waitFor((event) => event.body.type === "turn.terminal", "turn.terminal");
    }
  } finally {
    await rig.cleanup();
  }
});

test("grok: approval_required, auto and full_access are declared native before the first thread, the rest off, and Grok's ACP session modes are never set or read", async () => {
  // Grok's ACP session modes carry its reasoning effort, not its permission mode.
  const efforts = JSON.stringify({ currentModeId: "high", availableModes: [{ id: "low", name: "Low" }, { id: "high", name: "High" }] });
  const rig = await openRig({ name: "grok-declared", driver: grokDriver, config: { ...GROK_DEFAULT_CONFIG }, executable: "grok", protocol: 1, agentArgs: ["--modes", efforts] });
  try {
    const { session } = await rig.open();
    const declared = session.capabilities();
    assert.deepEqual(declared.runtimePolicy, {
      modes: {
        read_only: { supported: false, enforcement: "native" },
        approval_required: { supported: true, enforcement: "native" },
        auto_accept_edits: { supported: false, enforcement: "native" },
        auto: { supported: true, enforcement: "native" },
        full_access: { supported: true, enforcement: "native" },
      },
      interactionModes: ["default"],
      switchInSession: false,
    });
    assert.equal(declared.sessions.switchRuntimeMode, false);
    const own = await session.createThread({ cwd: rig.cwd, policy: { interaction: "default", cwd: rig.cwd } });
    assert.deepEqual(own.effectiveMode, { source: "harness" }, "an effort is not a permission mode");
    assert.deepEqual(session.capabilities().runtimePolicy, declared.runtimePolicy, "the thread changed nothing");
    assert.equal(clientMethods(rig.harness.frames, "session/set_mode"), 0);
  } finally {
    await rig.cleanup();
  }
});
