// Muse's slash commands: the session's user-invocable skills (`skill/list`),
// run with the `skill` input part.

import assert from "node:assert/strict";
import { test } from "node:test";
import { museRig, policy, until } from "./rig.ts";

test("a thread reports its skills as commands; /skill sends Muse's skill part, and any other text goes as it is", async () => {
  const rig = await museRig();
  try {
    const opened = await rig.open();
    const thread = await opened.session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd) });
    const listed = await until(() => opened.bodies("commands.updated").at(-1), "commands.updated");
    assert.deepEqual(listed.commands, [{ name: "fix-bug", description: "Fix a bug", argumentHint: "<issue>", source: "project" }]);
    const inputOf = async (text: string): Promise<unknown> => {
      const started = await opened.session.startTurn({ threadId: thread.id, clientTurnKey: text, intent: "start", content: [{ type: "text", text }] });
      await (await rig.nextTurn()).complete();
      await until(() => opened.bodies("turn.terminal").find((body) => started.status === "accepted" && body.turnId === started.turnId), "the turn's end");
      return (rig.requests("turn/start").at(-1) as { input: unknown }).input;
    };
    assert.deepEqual(await inputOf("/fix-bug 42"), [{ type: "skill", selector: "fix-bug", arguments: "42" }]);
    assert.deepEqual(await inputOf("/nope 42"), [{ type: "text", text: "/nope 42" }]);
  } finally {
    await rig.cleanup();
  }
});
