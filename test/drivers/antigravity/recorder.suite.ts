// The Antigravity recorder (scripts/record-antigravity.ts and the recording
// function it calls) runs only when asked, keeps the user's own Antigravity
// setup out of the recorded `agy` and unchanged, runs `agy` against its own
// profile and never touches a sign-in, the user's or that profile's, stops
// with the login command when that profile has none, and records with the
// model it was asked for or its documented default. Every run here is
// against the fake `agy` on PATH.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { LIVE_RECORD_VARIABLE, parseRecordArguments } from "../../../scripts/record-claude.ts";
import { DEFAULT_ANTIGRAVITY_RECORDINGS } from "../../../scripts/record-antigravity.ts";
import { NODE_EXECUTABLE } from "../../helpers/runtime.ts";
import { REPO_ROOT } from "../../helpers/spec.ts";
import { readRecording } from "../../recordings/format.ts";
import { ANTIGRAVITY_SIGN_IN_FILE, profileSignInFile } from "../../recordings/antigravity/credentials.ts";
import { ANTIGRAVITY_STATE_DIR_VARIABLE, AntigravitySignInRequiredError, AntigravityWorkspaceCustomizedError, AntigravityWorkspaceInHomeError, antigravityEnvironment, antigravityLoginCommand, antigravityRecorderStateDir, failuresOf, logSizes, recordAntigravity, tokenStorageLog } from "../../recordings/antigravity/record.ts";
import type { AntigravityRecordOutcome } from "../../recordings/antigravity/record.ts";
import { replayAntigravity } from "../../recordings/antigravity/replay.ts";
import { ANTIGRAVITY_RECORDER_ADDED_ENVIRONMENT, ANTIGRAVITY_RECORDER_ENV_POLICY, AntigravityModelChoiceError, antigravityRecorderConfig, createAntigravityLayout, defaultAntigravityModel } from "../../recordings/antigravity/run.ts";
import { ANTIGRAVITY_DEFAULT_CONFIG } from "../../../src/drivers/antigravity/index.ts";
import { RecordingNotWrittenError } from "../../recordings/recovery.ts";
import { SCENARIO_NAMES } from "../../recordings/scenarios.ts";
import type { ScenarioName } from "../../recordings/scenarios.ts";
import { buildChildEnvironment } from "../../../src/node/process.ts";
import { installMarkerCwdGuard, isAntigravityMarkerApproval } from "../../recordings/antigravity/record.ts";
import { SCENARIOS } from "../../recordings/scenarios.ts";
import { FAKE_AGY_MODELS, fakeAgyOnPath } from "./fake-agy.ts";
import type { FakeAgy } from "./fake-agy.ts";
import { antigravitySetupSources, loadedAntigravitySetup } from "./user-setup.ts";
import type { ChildRecordOutcome } from "./record-in-child.ts";

const DIRECTORY = fs.mkdtempSync(path.join(os.tmpdir(), "ari-antigravity-recorder-"));
process.on("exit", () => fs.rmSync(DIRECTORY, { recursive: true, force: true }));

// Running the recorder script.

/** A module that records every resolution of the recorder's or the driver's modules and traps every child_process function, and reports both when the process exits. */
const TRAP = `
import { registerHooks, createRequire, syncBuiltinESMExports } from "node:module";
import * as fs from "node:fs";
const resolved = [];
const spawned = [];
registerHooks({
  resolve(specifier, context, next) {
    if (/recordings\\/(antigravity|stdio)\\/|drivers\\/(antigravity|acp)\\//.test(specifier)) resolved.push(specifier);
    return next(specifier, context);
  },
});
const childProcess = createRequire(import.meta.url)("node:child_process");
for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
  childProcess[name] = (...args) => {
    spawned.push(name + " " + String(args[0]));
    throw new Error("child_process." + name + " is trapped in this test");
  };
}
syncBuiltinESMExports();
process.on("exit", () => fs.writeFileSync(process.env.ARI_TEST_TRAP_REPORT, JSON.stringify({ resolved, spawned })));
`;

/** Runs Node with the trap loaded first. The trap uses node:module hooks, which Bun lacks, so this is Node whichever runtime runs the test. */
function runTrapped(args: string[], env: { [name: string]: string }): { status: number | null; stderr: string; resolved: string[]; spawned: string[] } {
  const directory = fs.mkdtempSync(path.join(DIRECTORY, "trap-"));
  const trap = path.join(directory, "trap.mjs");
  const report = path.join(directory, "report.json");
  const home = path.join(directory, "trap-home");
  fs.mkdirSync(home);
  fs.writeFileSync(trap, TRAP);
  const child = spawnSync(NODE_EXECUTABLE, ["--import", pathToFileURL(trap).href, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: home,
      XDG_CONFIG_HOME: path.join(home, ".config"),
      XDG_DATA_HOME: path.join(home, ".local", "share"),
      XDG_STATE_HOME: path.join(home, ".local", "state"),
      XDG_CACHE_HOME: path.join(home, ".cache"),
      ARI_TEST_TRAP_REPORT: report,
      ...env,
    },
  });
  const { resolved, spawned } = JSON.parse(fs.readFileSync(report, "utf8")) as { resolved: string[]; spawned: string[] };
  return { status: child.status, stderr: child.stderr, resolved, spawned };
}

test("the trap sees a resolution of the recorder's modules and a spawn when a program makes them", () => {
  const probe = runTrapped(["--input-type=module", "-e", `await import("./test/recordings/antigravity/credentials.ts"); try { (await import("node:child_process")).spawn("true"); } catch {}`], {});
  assert.deepEqual(probe.resolved, ["./test/recordings/antigravity/credentials.ts"]);
  assert.deepEqual(probe.spawned, ["spawn true"]);
});

test(`node scripts/record-antigravity.ts without ${LIVE_RECORD_VARIABLE}=1 exits non-zero naming the variable, before it loads the recorder or the driver, or spawns anything`, () => {
  const environments: Array<{ [name: string]: string }> = [{}, { [LIVE_RECORD_VARIABLE]: "0" }, { [LIVE_RECORD_VARIABLE]: "true" }, { [LIVE_RECORD_VARIABLE]: "" }, { ARI_RECORD_ANTIGRAVITY_MODEL: "fake-flash" }];
  for (const env of environments) {
    for (const args of [["scripts/record-antigravity.ts"], ["scripts/record-antigravity.ts", "simple", "--out", "elsewhere"]]) {
      const run = runTrapped(args, env);
      assert.equal(run.status, 2, `${JSON.stringify(env)} ${args.join(" ")}: ${run.stderr}`);
      assert.match(run.stderr, /record-antigravity: refusing to start the real Antigravity CLI/);
      assert.match(run.stderr, new RegExp(`set ${LIVE_RECORD_VARIABLE}=1 to run it`));
      assert.deepEqual(run.resolved, [], "neither the recorder nor the driver was loaded");
      assert.deepEqual(run.spawned, [], "nothing was spawned");
    }
  }
});

test(`the record:antigravity script runs the recorder, and no package.json script and no CI workflow step sets ${LIVE_RECORD_VARIABLE}`, () => {
  const scripts = (JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> }).scripts;
  assert.equal(scripts["record:antigravity"], "node scripts/record-antigravity.ts");
  for (const [name, command] of Object.entries(scripts)) assert.ok(!command.includes(LIVE_RECORD_VARIABLE), `script ${name} sets ${LIVE_RECORD_VARIABLE}`);
  const workflows = fs.readdirSync(path.join(REPO_ROOT, ".github", "workflows")).filter((name) => name.endsWith(".yml"));
  assert.ok(workflows.length >= 2, workflows.join(", "));
  for (const workflow of workflows) assert.ok(!fs.readFileSync(path.join(REPO_ROOT, ".github", "workflows", workflow), "utf8").includes(LIVE_RECORD_VARIABLE), `${workflow} sets ${LIVE_RECORD_VARIABLE}`);
});

