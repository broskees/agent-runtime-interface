// `ari/drivers/antigravity`: the Google Antigravity CLI over ACP. Quirks it
// keeps:
// - by default (`profile: "user"`) it runs `agy acp` with nothing added, so
//   `agy` uses the user's own profile, settings, conversations and sign-in,
//   kept where `agy` itself keeps them; every such instance shares the user's
//   one Google account;
// - with `profile: "instance"` each instance gets its own profile directory
//   (`<stateDir>/profile`), passed as `--gemini-dir`, and `agy` keeps the
//   instance's Google sign-in in that profile's file storage, never in the OS
//   keyring's one entry that every `agy` on the machine shares, so such
//   instances never share a Google sign-in (see
//   ANTIGRAVITY_INSTANCE_PROFILE_ENVIRONMENT);
// - only its version command runs with the self-updater off: a status check
//   must not update the binary it checks;
// - `agy` gets the environment the host gives it, Google credentials
//   included; a host that wants one kept from the agent lists it in its
//   `process.envPolicy.stripAmbient`;
// - permission prompts take fixed choices only (`allowCustomAnswer: false`);
// - the agent can checkpoint the workspace but cannot roll back its
//   conversation, so `rollbackThread` rejects with `unsupported` before it
//   does anything, and touches no file;
// - it runs the `agy` the user installed (`command`, by default `agy` on
//   PATH) and never downloads, installs or updates one: an `agy` older than
//   1.5.0 is refused, naming `agy update`, and a config that still names a
//   setting of the managed install ARI used to offer (`installation`,
//   `releaseManifestUrl`, `version`) is refused by `create()`, naming how to
//   install `agy`;
// - a launch of its own subagents (`invoke_subagent`, a swarm `add`) is a
//   subagent under the call per subagent launched, once the call completes;
//   `agy` then runs them detached and says nothing more of them over ACP, so
//   each record settles with its launch (`readAntigravitySubagents`);
// - its v1 `initialize` does not advertise `subagents`: the live `agy`
//   recordings pin the handshake, and nobody has recorded what `agy` sends a
//   client that advertises it (docs/drivers/antigravity.md, "Subagents");
// - a v1 `agy` that answers `initialize` with no `mcpCapabilities` at all
//   still takes the host's HTTP MCP servers (`antigravityMcpTransports`);
// - its shell tool, `run_command`, asks permission with the command in
//   `rawInput.CommandLine` and the directory in `rawInput.Cwd`, which the
//   host gets as the request's command and directory
//   (`readAntigravityPermissionCommand`).

import * as fs from "node:fs/promises";
import * as path from "node:path";
import { callErrors } from "../../errors.ts";
import type { RollbackThreadInput } from "../../generated/session.ts";
import type { ThreadSnapshot } from "../../generated/thread.ts";
import type { HostServices, Session } from "../../runtime.ts";
import {
  ANTIGRAVITY_CLI_MANIFEST,
  ANTIGRAVITY_CONFIG_SCHEMA,
  ANTIGRAVITY_DEFAULT_CONFIG,
  ANTIGRAVITY_INSTALL_STEP,
  ANTIGRAVITY_PROFILES,
  ANTIGRAVITY_UPDATE_STEP,
  meta,
} from "../../meta/antigravity.ts";
import type { AntigravityConfig } from "../../meta/antigravity.ts";
import type { Driver } from "../../runtime.ts";
import type { Capabilities } from "../../generated/capabilities.ts";
import type { AcpHandshake } from "../acp/connection.ts";
import { createAcpDriver } from "../acp/driver.ts";
import type * as V1 from "../acp/generated/v1.ts";
import type { AcpAgentModes, AcpSeenToolCall, AcpSubagentLaunch, AcpToolCallView } from "../acp/session.ts";
import type { SubagentOutcome } from "../../generated/subagent.ts";

