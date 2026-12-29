// The Pi driver's `plugins: false`: Pi starts without its user's extensions
// and keeps its built-in ones and the driver's bridge.

import assert from "node:assert/strict";
import { test } from "node:test";
import { openPiTestRig, policy } from "./rig.ts";

const BUILT_IN = ["--no-extensions", "--extension", "builtin:mcp", "--extension", "builtin:llama.cpp", "--extension", "builtin:codemode", "--extension", "builtin:tool-search"];

for (const plugins of [false, true, undefined]) {
  test(`plugins ${String(plugins)}: a thread's Pi and the commands list start ${plugins === false ? "without the user's extensions" : "as the user set Pi up"}`, async () => {
    const rig = await openPiTestRig({ config: plugins === undefined ? {} : { plugins } });
    try {
      const { session } = await rig.open();
      await session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd) });
      const args = rig.host.spawns.at(-1)!.args!;
      const bridge = args.lastIndexOf("--extension");
      assert.match(args[bridge + 1]!, /ari-pi-bridge\.ts$/);
      assert.deepEqual(args.slice(args.indexOf("--no-extensions") === -1 ? bridge : args.indexOf("--no-extensions"), bridge), plugins === false ? BUILT_IN : []);
      await rig.instance.workspace!.snapshot(rig.cwd);
      assert.deepEqual(rig.host.spawns.at(-1)!.args, ["--mode", "rpc", "--no-session", "--no-mcp", ...(plugins === false ? BUILT_IN : [])]);
    } finally {
      await rig.close();
    }
  });
}