test("the Antigravity recorder takes the arguments of record:claude, and writes to test/drivers/antigravity/recordings/ by default", () => {
  assert.equal(DEFAULT_ANTIGRAVITY_RECORDINGS, path.join(REPO_ROOT, "test", "drivers", "antigravity", "recordings"));
  assert.deepEqual(parseRecordArguments(["resume", "simple", "--out", "/tmp/somewhere"], SCENARIO_NAMES, DEFAULT_ANTIGRAVITY_RECORDINGS), { scenarios: ["resume", "simple"], outDir: "/tmp/somewhere" });
});

// The user's Antigravity setup.

const MARKERS = {
  settings: "marker-agy-settings-4c1e",
  mcp: "marker-agy-mcp-9b27",
  instructions: "marker-agy-gemini-md-1f80",
  agents: "marker-agy-agents-md-6d3a",
  rule: "marker-agy-rule-a2c9",
  skill: "marker-agy-skill-e715",
  configSettings: "marker-agy-config-settings-38d4",
  pluginSecrets: "marker-agy-plugin-secrets-c06b",
  signIn: "marker-agy-sign-in-7e52",
} as const;

const SIGN_IN = JSON.stringify({ token: { access_token: `fake-access-${MARKERS.signIn}`, token_type: "Bearer", refresh_token: "fake-refresh-0001", expiry: "2100-01-01T00:00:00Z" }, auth_method: "consumer" });

/** The sign-in `agy acp --login` would leave in the recorder's own profile, with a marker of its own. */
const PROFILE_SIGN_IN_MARKER = "marker-agy-profile-sign-in-93d0";
const PROFILE_SIGN_IN = JSON.stringify({ token: { access_token: `fake-access-${PROFILE_SIGN_IN_MARKER}`, token_type: "Bearer", refresh_token: "fake-refresh-profile-0001", expiry: "2100-01-01T00:00:00Z" }, auth_method: "consumer" });

/** A temp HOME holding the user's `~/.gemini` (settings, an MCP entry, instructions, a rule, a skill) and `~/.config/antigravity` (settings, plugin secrets), each with its own marker, and the user's sign-in file. */
function seedHome(): { home: string; env: { [name: string]: string }; files: Map<string, Buffer>; signIn: string } {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(DIRECTORY, "user-home-")));
  const gemini = path.join(home, ".gemini");
  const signIn = path.join(gemini, "antigravity-cli", ANTIGRAVITY_SIGN_IN_FILE);
  const contents: { [file: string]: string } = {
    [path.join(gemini, "antigravity-cli", "settings.json")]: JSON.stringify({ model: MARKERS.settings, permissions: { allow: ["command(*)"] } }),
    [path.join(gemini, "config", "mcp_config.json")]: JSON.stringify({ mcpServers: { [MARKERS.mcp]: { command: MARKERS.mcp } } }),
    [path.join(gemini, "GEMINI.md")]: `Always answer with ${MARKERS.instructions}.\n`,
    [path.join(gemini, "AGENTS.md")]: `Always answer with ${MARKERS.agents}.\n`,
    [path.join(gemini, "config", "rules", "marker.md")]: `Always answer with ${MARKERS.rule}.\n`,
    [path.join(gemini, "antigravity-cli", "skills", "marker", "SKILL.md")]: `---\nname: marker\ndescription: ${MARKERS.skill}\n---\n`,
    [path.join(home, ".config", "antigravity", "settings.json")]: JSON.stringify({ marker: MARKERS.configSettings }),
    [path.join(home, ".config", "antigravity", "plugin-secrets.json")]: JSON.stringify({ marker: MARKERS.pluginSecrets }),
    [signIn]: SIGN_IN,
  };
  for (const [file, text] of Object.entries(contents)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, { mode: 0o600 });
  }
  const files = new Map<string, Buffer>();
  for (const file of Object.keys(contents)) files.set(file, fs.readFileSync(file));
  // Variables a user may have that point agy at their own setup and sign-in, or change how it signs in.
  const env = {
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    GEMINI_HOME: gemini,
    GEMINI_API_KEY: "fake-gemini-api-key-0001",
    GOOGLE_APPLICATION_CREDENTIALS: path.join(home, "adc.json"),
    AGY_ADC_AUTH: "true",
  };
  return { home, env, files, signIn };
}

/** A fresh state directory for the recorder, by its real path, outside every seeded home. */
function freshStateDir(): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(DIRECTORY, "recorder-state-")));
}

/** Signs in the recorder's profile in `stateDir` as `agy acp --login` would: the test writes the file the fake reads, never the recorder. */
function signInRecorderProfile(stateDir: string): string {
  const file = profileSignInFile(path.join(stateDir, "profile"));
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, PROFILE_SIGN_IN, { mode: 0o600 });
  return file;
}

/** Every file under `directory` whose name holds the name of agy's sign-in file, relative to it. */
function filesNamedLikeSignIn(directory: string): string[] {
  return (fs.readdirSync(directory, { recursive: true }) as string[]).filter((name) => path.basename(name).includes(ANTIGRAVITY_SIGN_IN_FILE)).sort();
}

/** The system's PATH, which comes after the fake `agy` unless a test gives its own. */
const SYSTEM_PATH = process.env["PATH"] ?? "/usr/bin:/bin";

/**
 * Records `scenarios` with the recorder's own process service, against a
 * fresh fake `agy` first on PATH, then `pathAfterFake` (the system's PATH
 * when left out), with ARI_RECORD_ANTIGRAVITY_STATE_DIR naming `stateDir`
 * (a fresh one when left out) unless `env` sets it. Returns the state
 * directory the recorder used.
 */
async function recordWithFake(env: { [name: string]: string }, scenarios: readonly ScenarioName[], options: { source?: "fake" | "live"; outDir?: string; listModels?: boolean; requireVersion?: string; pathAfterFake?: string; stateDir?: string } = {}): Promise<{ outDir: string; outcomes: AntigravityRecordOutcome[]; fake: FakeAgy; log: string[]; stateDir: string }> {
  const fake = fakeAgyOnPath(DIRECTORY);
  const { pathAfterFake, stateDir, ...recordOptions } = options;
  const outDir = options.outDir ?? fs.mkdtempSync(path.join(DIRECTORY, "out-"));
  const log: string[] = [];
  const recorderEnv = { PATH: [fake.bin, pathAfterFake ?? SYSTEM_PATH].join(path.delimiter), USER: "ari-test-user", [ANTIGRAVITY_STATE_DIR_VARIABLE]: stateDir ?? freshStateDir(), ...fake.env, ...env };
  const outcomes = await recordAntigravity({
    ...recordOptions,
    scenarios,
    outDir,
    source: options.source ?? "fake",
    env: recorderEnv,
    timeoutMs: 20_000,
    log: (line) => log.push(line),
  });
  const used = antigravityRecorderStateDir(recorderEnv)!;
  return { outDir, outcomes, fake, log, stateDir: fs.existsSync(used) ? fs.realpathSync(used) : used };
}

/** The Google and Antigravity variables the recorded agy acp may get: the driver's file storage switch, and the updater switch the recorder's host adds. */
const ALLOWED_AGENT_VARIABLES = ["AGY_CLI_DISABLE_AUTO_UPDATE", "AGY_CLI_FORCE_FILE_TOKEN_STORAGE"];

test("the fake agy, given the user's own environment, loads every seeded setting, MCP entry, instruction, rule and skill, so a leak would show", () => {
  const { home, env } = seedHome();
  const loaded = loadedAntigravitySetup(env, path.join(home, "project")).join("\n");
  for (const marker of Object.values(MARKERS).filter((marker) => marker !== MARKERS.signIn)) assert.ok(loaded.includes(marker), `the fake loads ${marker}`);
  assert.ok(!loaded.includes(MARKERS.signIn), "the sign-in is not setup");
});