export type { AntigravityConfig } from "../../meta/antigravity.ts";
export { ANTIGRAVITY_CLI_MANIFEST, ANTIGRAVITY_CONFIG_SCHEMA, ANTIGRAVITY_DEFAULT_CONFIG, ANTIGRAVITY_INSTALL_STEP, ANTIGRAVITY_PROFILES, ANTIGRAVITY_UPDATE_STEP } from "../../meta/antigravity.ts";

/** The settings of the managed install ARI no longer offers. A config that names one is refused. */
export const ANTIGRAVITY_REMOVED_SETTINGS: readonly string[] = ["installation", "releaseManifestUrl", "version"];

/** The instance's own profile directory, for `profile: "instance"`. */
export function antigravityProfile(host: HostServices<unknown>): string {
  return `${host.paths.stateDir}/profile`;
}

/**
 * The variable the driver gives `agy acp` with `profile: "instance"`, beside
 * the profile flags: `AGY_CLI_FORCE_FILE_TOKEN_STORAGE`. `agy` 1.5.16 and
 * later keep a Google sign-in in the OS keyring's one entry (service
 * `gemini`, account `antigravity`), whatever `--gemini-dir` says, unless this
 * is set; then in `<profile>/antigravity-acp/antigravity-oauth-token` (they
 * log "Using file-based token storage because AGY_CLI_FORCE_FILE_TOKEN_STORAGE
 * is set"). So the profile flags alone do not keep the sign-in apart, and the
 * two always go together. `AGY_ACP_FORCE_FILE_STORAGE` and `GEMINI_HOME` are
 * not in the 1.5.x binary.
 */
const ANTIGRAVITY_INSTANCE_PROFILE_ENVIRONMENT: { readonly [name: string]: string } = { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1" };

/** The switch of the CLI's self-updater, for the version command only. */
const ANTIGRAVITY_PROBE_ENVIRONMENT: { readonly [name: string]: string } = { AGY_CLI_DISABLE_AUTO_UPDATE: "true" };

/** Refuses a config that still names a managed-install setting: ARI runs the user's own `agy` and never installs one. */
function refuseManagedInstallSettings(config: AntigravityConfig): void {
  const named = ANTIGRAVITY_REMOVED_SETTINGS.filter((setting) => Object.hasOwn(config, setting));
  if (named.length === 0) return;
  throw callErrors.validation(
    named.map((setting) => ({ path: [setting], message: "ARI no longer installs the Antigravity CLI" })),
    `ARI no longer downloads, installs or updates the Antigravity CLI (agy), so the config may not name ${named.join(", ")}. Remove ${named.length === 1 ? "it" : "them"}; the driver runs the agy on PATH, or the one \`command\` names. ${ANTIGRAVITY_INSTALL_STEP}`,
  );
}

/** Refuses a `profile` other than `user` or `instance`: it decides whose sign-in `agy` uses, so a typo must not fall back to one. */
function refuseUnknownProfile(config: AntigravityConfig): void {
  if (config.profile === undefined || ANTIGRAVITY_PROFILES.includes(config.profile)) return;
  throw callErrors.validation(
    [{ path: ["profile"], message: 'must be "user" or "instance"' }],
    `The Antigravity profile must be "user" (the user's own agy profile and sign-in) or "instance" (a profile private to this instance), not ${JSON.stringify(config.profile)}.`,
  );
}

/**
 * Antigravity's modes in ARI terms, from the descriptions `agy` 1.5 gives its
 * `mode` option (the committed recordings in test/drivers/antigravity/recordings/):
 * `default` "Ask before edits and commands, per your permission settings",
 * `accept-edits` "Approve file edits in the workspace without asking", `auto`
 * "Approve edits and safe commands; ask before irreversible actions" and
 * `plan` "Plan carefully before executing a task". Any other id keeps its
 * name. `agy` has no mode that acts without asking, so the driver enforces a
 * host's `full_access` at the client boundary: `agy` stays in `default`, and
 * the driver answers each permission request with the narrowest accepting
 * option.
 */
export const ANTIGRAVITY_MODES: AcpAgentModes = {
  ids: {
    default: { mode: "approval_required", interaction: "default" },
    "accept-edits": { mode: "auto_accept_edits", interaction: "default" },
    auto: { mode: "auto", interaction: "default" },
    plan: { interaction: "plan" },
  },
  clientBoundary: { full_access: "default" },
  known: true,
};

/**
 * How a launched subagent's record settles: with its launch, since `agy` runs
 * it detached and never reports its end over ACP. The record would otherwise
 * read `running` for good.
 */
const LAUNCHED: SubagentOutcome = { status: "completed", summary: "Launched; Antigravity runs it in the background and doesn't report when it ends." };

/** Most workers one swarm `add` call shows: its `n` is the model's, and must not open a record per number it names. */
const MAX_SWARM_LAUNCHES = 64;

function asRecord(value: unknown): { readonly [key: string]: unknown } | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as { readonly [key: string]: unknown }) : undefined;
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/**
 * The subagents a completed launch call of `agy` started (docs/drivers/antigravity.md, "Subagents").
 * `invoke_subagent` takes `{ Role, Prompt }`, one subagent per call in agy 1.5, or a batch,
 * `{ Subagents: [{ Role, Prompt }, ...] }`. `swarm` with `action: "add"` adds workers: one per task, at least `n`,
 * named `<name>-<k>` when there are several, each told the `brief` and its task. A launch counts once its call
 * completes, and its record settles then (`LAUNCHED`): agy runs the subagents detached and never reports their end.
 * A worker whose conversation the call's output names (`conversation_id`) keeps it as its native id. An MCP tool of
 * the same name launches nothing.
 */
