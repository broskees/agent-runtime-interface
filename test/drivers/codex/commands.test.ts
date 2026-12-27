// Codex's slash commands: `/review` and the user's skills, through the
// app-server calls Codex documents for them.

import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { codexRig, policy } from "./rig.ts";
import type { CodexTestRig } from "./rig.ts";

let rig: CodexTestRig;
beforeEach(async () => {
  rig = await codexRig();
});
afterEach(() => rig.cleanup());

test("workspace.snapshot lists /review and the folder's enabled skills", async () => {
  const { commands } = await rig.instance.workspace!.snapshot(rig.cwd);
  assert.deepEqual(commands.map(({ name, source }) => [name, source]), [["review", "builtin"], ["fix-bug", "user"]]);
  assert.equal(commands[1]!.description, "The fix-bug skill");
  assert.deepEqual(rig.requests("skills/list").at(-1), { cwds: [rig.cwd] });
});

test("/review starts Codex's reviewer in the turn's mode, model and effort, and its turn carries the host's key", async () => {
  const opened = await rig.open();
  const thread = await opened.session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd, "full_access") });
  const started = await opened.session.startTurn({ threadId: thread.id, clientTurnKey: "review-1", intent: "start", content: [{ type: "text", text: "/review" }], policy: policy(rig.cwd, "approval_required"), config: { model: "gpt-5-codex", reasoningEffort: "high" } });
  assert.equal(started.status, "accepted");
  const turnId = started.status === "accepted" ? started.turnId : "";
  await opened.until(() => opened.bodies("turn.terminal").find((body) => body.turnId === turnId), "the review's end");
  assert.deepEqual(rig.requests("review/start").at(-1)!["target"], { type: "uncommittedChanges" });
  const settings = rig.requests("thread/settings/update").at(-1)!;
  assert.deepEqual([settings["model"], settings["effort"], settings["approvalPolicy"]], ["gpt-5-codex", "high", "untrusted"]);
  assert.equal(rig.requests("turn/start").length, 0);
  assert.equal(opened.bodies("turn.upsert").find((body) => body.turn.id === turnId)?.turn.clientTurnKey, "review-1");

  await opened.session.startTurn({ threadId: thread.id, clientTurnKey: "review-2", intent: "start", content: [{ type: "text", text: "/review only the parser" }] });
  assert.deepEqual(rig.requests("review/start").at(-1)!["target"], { type: "custom", instructions: "only the parser" });
});

test("/skill sends the skill item; a disabled or unknown name, and a path, go as the user wrote them", async () => {
  const opened = await rig.open();
  const thread = await opened.session.createThread({ cwd: rig.cwd, policy: policy(rig.cwd) });
  const inputOf = async (text: string): Promise<unknown> => {
    const started = await opened.session.startTurn({ threadId: thread.id, clientTurnKey: text, intent: "start", content: [{ type: "text", text }] });
    const native = await rig.nextTurn();
    await native.complete();
    await opened.until(() => opened.bodies("turn.terminal").find((body) => started.status === "accepted" && body.turnId === started.turnId), "the turn's end");
    return rig.requests("turn/start").at(-1)!["input"];
  };
  assert.deepEqual(await inputOf("/fix-bug in the parser"), [
    { type: "text", text: "$fix-bug in the parser", text_elements: [] },
    { type: "skill", name: "fix-bug", path: "/skills/fix-bug/SKILL.md" },
  ]);
  for (const text of ["/retired now", "/nope", "/usr/bin is full"]) assert.deepEqual(await inputOf(text), [{ type: "text", text, text_elements: [] }]);
});