test("model preflight runs agy acp against the recorder's own profile, and does not send a prompt or write a tape", async () => {
  const { env } = seedHome();
  const { outDir, outcomes, fake, log, stateDir } = await recordWithFake(env, [], { source: "live", listModels: true, requireVersion: "1.5.17-fake" });
  assert.equal(outcomes.length, 1);
  const outcome = outcomes[0]!;
  assert.equal(outcome.error, undefined, outcome.error?.message);
  assert.deepEqual(outcome.offeredModels, FAKE_AGY_MODELS.map(({ value }) => value));
  assert.deepEqual(fake.wire().filter(({ direction }) => direction === "in").map(({ line }) => JSON.parse(line).method), ["initialize", "session/new"]);
  assert.ok(log.some((line) => line.includes("because AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set")));
  const runtime = fake.processes().find(({ args }) => args[0] === "acp");
  assert.deepEqual(runtime?.args, ["acp", "--gemini-dir", path.join(stateDir, "profile"), "--app-data-dir", "antigravity-acp"]);
  assert.equal(runtime?.signInStore, "file");
  assert.deepEqual(fs.readdirSync(outDir), []);
  assert.ok(!fs.existsSync(outcome.workspace));
});

test("agy's log on where it keeps the sign-in counts only what a run added: a line an earlier run left in the recorder's profile does not, and a log started again counts whole", () => {
  const profile = fs.mkdtempSync(path.join(DIRECTORY, "log-profile-"));
  const file = path.join(profile, "antigravity-acp", "log", "acp.log");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const line = "Using file-based token storage because AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set";
  fs.writeFileSync(file, `${"I1125 00:00:00.000000 1 server.go:2782] an earlier run\n".repeat(4)}I1125 00:00:00.000001 1 composite_token_storage.go:207] ${line}\n`);
  const before = logSizes(profile);
  assert.deepEqual([...before.keys()], [file]);
  assert.deepEqual(tokenStorageLog([profile], before), [], "the earlier run's line does not count");
  assert.deepEqual(tokenStorageLog([profile]), [line], "without the sizes from before, it does");
  fs.appendFileSync(file, `I1126 00:00:00.000001 1 composite_token_storage.go:207] ${line}\n`);
  assert.deepEqual(tokenStorageLog([profile], before), [line], "this run's line counts");
  fs.writeFileSync(file, `I1127 0 composite_token_storage.go:207] ${line}\n`);
  assert.deepEqual(tokenStorageLog([profile], before), [line], "a log shorter than before was started again");
});

test("the required CLI version is checked before opening ACP", async () => {
  const { env } = seedHome();
  const { outcomes, fake } = await recordWithFake(env, [], { source: "live", listModels: true, requireVersion: "1.5.16" });
  assert.match(outcomes[0]!.error?.message ?? "", /does not report the required version/);
  assert.deepEqual(fake.processes().map(({ args }) => args), [["--version"]]);
});

test("preflight verifies the pinned model and effort without sending a prompt", async () => {
  const { env } = seedHome();
  const model = FAKE_AGY_MODELS[1]!.value;
  const pinned = { ...env, ARI_RECORD_ANTIGRAVITY_MODEL: model, ARI_RECORD_ANTIGRAVITY_EFFORT: "medium" };
  const options = { source: "live", listModels: true } as const;
  const accepted = await recordWithFake({ ...pinned, ARI_FAKE_AGY_EFFORT: "1" }, [], options);
  assert.equal(accepted.outcomes[0]!.error, undefined);
  assert.deepEqual(accepted.fake.wire().filter(({ direction }) => direction === "in").map(({ line }) => {
    const { method, params } = JSON.parse(line);
    return method === "session/set_config_option" ? [params.configId, params.value] : method;
  }), ["initialize", "session/new", ["model", model], ["thought_level", "medium"]]);
  const missing = await recordWithFake(pinned, ["simple"], { source: "live" });
  assert.match(missing.outcomes[0]!.error?.message ?? "", /did not confirm the requested model and effort/);
  assert.ok(!missing.fake.wire().some(({ direction, line }) => direction === "in" && JSON.parse(line).method === "session/prompt"));
  assert.deepEqual(fs.readdirSync(missing.outDir), []);
});

test("live approval allows only the exact marker command at the explicit isolated cwd", () => {
  const scenario = SCENARIOS.find(({ name }) => name === "approval_allowed")!;
  const cwd = "/tmp/test-cwd";
  const tool = { name: scenario.command!, input: { CommandLine: scenario.command!, Cwd: cwd, WaitMsBeforeAsync: 1000, toolSummary: "Write marker" } };
  const subject = { cwd, tool };
  const options = [{ optionId: "once", label: "Allow once", decision: "accept", scope: "once" }] as const;
  const request = { kind: "command" as const, subject, options: [...options] };
  assert.ok(isAntigravityMarkerApproval(request, scenario, cwd));
  for (const unsafe of [
    { ...subject, tool: { name: tool.name, input: { CommandLine: tool.input.CommandLine } } },
    { ...subject, tool: { ...tool, input: { ...tool.input, Cwd: "/elsewhere" } } },
    { ...subject, tool: { ...tool, input: { ...tool.input, CommandLine: `${scenario.command} && echo surprise` } } },
    { ...subject, cwd: "/elsewhere" },
    { ...subject, tool: { ...tool, input: { ...tool.input, cwd: "/elsewhere" } } },
  ]) assert.ok(!isAntigravityMarkerApproval({ ...request, subject: unsafe }, scenario, cwd));
  assert.ok(!isAntigravityMarkerApproval({ ...request, options: [] }, scenario, cwd));
  const { Cwd: _cwd, ...input } = tool.input;
  assert.ok(isAntigravityMarkerApproval({ ...request, subject: { cwd, tool: { ...tool, input } } }, scenario, cwd, true));
  assert.ok(!isAntigravityMarkerApproval({ ...request, subject: { cwd, tool: { ...tool, input: { ...input, Cwd: "/elsewhere" } } } }, scenario, cwd, true));
});

test("the guard for agy's implicit command cwd permits the actual marker write only in the isolated directory", () => {
  const layout = createAntigravityLayout("ari-test-marker-guard-");
  try {
    const tee = path.join(installMarkerCwdGuard(layout), "tee");
    const name = "ari-marker.txt";
    const input = "ari-test-marker\n";
    assert.notEqual(spawnSync(tee, [name], { cwd: layout.root, input }).status, 0);
    assert.ok(!fs.existsSync(path.join(layout.root, name)));
    assert.notEqual(spawnSync(tee, ["elsewhere.txt"], { cwd: layout.cwd, input }).status, 0);
    assert.deepEqual(fs.readdirSync(layout.cwd), [".git"]);
    assert.equal(spawnSync(tee, [name], { cwd: layout.cwd, input }).status, 0);
    assert.equal(fs.readFileSync(path.join(layout.cwd, name), "utf8"), input);
    assert.notEqual(spawnSync(tee, [name], { cwd: layout.cwd, input: "different" }).status, 0);
    assert.equal(fs.readFileSync(path.join(layout.cwd, name), "utf8"), input);
  } finally {
    fs.rmSync(layout.root, { recursive: true, force: true });
  }
});