function readAntigravitySubagents(call: AcpToolCallView): AcpSubagentLaunch[] | undefined {
  if (call.status !== "completed" || asRecord(call.meta)?.["is_mcp_tool_call"] === true) return undefined;
  const input = asRecord(call.input);
  const launches = call.name === "invoke_subagent" ? invokedSubagents(input) : call.name === "swarm" && nonEmpty(input?.["action"])?.toLowerCase() === "add" ? swarmWorkers(input!) : [];
  const conversation = launches.length === 1 ? nonEmpty(asRecord(call.rawOutput)?.["conversation_id"]) : undefined;
  const native = (ordinal: number): AcpSubagentLaunch["native"] => (conversation === undefined ? { id: null, strength: "none", ordinal } : { id: conversation, strength: "strong" });
  return launches.map((launch, ordinal) => ({ native: native(ordinal), ...launch, outcome: LAUNCHED }));
}

function invokedSubagents(input: { readonly [key: string]: unknown } | undefined): Array<{ name: string; prompt: string }> {
  const entries = Array.isArray(input?.["Subagents"]) ? (input["Subagents"] as unknown[]) : [input];
  const launches = entries.map(asRecord).map((entry) => ({ name: entry?.["Role"], prompt: entry?.["Prompt"] }));
  // Every entry names its role and prompt, or the call is not a launch this driver knows.
  return launches.every((launch): launch is { name: string; prompt: string } => typeof launch.name === "string" && typeof launch.prompt === "string") ? launches : [];
}

function swarmWorkers(input: { readonly [key: string]: unknown }): Array<{ name?: string; prompt?: string }> {
  const name = nonEmpty(input["name"])?.replace(/^@/, "");
  const brief = nonEmpty(input["brief"]);
  const tasks = Array.isArray(input["tasks"]) ? input["tasks"].map(nonEmpty) : [];
  const asked = typeof input["n"] === "number" && Number.isFinite(input["n"]) ? Math.trunc(input["n"]) : 0;
  const count = Math.min(Math.max(tasks.length, asked, 1), MAX_SWARM_LAUNCHES);
  return Array.from({ length: count }, (_, index) => {
    const task = tasks[index];
    const prompt = brief !== undefined && task !== undefined ? `${brief}\n\n${task}` : (task ?? brief);
    const worker = name === undefined ? undefined : count === 1 ? name : `${name}-${index + 1}`;
    return { ...(worker === undefined ? {} : { name: worker }), ...(prompt === undefined ? {} : { prompt }) };
  });
}

