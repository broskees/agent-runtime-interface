// OpenCode's slash commands: `command.list`, and `session.command` for a name
// on that list.

import assert from "node:assert/strict";
import { test } from "node:test";
import { isAriError } from "../../../src/index.ts";
import { openOpencodeTestRig, policy } from "./rig.ts";

for (const generation of [1, 2] as const) {
  test(`${generation}.x: workspace.snapshot lists the server's commands without their templates`, async () => {
    const rig = await openOpencodeTestRig({ generation });
    try {
      const { commands } = await rig.instance.workspace!.snapshot(rig.cwd);
      const source = generation === 1 ? { source: "command" } : {};
      assert.deepEqual(commands, [{ name: "fix-tests", description: "Fix failing tests", ...source }, { name: "quiet", ...source }]);
    } finally {
      await rig.close();
    }
  });

  test(`${generation}.x: /name runs the command and its turn is the host's; an unknown name is a prompt`, async () => {
    const rig = await openOpencodeTestRig({ generation });
    try {
      const { session, events } = await rig.open();
      const thread = await session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd) });
      const run = async (text: string): Promise<void> => {
        const starting = session.startTurn({ threadId: thread.id, clientTurnKey: text, intent: "start", content: [{ type: "text", text }] });
        const native = await rig.nextTurn();
        const started = await starting;
        assert.equal(started.status, "accepted");
        if (started.status !== "accepted") return;
        const opened = await rig.until(events, (event) => (event.body.type === "turn.upsert" && event.body.turn.id === started.turnId ? event.body.turn : undefined), "the turn");
        assert.deepEqual([opened.origin, opened.clientTurnKey], ["user", text]);
        await native.complete();
        assert.equal((await rig.terminal(events, started.turnId)).status, "completed");
      };
      await run("/fix-tests in the parser");
      assert.deepEqual(rig.world.commands, [generation === 1 ? { command: "fix-tests", arguments: "in the parser" } : { name: "fix-tests", text: "in the parser" }]);
      await run("/nope");
      assert.equal(rig.world.commands.length, 1);
    } finally {
      await rig.close();
    }
  });
}

test("2.x: a command that sends no prompt is a turn that ends at once", async () => {
  const rig = await openOpencodeTestRig({ generation: 2 });
  try {
    const { session, events } = await rig.open();
    const thread = await session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd) });
    const started = await session.startTurn({ threadId: thread.id, clientTurnKey: "quiet", intent: "start", content: [{ type: "text", text: "/quiet" }] });
    assert.equal(started.status, "accepted");
    if (started.status === "accepted") assert.equal((await rig.terminal(events, started.turnId)).status, "completed");
  } finally {
    await rig.close();
  }
});

test("1.x: a command the server refuses rejects the turn and leaves the thread free", async () => {
  const rig = await openOpencodeTestRig({ generation: 1 });
  try {
    const { session } = await rig.open();
    const thread = await session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd) });
    await assert.rejects(session.startTurn({ threadId: thread.id, clientTurnKey: "quiet", intent: "start", content: [{ type: "text", text: "/quiet" }] }), (error) => isAriError(error));
    const starting = session.startTurn({ threadId: thread.id, clientTurnKey: "after", intent: "start", content: [{ type: "text", text: "Hello" }] });
    await (await rig.nextTurn()).complete();
    assert.equal((await starting).status, "accepted");
  } finally {
    await rig.close();
  }
});