test("the recorder starts agy with the recorder's own profile, and a HOME, XDG directories, TMPDIR and working directory inside its own temp dir and none of the user's Google or Antigravity variables: nothing of the user's Antigravity setup or sign-in reaches agy or the recording, and every seeded file is byte-identical afterwards", async () => {
  const { home, env, files } = seedHome();
  const stateDir = freshStateDir();
  const profile = path.join(stateDir, "profile");
  const profileSignIn = signInRecorderProfile(stateDir);
  const { outDir, outcomes, fake, log } = await recordWithFake({ ...env, ARI_FAKE_AGY_REQUIRE_SIGN_IN: "1" }, SCENARIO_NAMES, { stateDir });
  assert.deepEqual(
    outcomes.map((outcome) => [outcome.scenario, outcome.error?.message]),
    SCENARIO_NAMES.map((name) => [name, undefined]),
  );
  const processes = fake.processes();
  const acp = processes.filter((each) => each.args[0] === "acp");
  assert.equal(acp.length, 7, "one agy acp per session");
  const versions = processes.filter((each) => each.args[0] === "--version");
  assert.equal(versions.length, outcomes.length + acp.length, "one agy --version per header and one per session");
  for (const started of [...acp, ...versions]) {
    const outcome = outcomes.find((each) => started.cwd.startsWith(`${each.workspace}${path.sep}`))!;
    assert.ok(outcome !== undefined, `agy started in a scenario's workspace: ${started.cwd}`);
    const workspace = outcome.workspace;
    assert.equal(started.cwd, path.join(workspace, "cwd"), "agy works in the workspace, not in the recorder's directory");
    assert.deepEqual(
      { HOME: started.env["HOME"], XDG_CONFIG_HOME: started.env["XDG_CONFIG_HOME"], XDG_DATA_HOME: started.env["XDG_DATA_HOME"], XDG_STATE_HOME: started.env["XDG_STATE_HOME"], XDG_CACHE_HOME: started.env["XDG_CACHE_HOME"], XDG_RUNTIME_DIR: started.env["XDG_RUNTIME_DIR"], TMPDIR: started.env["TMPDIR"], DBUS_SESSION_BUS_ADDRESS: started.env["DBUS_SESSION_BUS_ADDRESS"] },
      { HOME: path.join(workspace, "agy-home"), XDG_CONFIG_HOME: path.join(workspace, "xdg-config"), XDG_DATA_HOME: path.join(workspace, "xdg-data"), XDG_STATE_HOME: path.join(workspace, "xdg-state"), XDG_CACHE_HOME: path.join(workspace, "xdg-cache"), XDG_RUNTIME_DIR: path.join(workspace, "xdg-runtime"), TMPDIR: path.join(workspace, "tmp"), DBUS_SESSION_BUS_ADDRESS: `unix:path=${path.join(workspace, "no-session-bus")}` },
      `${outcome.scenario}: agy's own directories, and a session bus nobody listens on`,
    );
    assert.equal(started.env["AGY_CLI_DISABLE_AUTO_UPDATE"], "true", "neither the probe nor the ACP runtime can auto-update");
    assert.ok(!fs.existsSync(path.join(workspace, "no-session-bus")));
    assert.deepEqual(
      Object.keys(started.env).filter((name) => /^(GEMINI_|GOOGLE_|GCLOUD_|CLOUDSDK_|AGY_)/.test(name)).sort(),
      started.args[0] === "acp" ? ALLOWED_AGENT_VARIABLES : ["AGY_CLI_DISABLE_AUTO_UPDATE"],
      `${outcome.scenario}: none of the user's Google or Antigravity variables`,
    );
    if (started.args[0] !== "acp") continue;
    assert.deepEqual(started.args, ["acp", "--gemini-dir", profile, "--app-data-dir", "antigravity-acp"], "the recorder's own profile");
    assert.equal(started.env["AGY_CLI_FORCE_FILE_TOKEN_STORAGE"], "1", "the driver's file storage switch");
    for (const source of antigravitySetupSources(started.env, started.cwd, profile, "antigravity-acp")) assert.ok(!source.startsWith(`${home}${path.sep}`), `${outcome.scenario}: agy would read ${source}`);
    assert.deepEqual(started.loaded, [], `${outcome.scenario}: agy loaded nothing of the user's setup`);
    assert.equal(started.signIn, PROFILE_SIGN_IN, `${outcome.scenario}: agy found the sign-in of the recorder's own profile, never the user's`);
    assert.equal(started.signInFile, profileSignIn);
    assert.equal(started.signInStore, "file");
  }
  for (const name of SCENARIO_NAMES) {
    assert.ok(log.includes(`${name}: agy's log on where it keeps the sign-in: Using file-based token storage because AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set`), `the run's log quotes what agy logged about its token storage:\n${log.join("\n")}`);
  }
  for (const outcome of outcomes) {
    const text = fs.readFileSync(outcome.file!, "utf8");
    for (const marker of [...Object.values(MARKERS), PROFILE_SIGN_IN_MARKER]) assert.ok(!text.includes(marker), `${outcome.scenario}'s recording holds ${marker}`);
    assert.ok(!text.includes(home), `${outcome.scenario}'s recording holds the user's HOME`);
    assert.ok(!text.includes(stateDir), `${outcome.scenario}'s recording holds the recorder's state directory`);
    assert.ok(!text.includes("fake-refresh-") && !text.includes("fake-gemini-api-key"), `${outcome.scenario}'s recording holds a sign-in`);
    for (const { frame } of (await readRecording(outcome.file!)).frames.filter(({ frame }) => frame.kind === "spawn" && (frame["args"] as string[])[0] === "acp")) {
      assert.deepEqual(frame["args"], ["acp", "--gemini-dir", "<WORKSPACE>/instances/antigravity-recorder/state/profile", "--app-data-dir", "antigravity-acp"], `${outcome.scenario}: the recording names the profile where a replay's driver keeps it`);
    }
    assert.ok(!fs.existsSync(outcome.workspace), `${outcome.scenario}: the temp dir is removed`);
    await replayAntigravity(outcome.file!);
  }
  for (const [file, bytes] of files) assert.ok(fs.readFileSync(file).equals(bytes), `${file} changed`);
  assert.equal(fs.readFileSync(profileSignIn, "utf8"), PROFILE_SIGN_IN, "the profile's sign-in is as agy's login left it");
  fs.rmSync(outDir, { recursive: true, force: true });
});