/** The programmatic name of `agy`'s own shell tool. */
const RUN_COMMAND = "run_command";

/**
 * The command a permission request for `agy`'s own shell tool asks to run,
 * and where (docs/drivers/antigravity.md, "Command permissions"). `agy` 1.5.17
 * opens an execute call named `run_command`, then asks about it with the same
 * name and kind and a `rawInput` that holds the whole command in
 * `CommandLine` and, when it names one, the directory in `Cwd`; it leaves
 * `rawInput.command`, ACP's usual place, empty.
 *
 * One rule over every frame the session saw for the call id (`seen`) and the
 * request itself:
 * 1. an MCP mark (`_meta.is_mcp_tool_call`) on any of them, and no
 *    `CommandLine` key in the request's `rawInput`: an MCP tool, which the
 *    base reads as it reads any agent's (`rawInput.command`);
 * 2. else, `run_command` named by any of them: this reader's call alone,
 *    never the base's, whatever its input holds. It
 *    gives `[CommandLine]` only when the request names `run_command` with
 *    kind `execute`, every name seen is `run_command`, every kind seen is
 *    `execute`, no MCP mark was seen, and `CommandLine` and `Cwd` pass the
 *    checks below; anything else gives no command;
 * 3. else, not `agy`'s shell tool, whatever its input holds: the base reads
 *    it.
 *
 * The command goes to the host as one string, exactly as sent, and `Cwd`
 * exactly as sent; with no `Cwd` the base keeps the thread's directory. The
 * title and `toolSummary` describe the call and are never a command. A
 * `CommandLine` that is missing, not a string, blank or holds a NUL byte, a
 * `command` beside it (two fields would name a command), or a `Cwd` that is
 * not an absolute path or holds a NUL byte gives no command: no process runs a
 * command line, and no file system opens a path, with a NUL byte in it.
 */
function isMcpToolCall(meta: unknown): boolean {
  return asRecord(meta)?.["is_mcp_tool_call"] === true;
}

function readAntigravityPermissionCommand(toolCall: unknown, seen: AcpSeenToolCall | undefined): { command?: string[]; cwd?: string } | undefined {
  const call = asRecord(toolCall) ?? {};
  const input = asRecord(call["rawInput"]);
  const hasCommandLine = input !== undefined && Object.hasOwn(input, "CommandLine");
  const names = [...(seen?.names ?? []), call["name"]];
  const kinds = [...(seen?.kinds ?? []), call["kind"]];
  const mcp = seen?.marked === true || isMcpToolCall(call["_meta"]);
  if (mcp && !hasCommandLine) return undefined;
  if (!names.includes(RUN_COMMAND)) return undefined;
  if (mcp || !names.every((name) => name === RUN_COMMAND) || !kinds.every((kind) => kind === "execute")) return {};
  const commandLine = input?.["CommandLine"];
  if (input === undefined || typeof commandLine !== "string" || commandLine.trim() === "" || commandLine.includes("\0") || Object.hasOwn(input, "command")) return {};
  if (!Object.hasOwn(input, "Cwd")) return { command: [commandLine] };
  const cwd = input["Cwd"];
  if (typeof cwd !== "string" || cwd.includes("\0") || !path.isAbsolute(cwd)) return {};
  return { command: [commandLine], cwd };
}

/**
 * The host MCP transports `agy` takes. ACP v1 reads an `initialize` without
 * `mcpCapabilities` as stdio only, but `agy` 1.5.x sends none and still takes
 * HTTP servers on `session/new`: a live run of the unmodified `agy acp`
 * 1.5.24 found that (docs/drivers/antigravity.md, "HTTP MCP servers"). A
 * native `session/resume` goes through the same check; a regression test
 * covers it, not a live run. So a v1 answer with no `mcpCapabilities` field
 * adds `http`. An `agy` that sends the field is taken at its word, so
 * `http: false` and a malformed `null` stay refused; SSE and ACP v2 gain
 * nothing.
 */
