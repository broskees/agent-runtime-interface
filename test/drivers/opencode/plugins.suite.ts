// The OpenCode driver's `plugins: false`: how each generation's server starts
// without its user's plugins.

import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakeHost } from "../../../src/conformance/index.ts";
import { opencodeDriver } from "../../../src/drivers/opencode/index.ts";
import type { OpencodeConfig } from "../../../src/drivers/opencode/index.ts";
import { isAriError } from "../../../src/index.ts";
import { withoutUserPlugins } from "../../../src/drivers/opencode/server.ts";
import { openOpencodeTestRig, policy } from "./rig.ts";

const SERVE = ["serve", "--hostname", "127.0.0.1", "--port", "0"];

for (const generation of [1, 2] as const) {
  for (const plugins of [false, undefined]) {
    test(`${generation}.x: plugins ${String(plugins)} starts the server ${plugins === false ? "without the user's plugins" : "as the user set OpenCode up"}`, async () => {
      const rig = await openOpencodeTestRig({ generation, config: plugins === undefined ? {} : { plugins } });
      try {
        const { session } = await rig.open();
        await session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd) });
        const servers = rig.host.spawns.filter((spawn) => spawn.args?.[0] === "serve");
        assert.ok(servers.length > 0);
        for (const { args, env } of servers) {
          assert.deepEqual(args, generation === 1 && plugins === false ? [...SERVE, "--pure"] : SERVE);
          assert.equal(env?.["OPENCODE_CONFIG_CONTENT"], generation === 2 && plugins === false ? '{"plugins":["-*","opencode.*"]}' : undefined);
        }
      } finally {
        await rig.close();
      }
    });
  }
}

test("2.x: the entries go after the ones the instance's own config content holds; content that is no JSON object is refused", () => {
  assert.deepEqual(withoutUserPlugins(2, { OPENCODE_CONFIG_CONTENT: '{"model":"a/b","plugins":["acme"]}' }).env, { OPENCODE_CONFIG_CONTENT: '{"model":"a/b","plugins":["acme","-*","opencode.*"]}' });
  assert.throws(() => withoutUserPlugins(2, { OPENCODE_CONFIG_CONTENT: "// a comment\n{}" }), (error: unknown) => isAriError(error) && error.code === "validation");
});

test("a server someone else runs is refused beside plugins: false", async () => {
  const config = { ...opencodeDriver.defaultConfig(), serverUrl: "http://127.0.0.1:4096", plugins: false };
  const host = createFakeHost<OpencodeConfig>({ config });
  await assert.rejects(opencodeDriver.create(host, { instanceId: "external", config, environment: {} }), (error: unknown) => isAriError(error) && error.code === "validation");
  assert.deepEqual(host.spawns, []);
});