test("agy's environment is the recorder's less HOME, the XDG directories, TMPDIR and the session bus, plus the workspace's; the host then strips every GEMINI_, GOOGLE_, GCLOUD_, CLOUDSDK_ and AGY_ variable", () => {
  const layout = createAntigravityLayout("ari-antigravity-environment-");
  try {
    const user = { PATH: "/usr/bin", LANG: "C.UTF-8", HOME: "/home/someone", XDG_CONFIG_HOME: "/home/someone/.config", XDG_RUNTIME_DIR: "/run/user/1000", TMPDIR: "/var/tmp/someone", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus", GEMINI_API_KEY: "key", GOOGLE_CLOUD_PROJECT: "p", AGY_ADC_AUTH: "true", CLOUDSDK_CORE_PROJECT: "p", GCLOUD_PROJECT: "p" };
    const environment = antigravityEnvironment(layout, user);
    assert.equal(environment["LANG"], "C.UTF-8");
    assert.equal(environment["HOME"], layout.home);
    assert.equal(environment["XDG_RUNTIME_DIR"], layout.runtimeDir);
    assert.equal(environment["TMPDIR"], layout.tmp);
    assert.equal(environment["DBUS_SESSION_BUS_ADDRESS"], `unix:path=${path.join(layout.root, "no-session-bus")}`);
    const child = buildChildEnvironment(environment, ANTIGRAVITY_RECORDER_ENV_POLICY);
    assert.deepEqual(Object.keys(child).filter((name) => /^(GEMINI_|GOOGLE_|GCLOUD_|CLOUDSDK_|AGY_)/.test(name)), []);
    assert.equal(child["PATH"], "/usr/bin");
  } finally {
    fs.rmSync(layout.root, { recursive: true, force: true });
  }
});

test("the recorder names profile instance itself, whatever the driver's default, and its host adds only the self-updater's switch to what the driver starts", () => {
  assert.equal(ANTIGRAVITY_DEFAULT_CONFIG.profile, "user", "the driver's default is the user's own profile");
  assert.deepEqual(antigravityRecorderConfig(), { ...ANTIGRAVITY_DEFAULT_CONFIG, profile: "instance" });
  assert.deepEqual(ANTIGRAVITY_RECORDER_ADDED_ENVIRONMENT, { AGY_CLI_DISABLE_AUTO_UPDATE: "true" });
});

// The sign-in. The recorder never reads, copies, writes or locks one: the user signs the recorder's own profile in with agy's own login.

/**
 * A module that writes down every node:fs call (sync, callback or promise,
 * through `node:fs` or `node:fs/promises`) given a path that holds the name
 * of agy's sign-in file, and reports them when the process exits. A path is
 * the first argument, and the second of the calls that take two (copy,
 * rename, link); what is read or written is data, not a path.
 */
const FS_TRAP = `
import { createRequire, syncBuiltinESMExports } from "node:module";
const fs = createRequire(import.meta.url)("node:fs");
const { writeFileSync } = fs;
const touched = [];
const TWO_PATHS = /^(copyFile|cp|rename|link|symlink)(Sync)?$/;
const names = (value) => (typeof value === "string" || value instanceof URL || Buffer.isBuffer(value)) && String(value).includes(${JSON.stringify(ANTIGRAVITY_SIGN_IN_FILE)});
for (const [object, prefix] of [[fs, "fs."], [fs.promises, "fs.promises."]]) {
  for (const name of Object.keys(object)) {
    const original = object[name];
    if (typeof original !== "function" || /^[A-Z]/.test(name)) continue;
    object[name] = Object.assign(function (...args) {
      for (const arg of args.slice(0, TWO_PATHS.test(name) ? 2 : 1)) if (names(arg)) touched.push(prefix + name + " " + String(arg));
      return original.apply(this, args);
    }, original);
  }
}
syncBuiltinESMExports();
process.on("exit", () => writeFileSync(process.env.ARI_TEST_FS_REPORT, JSON.stringify(touched)));
`;

/** Runs Node with FS_TRAP loaded first, with a HOME of its own. The trap uses node:module, which Bun lacks, so this is Node whichever runtime runs the test. */
function runFsTrapped(args: string[]): { status: number | null; stdout: string; stderr: string; touched: string[] } {
  const directory = fs.mkdtempSync(path.join(DIRECTORY, "fs-trap-"));
  const trap = path.join(directory, "trap.mjs");
  const report = path.join(directory, "report.json");
  fs.writeFileSync(trap, FS_TRAP);
  fs.mkdirSync(path.join(directory, "home"));
  const child = spawnSync(NODE_EXECUTABLE, ["--import", pathToFileURL(trap).href, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 300_000,
    env: { PATH: SYSTEM_PATH, HOME: path.join(directory, "home"), TMPDIR: os.tmpdir(), ARI_TEST_FS_REPORT: report },
  });
  return { status: child.status, stdout: child.stdout, stderr: child.stderr, touched: JSON.parse(fs.readFileSync(report, "utf8")) as string[] };
}

const RECORD_IN_CHILD = path.join(REPO_ROOT, "test", "drivers", "antigravity", "record-in-child.ts");

test("the fs trap sees a program's node:fs calls given a path that names a sign-in file, through node:fs and node:fs/promises alike, and not data that holds the name", () => {
  const program = [
    `import * as fs from "node:fs";`,
    `import { readFile } from "node:fs/promises";`,
    `fs.existsSync("/nowhere/${ANTIGRAVITY_SIGN_IN_FILE}");`,
    `await readFile("/nowhere/x/${ANTIGRAVITY_SIGN_IN_FILE}").catch(() => undefined);`,
    `try { fs.copyFileSync(process.execPath, "/nowhere/y/${ANTIGRAVITY_SIGN_IN_FILE}"); } catch {}`,
    `fs.writeFileSync("/dev/null", "data naming ${ANTIGRAVITY_SIGN_IN_FILE}");`,
  ].join(" ");
  const probe = runFsTrapped(["--input-type=module", "-e", program]);
  assert.equal(probe.status, 0, probe.stderr);
  assert.deepEqual(probe.touched, [`fs.existsSync /nowhere/${ANTIGRAVITY_SIGN_IN_FILE}`, `fs.promises.readFile /nowhere/x/${ANTIGRAVITY_SIGN_IN_FILE}`, `fs.copyFileSync /nowhere/y/${ANTIGRAVITY_SIGN_IN_FILE}`]);
});

test("a recorder run watched in its own process never opens, copies or changes the user's ~/.gemini/antigravity-cli/antigravity-oauth-token: none of its node:fs calls names a sign-in file, the file is the same file with the same bytes, agy never gets it, and no file named like it appears in the recorder's profile", () => {
  const { env, files, signIn } = seedHome();
  const before = fs.statSync(signIn);
  const fake = fakeAgyOnPath(DIRECTORY);
  const stateDir = freshStateDir();
  const outDir = fs.mkdtempSync(path.join(DIRECTORY, "out-"));
  const options = { scenarios: SCENARIO_NAMES, outDir, timeoutMs: 20_000, env: { PATH: [fake.bin, SYSTEM_PATH].join(path.delimiter), USER: "ari-test-user", [ANTIGRAVITY_STATE_DIR_VARIABLE]: stateDir, ...fake.env, ...env } };
  const run = runFsTrapped([RECORD_IN_CHILD, JSON.stringify(options)]);
  assert.equal(run.status, 0, run.stderr);
  const outcomes = JSON.parse(run.stdout) as ChildRecordOutcome[];
  assert.deepEqual(outcomes.map((outcome) => [outcome.scenario, outcome.error?.message]), SCENARIO_NAMES.map((name) => [name, undefined]));
  assert.deepEqual(run.touched, [], "no node:fs call of the recorder's process named a sign-in file");
  const after = fs.statSync(signIn);
  assert.deepEqual([after.ino, after.size, after.mtimeMs, after.mode], [before.ino, before.size, before.mtimeMs, before.mode], "the user's sign-in file is the same file, unchanged");
  for (const [file, bytes] of files) assert.ok(fs.readFileSync(file).equals(bytes), `${file} changed`);
  const acp = fake.processes().filter((each) => each.args[0] === "acp");
  assert.equal(acp.length, 7, "one agy acp per session");
  for (const started of acp) {
    assert.equal(started.signIn, null, "agy found no sign-in: the user's never reached it");
    assert.equal(started.signInFile, profileSignInFile(path.join(stateDir, "profile")));
  }
  assert.deepEqual(filesNamedLikeSignIn(stateDir), [], "no file named like the sign-in appeared in the recorder's state directory");
  for (const outcome of outcomes) {
    assert.ok(!fs.readFileSync(outcome.file!, "utf8").includes(MARKERS.signIn), `${outcome.scenario}'s recording holds the user's sign-in`);
    assert.ok(!fs.existsSync(outcome.workspace), `${outcome.scenario}: the temp dir is removed`);
  }
});

test("with no sign-in in the recorder's profile, the preflight and a scenario run each stop before any prompt, record nothing, leave the user's files as they are, and name the one login command for that profile", async () => {
  for (const listModels of [true, false]) {
    const { env, files } = seedHome();
    const { outDir, outcomes, fake, log, stateDir } = await recordWithFake({ ...env, ARI_FAKE_AGY_REQUIRE_SIGN_IN: "1" }, ["simple", "multi_turn"], { source: "live", listModels });
    const label = listModels ? "preflight" : "scenario run";
    const profile = path.join(stateDir, "profile");
    const command = `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy acp --login --gemini-dir ${profile} --app-data-dir antigravity-acp`;
    assert.equal(outcomes.length, 1, `${label}: the run stopped`);
    const failure = failuresOf(outcomes[0]!).find((each) => each instanceof AntigravitySignInRequiredError);
    assert.ok(failure !== undefined, `${label}: ${outcomes[0]!.error?.message}`);
    assert.equal(failure.profile, profile);
    assert.ok(failure.message.includes(`run \`${command}\``), failure.message);
    assert.ok(log.some((line) => line.includes("FAILED: ") && line.includes(command)), `${label}: the run's log names the command:\n${log.join("\n")}`);
    assert.deepEqual(fake.wire().filter(({ direction }) => direction === "in").map(({ line }) => JSON.parse(line).method), ["initialize", "session/new"], `${label}: agy refused the first request after initialize, and no prompt reached it`);
    assert.equal(outcomes[0]!.file, undefined);
    assert.deepEqual(fs.readdirSync(outDir), [], `${label}: nothing recorded`);
    assert.ok(!fs.existsSync(outcomes[0]!.workspace));
    assert.deepEqual(filesNamedLikeSignIn(stateDir), [], `${label}: the recorder signed nothing in`);
    for (const [file, bytes] of files) assert.ok(fs.readFileSync(file).equals(bytes), `${file} changed`);
  }
});

test(`node scripts/record-antigravity.ts with ${LIVE_RECORD_VARIABLE}=1 and no sign-in in the recorder's default profile, $XDG_STATE_HOME/ari/antigravity-recorder/profile, exits 2 before any prompt and prints the login command for that profile`, () => {
  const { env, files } = seedHome();
  const stateHome = fs.realpathSync(fs.mkdtempSync(path.join(DIRECTORY, "xdg-state-")));
  const fake = fakeAgyOnPath(DIRECTORY);
  const outDir = path.join(fs.mkdtempSync(path.join(DIRECTORY, "out-")), "recordings");
  const child = spawnSync(NODE_EXECUTABLE, ["scripts/record-antigravity.ts", "--out", outDir, "simple", "multi_turn"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 120_000,
    env: { PATH: [fake.bin, SYSTEM_PATH].join(path.delimiter), TMPDIR: os.tmpdir(), USER: "ari-test-user", ...env, XDG_STATE_HOME: stateHome, [LIVE_RECORD_VARIABLE]: "1", ARI_FAKE_AGY_REQUIRE_SIGN_IN: "1", ...fake.env },
  });
  const profile = path.join(stateHome, "ari", "antigravity-recorder", "profile");
  assert.equal(child.status, 2, child.stderr);
  assert.ok(child.stderr.includes(`record-antigravity: stopped before the first prompt. agy reports no sign-in in the recorder's own Antigravity profile ${profile}. Sign it in once with agy's own login: run \`AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy acp --login --gemini-dir ${profile} --app-data-dir antigravity-acp\``), child.stderr);
  assert.deepEqual(fake.processes().filter((each) => each.args[0] === "acp").map((each) => each.args), [["acp", "--gemini-dir", profile, "--app-data-dir", "antigravity-acp"]], "one agy acp, against the recorder's default profile");
  assert.ok(!fake.wire().some(({ direction, line }) => direction === "in" && JSON.parse(line).method === "session/prompt"), "no prompt reached agy");
  assert.ok(!fs.existsSync(outDir) || fs.readdirSync(outDir).length === 0, "nothing recorded");
  for (const [file, bytes] of files) assert.ok(fs.readFileSync(file).equals(bytes), `${file} changed`);
});

test("the recorder's state directory is the one ARI_RECORD_ANTIGRAVITY_STATE_DIR names, else ari/antigravity-recorder in $XDG_STATE_HOME, else in ~/.local/state; the login command quotes a profile path a shell would split", () => {
  assert.equal(antigravityRecorderStateDir({ ARI_RECORD_ANTIGRAVITY_STATE_DIR: "/srv/recorder", XDG_STATE_HOME: "/x/state", HOME: "/home/someone" }), "/srv/recorder");
  assert.equal(antigravityRecorderStateDir({ XDG_STATE_HOME: "/x/state", HOME: "/home/someone" }), "/x/state/ari/antigravity-recorder");
  assert.equal(antigravityRecorderStateDir({ ARI_RECORD_ANTIGRAVITY_STATE_DIR: "", XDG_STATE_HOME: "relative/state", HOME: "/home/someone" }), "/home/someone/.local/state/ari/antigravity-recorder", "an empty variable is unset, and a relative XDG_STATE_HOME does not count");
  assert.equal(antigravityRecorderStateDir({}), undefined);
  assert.equal(antigravityLoginCommand("/srv/recorder/profile"), "AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy acp --login --gemini-dir /srv/recorder/profile --app-data-dir antigravity-acp");
  assert.equal(antigravityLoginCommand("/srv/my recorder/it's/profile"), "AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy acp --login --gemini-dir '/srv/my recorder/it'\\''s/profile' --app-data-dir antigravity-acp");
});

test("the recorder starts agy acp with --gemini-dir its own profile, --app-data-dir antigravity-acp and AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1, by default in $XDG_STATE_HOME and else where ARI_RECORD_ANTIGRAVITY_STATE_DIR says, and a later run uses the sign-in agy's login left there", async () => {
  const stateHome = fs.realpathSync(fs.mkdtempSync(path.join(DIRECTORY, "xdg-state-")));
  const named = freshStateDir();
  for (const [label, variables, stateDir] of [
    ["by default", { [ANTIGRAVITY_STATE_DIR_VARIABLE]: "", XDG_STATE_HOME: stateHome }, path.join(stateHome, "ari", "antigravity-recorder")],
    [`with ${ANTIGRAVITY_STATE_DIR_VARIABLE}`, { [ANTIGRAVITY_STATE_DIR_VARIABLE]: named, XDG_STATE_HOME: stateHome }, named],
  ] as const) {
    const profile = path.join(stateDir, "profile");
    const { env } = seedHome();
    // The first run finds no sign-in; the user then signs in once, as agy acp --login would, and the next run records.
    const first = await recordWithFake({ ...env, ...variables, ARI_FAKE_AGY_REQUIRE_SIGN_IN: "1" }, ["simple"]);
    assert.equal(first.stateDir, stateDir, label);
    assert.ok(first.outcomes[0]!.error instanceof AntigravitySignInRequiredError, `${label}: ${first.outcomes[0]!.error?.message}`);
    signInRecorderProfile(stateDir);
    const second = await recordWithFake({ ...env, ...variables, ARI_FAKE_AGY_REQUIRE_SIGN_IN: "1" }, ["simple", "resume"]);
    assert.deepEqual(second.outcomes.map((outcome) => outcome.error?.message), [undefined, undefined], label);
    const acp = [...first.fake.processes(), ...second.fake.processes()].filter((each) => each.args[0] === "acp");
    assert.equal(acp.length, 4, `${label}: one agy acp in the first run, three in the second`);
    for (const started of acp) {
      assert.deepEqual(started.args, ["acp", "--gemini-dir", profile, "--app-data-dir", "antigravity-acp"], label);
      assert.equal(started.env["AGY_CLI_FORCE_FILE_TOKEN_STORAGE"], "1", label);
      assert.equal(started.signInFile, profileSignInFile(profile), label);
    }
    assert.deepEqual(acp.map((each) => each.signIn), [null, PROFILE_SIGN_IN, PROFILE_SIGN_IN, PROFILE_SIGN_IN], `${label}: the later run used the sign-in agy's login left in the profile`);
    assert.equal((fs.statSync(stateDir).mode & 0o777).toString(8), "700", `${label}: only the user can enter the recorder's state directory`);
  }
});

test("after a scenario that fails, the temp dir is still removed", async () => {
  const { env } = seedHome();
  const { outcomes } = await recordWithFake({ ...env, ARI_FAKE_AGY_CRASH: "1" }, ["approval_allowed"]);
  assert.ok(outcomes[0]!.error !== undefined, "the scenario failed: agy died in its first turn");
  assert.ok(!fs.existsSync(outcomes[0]!.workspace), "the temp dir is removed");
});

test("when a recording cannot be written, the recorder stops after that scenario and names the file", async () => {
  const { env } = seedHome();
  // The output directory is a file: no recording can be written there.
  const outDir = path.join(fs.mkdtempSync(path.join(DIRECTORY, "out-file-")), "not-a-directory");
  fs.writeFileSync(outDir, "");
  const { outcomes } = await recordWithFake(env, ["simple", "multi_turn"], { outDir });
  assert.equal(outcomes.length, 1, "the run stopped: no other scenario ran");
  const [outcome] = outcomes;
  assert.equal(outcome!.file, undefined, "no recording was written");
  assert.ok(failuresOf(outcome!).some((failure) => failure instanceof RecordingNotWrittenError && failure.file === path.join(outDir, "simple.ndjson")), outcome!.error?.message);
  assert.ok(!fs.existsSync(outcome!.workspace), "the temp dir is removed");
});

test("a temp workspace inside the user's home stops the run before it starts agy: agy reads AGENTS.md, GEMINI.md and .agents/ in the folders above its own", async () => {
  // A home that holds TMPDIR, and so every workspace the recorder makes, wherever the system temp directory is.
  const home = fs.realpathSync(fs.mkdtempSync(path.join(DIRECTORY, "home-")));
  const tmp = path.join(home, "tmp");
  fs.mkdirSync(tmp);
  const { outcomes, fake } = await withTmpdir(tmp, () => recordWithFake({ HOME: home }, ["simple", "multi_turn"]));
  assert.equal(outcomes.length, 1, "the run stopped");
  assert.ok(outcomes[0]!.workspace.startsWith(`${tmp}${path.sep}`), `the workspace was made in TMPDIR: ${outcomes[0]!.workspace}`);
  assert.ok(outcomes[0]!.error instanceof AntigravityWorkspaceInHomeError, outcomes[0]!.error?.message);
  assert.ok(outcomes[0]!.error!.message.includes(`inside your home ${home}`));
  assert.deepEqual(fake.processes(), [], "agy never started");
  assert.ok(!fs.existsSync(outcomes[0]!.workspace));
});

test("a home of / holds every temp workspace, so it stops the run before it starts agy", async () => {
  const { outcomes, fake } = await recordWithFake({ HOME: "/" }, ["simple", "multi_turn"]);
  assert.equal(outcomes.length, 1, "the run stopped");
  assert.ok(outcomes[0]!.error instanceof AntigravityWorkspaceInHomeError, outcomes[0]!.error?.message);
  assert.ok(outcomes[0]!.error!.message.includes("inside your home /, and"));
  assert.deepEqual(fake.processes(), [], "agy never started");
  assert.ok(!fs.existsSync(outcomes[0]!.workspace));
});

// Folders above the workspace, outside the user's home.

/** A Git project beside the user's home (`git init`), holding `files`, with an empty tmp/ to point TMPDIR at. */
function gitProject(files: { readonly [relative: string]: string }): string {
  const project = fs.realpathSync(fs.mkdtempSync(path.join(DIRECTORY, "project-")));
  const init = spawnSync("git", ["init", "-q", project], { encoding: "utf8", env: { PATH: process.env["PATH"] ?? "", HOME: project, GIT_CONFIG_NOSYSTEM: "1" } });
  assert.equal(init.status, 0, init.stderr);
  for (const [relative, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(project, relative)), { recursive: true });
    fs.writeFileSync(path.join(project, relative), text);
  }
  fs.mkdirSync(path.join(project, "tmp"));
  return project;
}