function antigravityMcpTransports(accepted: Capabilities["mcp"]["acceptsHostServers"], handshake: AcpHandshake): Capabilities["mcp"]["acceptsHostServers"] {
  if (handshake.version !== 1 || accepted.includes("http")) return accepted;
  const advertised = (handshake.agentCapabilities as V1.AgentCapabilities | undefined)?.mcpCapabilities;
  if (advertised !== undefined) return accepted;
  return [...accepted, "http"];
}

/** An Antigravity driver. */
export function createAntigravityDriver(): Driver<AntigravityConfig> {
  const driver = createAcpDriver<AntigravityConfig>({
    kind: "antigravity",
    metadata: meta.metadata,
    configSchema: ANTIGRAVITY_CONFIG_SCHEMA,
    defaultConfig: () => ({ ...ANTIGRAVITY_DEFAULT_CONFIG, configDependencies: {} }),
    cliManifest: ANTIGRAVITY_CLI_MANIFEST,
    testedRange: { min: "1.5.0", below: "1.6.0", updateStep: ANTIGRAVITY_UPDATE_STEP },
    launchIdentity: (config) => config.command,

    probeTarget: async (context) => ({ kind: "command", command: context.config.command, versionArgs: ["--version"], env: { ...ANTIGRAVITY_PROBE_ENVIRONMENT } }),

    async launch(context) {
      // The user's own profile: agy finds their settings, conversations and sign-in where it always does.
      if (context.config.profile !== "instance") return { command: context.config.command, args: ["acp"], env: {} };
      const profile = antigravityProfile(context.host as HostServices<unknown>);
      await fs.mkdir(profile, { recursive: true, mode: 0o700 });
      const args = ["acp", "--gemini-dir", profile, "--app-data-dir", "antigravity-acp"];
      return { command: context.config.command, args, env: { ...ANTIGRAVITY_INSTANCE_PROFILE_ENVIRONMENT } };
    },

    agentModes: () => ANTIGRAVITY_MODES,

    subagents: readAntigravitySubagents,

    permissionCommand: { marked: isMcpToolCall, read: readAntigravityPermissionCommand },

    // Its handshake stays as the live recordings pin it until someone records `agy` with `subagents` advertised.
    advertiseSubagents: false,

    adjustCapabilities: (capabilities, _config, handshake) => ({
      ...capabilities,
      mcp: { ...capabilities.mcp, acceptsHostServers: antigravityMcpTransports(capabilities.mcp.acceptsHostServers, handshake) },
      // Launches only: a record settles with its launch, and agy says nothing of a subagent over ACP after that.
      subagents: { supported: true, exposesThreadIds: false, lifecycle: false, wait: false, stop: false },
      // Antigravity's permission prompts take one of their fixed choices, never a typed answer.
      requests: { ...capabilities.requests, allowCustomAnswer: false },
      checkpointing: { ...capabilities.checkpointing, conversationRollback: false, rollbackReturnsSnapshot: false },
      threads: { ...capabilities.threads, rollback: false },
    }),

    decorateSession(session) {
      const decorated = session as Session;
      // Rejected first, before any file or process is touched: the agent cannot roll back its conversation.
      decorated.rollbackThread = (input: RollbackThreadInput): Promise<ThreadSnapshot> => {
        void input;
        return Promise.reject(callErrors.unsupported("threads.rollback", "Antigravity can checkpoint the workspace but cannot roll back its conversation"));
      };
      return decorated;
    },
  });
  return {
    ...driver,
    async create(host, input) {
      refuseManagedInstallSettings(input.config);
      refuseUnknownProfile(input.config);
      return driver.create(host, input);
    },
  };
}

export const antigravityDriver: Driver<AntigravityConfig> = createAntigravityDriver();

export default antigravityDriver;
