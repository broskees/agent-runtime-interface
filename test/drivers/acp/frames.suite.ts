// Checks every recording the ACP suites made in this process against ACP's
// own schema: the conformance runs, every rig (the protocol, rules and flavor
// suites) and the standalone runs. `acp-drivers.test.ts` imports this file
// last, so its test runs after every test that records frames.

import assert from "node:assert/strict";
import { test } from "node:test";
import { checkFrames } from "./frames.ts";
import { ACP_RECORDINGS } from "./harness.ts";

/**
 * How many recordings each test file makes: one per harness or rig, and one
 * per standalone run. A test that adds or removes a recording changes its
 * file's count here, so no recording can bypass the check unnoticed.
 */
const EXPECTED_RECORDINGS: { readonly [source: string]: number } = {
  // One harness per conformance run, shared by its 15 scenarios: the base over v1 and over v2, and the four flavors.
  "test/drivers/acp/conformance-suite.ts": 6,
  // Per driver: the optional members, the missing agent, the status (2 for a release range, 1 for the protocol range),
  // for a release range a CLI below the minimum and the real --version output (1 each), the protocol advisory, resume
  // instructions (2), no driver text, host instructions (2). Four release-range drivers and one protocol-range one: 4 × 12 + 1 × 9.
  "test/drivers/acp/driver-rules.ts": 57,
  // Includes the three runtime-mode tests (the agent's v1 mode, its v2 mode option, a resume without a mode) and the
  // tests that set the agent's mode: on create and on a turn, and a mode the agent lacks (2 each, v1 and v2), the agent's
  // confirmation (2), the declared capabilities (1), an agent without modes (1) and a restart (1).
  "test/drivers/acp/protocol.suite.ts": 43,
  "test/drivers/acp/standalone.suite.ts": 4,
  // Child sessions in v1 and v2 (2), nesting (1), session references that prove nothing (1), both arrival orders (2),
  // a child's permission request (1), a session/load (1), and a flavor that does not advertise subagents, over v1 and v2 (2).
  "test/drivers/acp/subagents.suite.ts": 10,
  // The user's own profile (3), profile instance (2), the host policies (2), rollback (1), the command in both profiles (3), no maintenance (1),
  // agy's own mode (5: its four mode option values and a v1 mode id), a host's mode set through agy's mode option (1),
  // full_access at the client boundary (1), and the modes declared before the first thread (1).
  "test/drivers/antigravity/antigravity.suite.ts": 20,
  // Subagent launches: invoke_subagent, swarm add and the batch form, and calls that launch nothing (1).
  "test/drivers/antigravity/subagents.suite.ts": 1,
  // The dependent model option (1), and a host's mode with fx 0.0.13's modes and fx 0.0.14's (2).
  "test/drivers/fx/fx.suite.ts": 3,
  // `run` and `message` calls of fx's subagent tool (1).
  "test/drivers/fx/subagents.suite.ts": 1,
  // The launch with and without stripping (2), the launch per mode (1), the refused modes (1), the mode fixed per process
  // (2: a session started in a mode, and one started with none), auto and full_access requests (1), and the declared modes (1).
  "test/drivers/grok/grok.suite.ts": 8,
  // A child session from subagent_spawned to subagent_finished (1), and both arrival orders (2).
  "test/drivers/grok/subagents.suite.ts": 3,
  // The autopilot launch (1), and a thread without a mode (1).
  "test/drivers/kiro/kiro.suite.ts": 2,
  // Two interleaved subtasks (1), and both arrival orders (2).
  "test/drivers/kiro/subagents.suite.ts": 3,
};

test("every frame of every recording the ACP suites made matches ACP's schema, and every recording was checked", () => {
  const problems: string[] = [];
  const recordingsBySource: { [source: string]: number } = {};
  const seenBySource = new Map<string, Set<string>>();
  let checkedRecordings = 0;
  let checkedFrames = 0;
  for (const recording of ACP_RECORDINGS) {
    const result = checkFrames(recording.frames);
    checkedRecordings += 1;
    checkedFrames += result.checked + result.extension;
    recordingsBySource[recording.source] = (recordingsBySource[recording.source] ?? 0) + 1;
    for (const problem of result.problems) problems.push(`${recording.source} (${recording.name}): ${problem}`);
    const seen = seenBySource.get(recording.source) ?? new Set<string>();
    for (const entry of result.seenByVersion) seen.add(entry);
    seenBySource.set(recording.source, seen);
  }
  assert.deepEqual(problems, []);
  assert.deepEqual(
    Object.fromEntries(Object.entries(recordingsBySource).sort(([a], [b]) => a.localeCompare(b))),
    EXPECTED_RECORDINGS,
    `recordings by test file (${checkedRecordings} recordings, ${checkedFrames} frames checked)`,
  );
  // The protocol suite's own exchanges are among the checked frames: v1 chosen when v2 was asked for, both fork exchanges, v2 upserts,
  // and the requests that set the agent's mode in each version.
  const protocol = seenBySource.get("test/drivers/acp/protocol.suite.ts") ?? new Set<string>();
  for (const expected of [
    "v2 client initialize Request",
    "v1 agent initialize Response",
    "v1 client session/fork Request",
    "v1 agent session/fork Response",
    "v2 client session/fork Request",
    "v2 agent session/fork Response",
    "v2 agent session/update Notification",
    "v2 client session/resume Request",
    "v2 agent session/resume Response",
    "v1 client session/set_mode Request",
    "v1 agent session/set_mode Response",
    "v2 client session/set_config_option Request",
    "v2 agent session/set_config_option Response",
  ]) {
    assert.ok(protocol.has(expected), `protocol.suite.ts: no ${expected} frame was checked`);
  }
});