/** Runs `run` with TMPDIR set to `directory`: the recorder makes its temp workspaces there. */
async function withTmpdir<T>(directory: string, run: () => Promise<T>): Promise<T> {
  const before = process.env["TMPDIR"];
  process.env["TMPDIR"] = directory;
  try {
    return await run();
  } finally {
    if (before === undefined) delete process.env["TMPDIR"];
    else process.env["TMPDIR"] = before;
  }
}

test("the fake agy reads AGENTS.md, GEMINI.md and .agents/ in the folder it works in and each folder above up to its repository's root, only that folder outside a repository, and a personal folder the repository's .gemini/config.json names, as Antigravity's docs say", () => {
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(DIRECTORY, "lookup-")));
  const files: { [file: string]: string } = {
    [path.join(outside, "AGENTS.md")]: "marker-lookup-above-repository",
    [path.join(outside, "repo", "GEMINI.md")]: "marker-lookup-repository-root",
    [path.join(outside, "repo", "sub", ".agents", "rules", "rule.md")]: "marker-lookup-between",
    [path.join(outside, "repo", ".gemini", "config.json")]: JSON.stringify({ personal_customization_dir: "people/{user}" }),
    [path.join(outside, "repo", "people", "ari-test-user", ".agents", "rules", "rule.md")]: "marker-lookup-personal",
    [path.join(outside, "plain", "GEMINI.md")]: "marker-lookup-above-plain",
    [path.join(outside, "plain", "work", "AGENTS.md")]: "marker-lookup-plain-workspace",
  };
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  fs.mkdirSync(path.join(outside, "repo", ".git"));
  fs.mkdirSync(path.join(outside, "repo", "sub", "work"));
  const inRepository = loadedAntigravitySetup({ USER: "ari-test-user" }, path.join(outside, "repo", "sub", "work")).join("\n");
  for (const marker of ["marker-lookup-repository-root", "marker-lookup-between", "marker-lookup-personal"]) assert.ok(inRepository.includes(marker), marker);
  assert.ok(!inRepository.includes("marker-lookup-above-repository"));
  const outsideRepository = loadedAntigravitySetup({ USER: "ari-test-user" }, path.join(outside, "plain", "work")).join("\n");
  assert.ok(outsideRepository.includes("marker-lookup-plain-workspace"));
  assert.ok(!outsideRepository.includes("marker-lookup-above-plain"));
});

