// Replays the committed captures without agy, a credential or a network call.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { scanRecordingText } from "../../../scripts/check-recordings.ts";
import { REPO_ROOT } from "../../helpers/spec.ts";
import { replayAntigravity } from "../../recordings/antigravity/replay.ts";
import { readRecording } from "../../recordings/format.ts";
import { SCENARIO_NAMES } from "../../recordings/scenarios.ts";
import type { ScenarioRun } from "../../recordings/scenarios.ts";
import { NEUTRAL_TIME, PLACEHOLDERS } from "../../recordings/sanitiser.ts";

const DIRECTORY = path.join(REPO_ROOT, "test", "drivers", "antigravity", "recordings");

test("the live Antigravity recordings cover exactly the shared scenarios", () => {
  assert.deepEqual(fs.readdirSync(DIRECTORY).sort(), SCENARIO_NAMES.map((name) => `${name}.ndjson`).sort());
});

for (const scenario of SCENARIO_NAMES) {
  test(`${scenario}: the live agy 1.5.17 capture replays with all scenario assertions`, async () => {
    const file = path.join(DIRECTORY, `${scenario}.ndjson`);
    const recording = await readRecording(file); // Verifies the body checksum; a missing file fails.
    const { recorded, sha256: _sha256, ...header } = recording.header;
    assert.deepEqual(header, { type: "header", format: "1.0", driver: "antigravity", vendor: "antigravity-cli", vendorVersion: "1.5.17", sdk: "acp", sdkVersion: "schema-v2.0.0-beta.3", model: "gemini-4-hydrogen", scenario, source: "live" });
    assert.match(recorded, /^\d{4}-\d{2}-\d{2}$/);
    const text = fs.readFileSync(file, "utf8");
    assert.deepEqual(scanRecordingText(text, file), []);
    assert.doesNotMatch(text, /"sessionId":"(?!<AGY_ID_\d+>")|"toolCallId":"(?!<AGY_ID_\d+>")/);
    if (scenario === "approval_allowed") {
      assert.deepEqual([...text.matchAll(/(?:Created|Completed) At: (\S+?)(?=\\r|\\n|")/g)].map((match) => match[1]), Array(4).fill(NEUTRAL_TIME.iso));
    }

    // Each process has its own config; resume must re-establish medium.
    const config = new Map<unknown, Map<string, string>>();
    let prompts = 0;
    let catalogs = 0;
    for (const { frame, line } of recording.frames) {
      const message = frame["message"] as {
        method?: string;
        result?: { models?: { currentModelId: string; availableModels: Array<{ modelId: string }> }; _meta?: { antigravity?: { tier?: unknown } }; configOptions?: Array<{ id: string; currentValue: string }> };
      } | undefined;
      if (frame.dir === "in" && message?.result?.models !== undefined) {
        const { models, _meta } = message.result;
        assert.deepEqual(models.availableModels.map(({ modelId }) => modelId), [models.currentModelId], `${file}:${line}`);
        assert.deepEqual(_meta?.antigravity?.tier, { name: PLACEHOLDERS.plan, id: PLACEHOLDERS.plan, upgradeUri: "" }, `${file}:${line}`);
        catalogs++;
      }
      if (frame.dir === "in" && message?.result?.configOptions !== undefined) {
        config.set(frame["proc"], new Map(message.result.configOptions.map(({ id, currentValue }) => [id, currentValue])));
      }
      if (frame.dir === "out" && message?.method === "session/prompt") {
        assert.equal(config.get(frame["proc"])?.get("model"), header.model, `${file}:${line}`);
        assert.equal(config.get(frame["proc"])?.get("thought_level"), "medium", `${file}:${line}`);
        prompts++;
      }
    }
    assert.equal(catalogs, scenario === "resume" ? 2 : 1);
    const { run, replay } = await replayAntigravity(recording, { env: {}, user: "offline-replay" });
    assert.equal(run.scenario.name, scenario);
    assert.equal(prompts, run.scenario.prompts.length);
    assert.deepEqual(replay.sequencer.recording, recording);
    if (scenario === "approval_allowed" || scenario === "approval_denied") {
      assertCommandSubject(recording.frames, run);
      assertToolIdentity(recording.frames, run);
    }
  });
}

/**
 * agy 1.5.17 asks to run its shell tool, `run_command`, with the whole command
 * in `rawInput.CommandLine` and no `Cwd`. The host must see that command as
 * one string, in the thread's directory, beside the agent's input untouched;
 * without it a host that requires a command to approve one refuses with no
 * prompt. The scenario checks in replayAntigravity already prove the host's
 * allow-once or decline reached agy as a recorded outbound frame.
 */
function assertCommandSubject(frames: ReadonlyArray<{ frame: { [key: string]: unknown } }>, run: ScenarioRun): void {
  const asked = frames.flatMap(({ frame }) => {
    const message = frame["message"] as { method?: string; params?: { toolCall?: { kind?: string; name?: string; title?: string; rawInput?: { [key: string]: unknown } } } } | undefined;
    return frame["dir"] === "in" && message?.method === "session/request_permission" ? [message.params!.toolCall!] : [];
  });
  assert.equal(asked.length, 1, "agy asked once");
  const toolCall = asked[0]!;
  assert.equal(toolCall.kind, "execute");
  assert.equal(toolCall.name, "run_command");
  assert.equal(typeof toolCall.rawInput?.["CommandLine"], "string");
  assert.equal(Object.hasOwn(toolCall.rawInput!, "Cwd"), false, "agy 1.5.17 leaves Cwd out");

  const threadCwd = run.events.flatMap((event) => (event.body.type === "thread.upsert" && event.body.thread.id === run.threadId && event.body.thread.cwd !== undefined ? [event.body.thread.cwd] : []))[0];
  assert.ok(threadCwd !== undefined && threadCwd !== "", "the thread has a working directory");
  const commands = run.requests.filter((entry) => entry.request.kind === "command");
  assert.equal(commands.length, 1, "one command request reached the host");
  const subject = commands[0]!.request.subject;
  assert.deepEqual(subject?.command, [toolCall.rawInput!["CommandLine"]], "the entire CommandLine, as one string");
  assert.deepEqual(subject?.command, [run.scenario.command], "the scenario's own command");
  assert.equal(subject?.cwd, threadCwd, "no Cwd: the thread's directory");
  assert.deepEqual(subject?.tool, { name: toolCall.title, input: toolCall.rawInput }, "the agent's input, untouched");
  assert.notEqual(commands[0]!.optionId, undefined, "the host answered");
}

/**
 * agy 1.5.17's `run_command` call, frame by frame as the capture has it: its
 * `name` is the programmatic name and its `title` the command line. The
 * call's item keeps the call id as its native id, `run_command` as its
 * `tool.name` whatever the title says, and the latest `rawInput` and
 * `rawOutput` as its `tool.input` and `tool.result`. ACP has no field that names a tool's MCP server, and agy sends
 * none, so the item names no server.
 */
function assertToolIdentity(frames: ReadonlyArray<{ frame: { [key: string]: unknown } }>, run: ScenarioRun): void {
  const sent = new Map<string, { name?: string; title?: string; rawInput?: unknown; rawOutput?: unknown }>();
  for (const { frame } of frames) {
    const message = frame["message"] as { method?: string; params?: { update?: { sessionUpdate?: string; toolCallId?: string; name?: string; title?: string; rawInput?: unknown; rawOutput?: unknown } } } | undefined;
    const update = message?.params?.update;
    if (frame["dir"] !== "in" || message?.method !== "session/update" || update?.toolCallId === undefined) continue;
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") continue;
    const known = sent.get(update.toolCallId) ?? {};
    sent.set(update.toolCallId, {
      ...known,
      ...(update.name === undefined ? {} : { name: update.name }),
      ...(update.title === undefined ? {} : { title: update.title }),
      ...(update.rawInput === undefined ? {} : { rawInput: update.rawInput }),
      ...(update.rawOutput === undefined ? {} : { rawOutput: update.rawOutput }),
    });
  }
  assert.equal(sent.size, 1, "one tool call");
  for (const [toolCallId, call] of sent) {
    assert.equal(call.name, "run_command");
    assert.notEqual(call.title, call.name, "the title is the command line, not the name");
    const itemIds = new Set(run.events.flatMap((event) => (event.body.type === "item.upsert" && event.body.item.native?.id === toolCallId ? [event.body.item.id] : [])));
    assert.equal(itemIds.size, 1, `one item for ${toolCallId}`);
    const item: { [field: string]: unknown } = {};
    for (const event of run.events) {
      if (event.body.type !== "item.upsert" || !itemIds.has(event.body.item.id)) continue;
      for (const [field, value] of Object.entries(event.body.item)) {
        if (value === null) delete item[field];
        else item[field] = value;
      }
    }
    assert.deepEqual(item["native"], { id: toolCallId, strength: "strong" });
    assert.equal(item["title"], call.title);
    assert.ok(call.rawInput !== undefined && call.rawOutput !== undefined, "agy sent the input and the output");
    assert.deepEqual(item["tool"], { name: "run_command", input: call.rawInput, result: call.rawOutput }, "the programmatic name, the input and the result, no server");
  }
}
