// fx's quirks: its launch command, a model option that depends on the
// provider option, kept on every option list fx sends, and its permission
// modes, which the driver sets for a host's mode.

import assert from "node:assert/strict";
import { test } from "node:test";
import { FX_DEFAULT_CONFIG, fxDriver } from "../../../src/drivers/fx/index.ts";
import type { ConfigOption } from "../../../src/index.ts";
import { isAriError } from "../../../src/index.ts";
import type { FakeNativeTurn } from "../acp/harness.ts";
import { openRig, until } from "../acp/rig.ts";
import { FX_MODES_0_0_13, FX_MODES_0_0_14, FX_OPTIONS_V1 } from "./fixtures.ts";

function setModes(frames: ReadonlyArray<{ from: string; message: unknown }>): string[] {
  return frames
    .filter((frame) => frame.from === "client" && (frame.message as { method?: string }).method === "session/set_mode")
    .map((frame) => (frame.message as { params: { modeId: string } }).params.modeId);
}

test("fx: a host's mode puts fx in its matching mode before the prompt, even one fx reports already when the session opens; fx 0.0.13 has no full-access mode", async () => {
  const rig = await openRig({ name: "fx-0.0.13-modes", driver: fxDriver, config: { ...FX_DEFAULT_CONFIG }, executable: "fx", protocol: 1, agentArgs: ["--modes", JSON.stringify(FX_MODES_0_0_13)] });
  try {
    const { session, waitFor } = await rig.open();
    // Before any thread, the modes fx is known to offer are declared; fx 0.0.13 then shows it has no full-access mode.
    const declared = (): Array<[string, boolean]> => Object.entries(session.capabilities().runtimePolicy.modes).map(([mode, support]) => [mode, support.supported]);
    assert.deepEqual(declared(), [["read_only", false], ["approval_required", true], ["auto_accept_edits", false], ["auto", true], ["full_access", true]]);
    // fx 0.0.13 reports ask on a new session but enforces its saved default until a client sets the mode, so ask is set anyway.
    const supervised = await session.createThread({ cwd: rig.cwd, policy: rig.policy("approval_required") });
    assert.deepEqual(setModes(rig.harness.frames), ["ask"]);
    assert.deepEqual(supervised.effectiveMode, { mode: "approval_required", interaction: "default", source: "host" });
    await waitFor((event) => event.body.type === "capabilities.updated" && !event.body.capabilities.runtimePolicy.modes.full_access.supported, "capabilities.updated without full_access");
    assert.deepEqual(declared(), [["read_only", false], ["approval_required", true], ["auto_accept_edits", false], ["auto", true], ["full_access", false]]);
    // A turn that names the mode fx is in sends nothing; one that names auto sets fx 0.0.13's `code`.
    const turn = async (key: string, mode: "approval_required" | "auto"): Promise<string | null> => {
      const started = await session.startTurn({ threadId: supervised.id, clientTurnKey: key, intent: "start", content: [{ type: "text", text: key }], policy: rig.policy(mode) });
      const native = (await rig.nextTurn()) as FakeNativeTurn;
      await native.complete();
      await waitFor((event) => event.body.type === "turn.terminal" && event.turnId === (started.status === "accepted" ? started.turnId : ""), key);
      return native.mode;
    };
    assert.equal(await turn("same", "approval_required"), "ask");
    assert.equal(await turn("auto", "auto"), "code");
    assert.deepEqual(setModes(rig.harness.frames), ["ask", "code"]);
    await assert.rejects(session.createThread({ cwd: rig.cwd, policy: rig.policy("full_access") }), (error) => isAriError(error, "unsupported") && /ask, code/.test(error.message));
    // Without a mode, the thread reports fx's own, mapped.
    const own = await session.createThread({ cwd: rig.cwd, policy: { interaction: "default", cwd: rig.cwd } });
    assert.deepEqual(own.effectiveMode, { mode: "approval_required", interaction: "default", source: "harness" });
  } finally {
    await rig.cleanup();
  }
  const later = await openRig({ name: "fx-0.0.14-modes", driver: fxDriver, config: { ...FX_DEFAULT_CONFIG }, executable: "fx", protocol: 1, agentArgs: ["--modes", JSON.stringify(FX_MODES_0_0_14)] });
  try {
    const { session } = await later.open();
    const unattended = await session.createThread({ cwd: later.cwd, policy: later.policy("full_access") });
    const automatic = await session.createThread({ cwd: later.cwd, policy: later.policy("auto") });
    assert.deepEqual(setModes(later.harness.frames), ["full-access", "auto"]);
    assert.deepEqual(unattended.effectiveMode, { mode: "full_access", interaction: "default", source: "host" });
    assert.deepEqual(automatic.effectiveMode, { mode: "auto", interaction: "default", source: "host" });
  } finally {
    await later.cleanup();
  }
});

test("fx runs `fx acp` and exposes a provider select and a model select that depends on it", async () => {
  const rig = await openRig({ name: "fx", driver: fxDriver, config: { ...FX_DEFAULT_CONFIG }, executable: "fx", protocol: 1, agentArgs: ["--config-options", JSON.stringify(FX_OPTIONS_V1)] });
  try {
    const { session, events } = await rig.open();
    const runtime = rig.host.spawns.find((spawn) => spawn.purpose === "runtime")!;
    assert.equal(runtime.command, "fx");
    assert.deepEqual(runtime.args, ["acp"]);
    const thread = await session.createThread({ cwd: rig.cwd, policy: rig.policy(), config: { provider: "anthropic" } });
    assert.equal(thread.appliedConfig?.["provider"], "anthropic");
    const lists = await until(() => {
      const found = events.flatMap((event) => (event.body.type === "config.updated" ? [event.body.options] : []));
      return found.length >= 3 ? found : undefined;
    }, "the option lists fx sent: on session/new, on set_config_option, and in its config_option_update");
    for (const options of lists) {
      const provider = options.find((option: ConfigOption) => option.id === "provider")!;
      const model = options.find((option: ConfigOption) => option.id === "model")!;
      assert.equal(provider.type, "select");
      assert.deepEqual(provider.values?.map((value) => value.id), ["openai", "anthropic"]);
      assert.equal(model.type, "select");
      assert.equal(model.category, "model");
      assert.deepEqual(model.dependsOn, ["provider"]);
      assert.equal(provider.dependsOn, undefined);
    }
  } finally {
    await rig.cleanup();
  }
});