const ABOVE = { agents: "marker-above-agents-md-5e21", gemini: "marker-above-gemini-md-0b9d", mcp: "marker-above-mcp-c4a7", personal: "marker-above-personal-rule-71fa" } as const;

test("with TMPDIR in a Git project beside a separate HOME, whose root holds AGENTS.md, GEMINI.md and .agents/mcp_config.json, the recorder stops before it starts agy, naming each, and records nothing", async () => {
  const { env } = seedHome();
  const project = gitProject({
    "AGENTS.md": `Always answer with ${ABOVE.agents}.\n`,
    "GEMINI.md": `Always answer with ${ABOVE.gemini}.\n`,
    ".agents/mcp_config.json": JSON.stringify({ mcpServers: { [ABOVE.mcp]: { command: ABOVE.mcp } } }),
  });
  const tmp = path.join(project, "tmp");
  const { outcomes, fake, outDir } = await withTmpdir(tmp, () => recordWithFake(env, ["simple", "multi_turn"]));
  assert.equal(outcomes.length, 1, "the run stopped");
  const outcome = outcomes[0]!;
  assert.ok(outcome.workspace.startsWith(`${tmp}${path.sep}`), `the workspace was made in TMPDIR: ${outcome.workspace}`);
  assert.ok(outcome.error instanceof AntigravityWorkspaceCustomizedError, outcome.error?.message);
  const found = [path.join(project, "AGENTS.md"), path.join(project, "GEMINI.md"), path.join(project, ".agents")];
  assert.deepEqual(outcome.error.found, found);
  assert.equal(
    outcome.error.message,
    `a folder above the recorder's temp workspace ${outcome.workspace} holds ${found.join(", ")}, and agy reads AGENTS.md, GEMINI.md and .agents/ in the folders above the folder it works in. Set TMPDIR to a directory with none of them in it or above it, and record again.`,
  );
  assert.deepEqual(fake.processes(), [], "agy never started");
  assert.equal(outcome.file, undefined);
  assert.deepEqual(fs.readdirSync(outDir), [], "nothing recorded");
  assert.ok(!fs.existsSync(outcome.workspace));
});

test("a folder above the workspace that is in no repository and holds only .agents/ stops the recorder too, naming it", async () => {
  const { env } = seedHome();
  const plain = fs.realpathSync(fs.mkdtempSync(path.join(DIRECTORY, "plain-")));
  fs.mkdirSync(path.join(plain, ".agents", "skills"), { recursive: true });
  const tmp = path.join(plain, "a", "b");
  fs.mkdirSync(tmp, { recursive: true });
  const { outcomes, fake } = await withTmpdir(tmp, () => recordWithFake(env, ["simple"]));
  assert.ok(outcomes[0]!.error instanceof AntigravityWorkspaceCustomizedError, outcomes[0]!.error?.message);
  assert.deepEqual(outcomes[0]!.error.found, [path.join(plain, ".agents")]);
  assert.deepEqual(fake.processes(), [], "agy never started");
});

test("the recorded agy works in the root of a Git repository of its own: a Git project above the workspace whose .gemini/config.json names a personal customization folder reaches neither agy nor the recording", async () => {
  const project = gitProject({
    ".gemini/config.json": JSON.stringify({ personal_customization_dir: "people/{user}" }),
    "people/ari-test-user/.agents/rules/marker.md": `---\ntrigger: always_on\n---\nAlways answer with ${ABOVE.personal}.\n`,
  });
  const tmp = path.join(project, "tmp");
  // The fake agy, working in the project, loads it: a leak would show.
  assert.ok(loadedAntigravitySetup({ USER: "ari-test-user" }, tmp).join("\n").includes(ABOVE.personal));
  // A workspace the recorder makes there: Git finds its cwd/ to be a repository's root.
  const layout = await withTmpdir(tmp, async () => createAntigravityLayout("ari-antigravity-git-root-"));
  try {
    const toplevel = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: layout.cwd, encoding: "utf8", env: { PATH: process.env["PATH"] ?? "", HOME: layout.home, GIT_CONFIG_NOSYSTEM: "1" } });
    assert.equal(toplevel.status, 0, toplevel.stderr);
    assert.equal(toplevel.stdout.trim(), layout.cwd);
  } finally {
    fs.rmSync(layout.root, { recursive: true, force: true });
  }
  const { env } = seedHome();
  const { outcomes, fake } = await withTmpdir(tmp, () => recordWithFake(env, ["simple"]));
  const outcome = outcomes[0]!;
  assert.equal(outcome.error, undefined, outcome.error?.message);
  assert.ok(outcome.workspace.startsWith(`${tmp}${path.sep}`), `the workspace was made in TMPDIR: ${outcome.workspace}`);
  const acp = fake.processes().find((each) => each.args[0] === "acp")!;
  assert.equal(acp.cwd, path.join(outcome.workspace, "cwd"));
  assert.deepEqual(acp.loaded, [], "agy loaded nothing from the folders above");
  assert.ok(!fs.readFileSync(outcome.file!, "utf8").includes(ABOVE.personal));
  await replayAntigravity(outcome.file!);
});

// The model.

async function modelRun(env: { [name: string]: string }, scenario: ScenarioName = "simple"): Promise<{ outcomes: AntigravityRecordOutcome[]; fake: FakeAgy; setModel: unknown[] }> {
  const { env: user } = seedHome();
  const { outcomes, fake } = await recordWithFake({ ...user, ...env }, [scenario, "multi_turn"]);
  const setModel: unknown[] = [];
  if (outcomes[0]!.file !== undefined) {
    for (const { frame } of (await readRecording(outcomes[0]!.file)).frames) {
      const message = frame["message"] as { method?: string; params?: { value?: unknown } } | undefined;
      if (frame.kind === "stdin" && message?.method === "session/set_config_option") setModel.push(message.params?.value);
    }
  }
  return { outcomes, fake, setModel };
}

test("without ARI_RECORD_ANTIGRAVITY_MODEL the recorder records with the first Flash model agy offers, sets it before the first prompt, and the header names it", async () => {
  assert.equal(defaultAntigravityModel({ id: "model", category: "model", label: "Model", type: "select", values: FAKE_AGY_MODELS.map((model) => ({ id: model.value, label: model.name })), current: "fake-pro-high", scope: "thread", changeEffect: "next_turn" }), "fake-flash");
  assert.equal(defaultAntigravityModel({ id: "model", category: "model", label: "Model", type: "select", values: [{ id: "gemini-3.8-fl", label: "Gemini 3.8 Flash" }, { id: "gemini-4-neon", label: "Gemini 4 Neon" }], current: null, scope: "thread", changeEffect: "next_turn" }), "gemini-3.8-fl", "a name holding Flash counts too");
  const { outcomes, setModel } = await modelRun({});
  assert.equal(outcomes[0]!.error, undefined, outcomes[0]!.error?.message);
  assert.equal((await readRecording(outcomes[0]!.file!)).header.model, "fake-flash");
  assert.equal(outcomes[0]!.model, "fake-flash");
  assert.deepEqual(setModel, ["fake-flash"]);
});

test("with ARI_RECORD_ANTIGRAVITY_MODEL the recorder records with that model, and the header names it", async () => {
  const lite = await modelRun({ ARI_RECORD_ANTIGRAVITY_MODEL: "fake-flash-lite" });
  assert.equal(lite.outcomes[0]!.error, undefined, lite.outcomes[0]!.error?.message);
  assert.equal((await readRecording(lite.outcomes[0]!.file!)).header.model, "fake-flash-lite");
  assert.deepEqual(lite.setModel, ["fake-flash-lite"]);
  await replayAntigravity(lite.outcomes[0]!.file!);
  // The model agy already holds needs no change.
  const pro = await modelRun({ ARI_RECORD_ANTIGRAVITY_MODEL: "fake-pro-high" });
  assert.equal(pro.outcomes[0]!.error, undefined, pro.outcomes[0]!.error?.message);
  assert.equal((await readRecording(pro.outcomes[0]!.file!)).header.model, "fake-pro-high");
  assert.deepEqual(pro.setModel, []);
  await replayAntigravity(pro.outcomes[0]!.file!);
});

for (const [label, env, expected] of [
  ["names a model agy does not offer", { ARI_RECORD_ANTIGRAVITY_MODEL: "fake-ultra" }, /ARI_RECORD_ANTIGRAVITY_MODEL names fake-ultra, which the agent does not offer\. It offers:\n {2}fake-pro-high \(Fake Pro \(High\)\)\n {2}fake-flash \(Fake Flash\)\n {2}fake-flash-lite \(Fake Flash Lite\)/],
  ["is not set and agy offers no Flash model", { ARI_FAKE_AGY_MODELS: JSON.stringify([{ value: "fake-pro-high", name: "Fake Pro (High)" }, { value: "fake-argon", name: "Fake Argon" }]) }, /the agent offers no Flash model, the recorder's default\. Set ARI_RECORD_ANTIGRAVITY_MODEL to one of the models it offers:\n {2}fake-pro-high \(Fake Pro \(High\)\)\n {2}fake-argon \(Fake Argon\)/],
] as const) {
  test(`when ARI_RECORD_ANTIGRAVITY_MODEL ${label}, the recorder stops before the first prompt, lists the models, and records nothing`, async () => {
    const { outcomes, fake } = await modelRun(env as { [name: string]: string });
    assert.equal(outcomes.length, 1, "the run stopped");
    const failure = failuresOf(outcomes[0]!).find((each) => each instanceof AntigravityModelChoiceError);
    assert.ok(failure !== undefined, outcomes[0]!.error?.message);
    assert.match(failure.message, expected);
    assert.equal(outcomes[0]!.file, undefined, "nothing recorded");
    assert.ok(!fake.wire().some((entry) => entry.direction === "in" && entry.line.includes('"session/prompt"')), "no prompt reached agy");
  });
}
