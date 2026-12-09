// `ari/drivers/kiro`: Kiro CLI over ACP. Quirks it keeps:
// - it launches `kiro-cli acp --agent-engine=v3 --auth-method=cli`: Kiro's
//   default harness may be an older engine with another ACP surface, so V3 is
//   asked for, and `--auth-method=cli` keeps access tokens inside Kiro;
// - Kiro's `autopilot` session option (`on` or `off`) decides whether Kiro
//   asks before it acts, so it is Kiro's mode switch: the driver sets it for
//   a host's mode (`on` under `full_access`, `off` under `approval_required`)
//   and refuses another mode. Kiro's session modes and its `mode` option are
//   its agents (Kiro's V3 migration guide), not permission modes, so the
//   driver neither sets nor reads them as such. A policy without a mode
//   leaves `autopilot` as the user set it, and the thread reports it;
// - it runs the `kiro-cli` the user installed and never updates it; a
//   `kiro-cli` older than 3.0.0 is refused, naming `kiro-cli update`;
// - Kiro runs a subagent inside its parent's session: the spawn call's
//   `_meta.kiro` has kind `agent-subtask` and the subtask's id, and each frame
//   of the subtask carries that id (`KIRO_CHILD_TRANSCRIPTS`).

import { createAcpDriver } from "../acp/driver.ts";
import type { AcpAgentModes, AcpChildTranscripts } from "../acp/session.ts";
import { KIRO_CLI_MANIFEST, KIRO_CONFIG_SCHEMA, KIRO_DEFAULT_CONFIG, KIRO_UPDATE_STEP, meta } from "../../meta/kiro.ts";
import type { KiroConfig } from "../../meta/kiro.ts";
import type { Driver } from "../../runtime.ts";

export type { KiroConfig } from "../../meta/kiro.ts";
export { KIRO_CLI_MANIFEST, KIRO_CONFIG_SCHEMA, KIRO_DEFAULT_CONFIG } from "../../meta/kiro.ts";

export const KIRO_ACP_ARGS: readonly string[] = ["acp", "--agent-engine=v3", "--auth-method=cli"];

/** Kiro's session option that, when `on`, lets it act without asking. */
export const KIRO_AUTOPILOT_OPTION = "autopilot";

/**
 * Kiro's `autopilot` values in ARI terms, as a public Kiro client sets them
 * (`on` for Full access, `off` for Supervised) and live Kiro transcripts show
 * the option: a select of `on` and `off`.
 */
export const KIRO_MODES: AcpAgentModes = {
  optionId: KIRO_AUTOPILOT_OPTION,
  ids: {
    on: { mode: "full_access" },
    off: { mode: "approval_required" },
  },
  known: true,
};

/** An object's fields, or undefined for anything else. */
function fields(value: unknown): { readonly [key: string]: unknown } | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as { [key: string]: unknown }) : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** `_meta.kiro` of a frame or a tool call: its subtask's id, and `agent-subtask` on the call that starts it. */
function kiroSubtask(meta: unknown): { readonly id: string; readonly spawns: boolean } | undefined {
  const kiro = fields(fields(meta)?.["kiro"]);
  const id = text(kiro?.["agentSubtaskId"]);
  return id === undefined ? undefined : { id, spawns: kiro?.["kind"] === "agent-subtask" };
}

/**
 * Kiro's subagents, as a public Kiro client reads them (docs/drivers/kiro.md,
 * Sources): a subtask runs inside its parent's session, its spawn call
 * (`invoke_sub_agent`, input `name` and `prompt`) carries `_meta.kiro` with
 * kind `agent-subtask` and the subtask's id, each of its frames carries that
 * id, and the call ends with the subtask, its result the subtask's answer.
 */
export const KIRO_CHILD_TRANSCRIPTS: AcpChildTranscripts = {
  frameChild: (update) => {
    const subtask = kiroSubtask(fields(update)?.["_meta"]);
    return subtask === undefined || subtask.spawns ? undefined : subtask.id;
  },
  spawnOf: (call) => {
    const subtask = kiroSubtask(call.meta);
    if (subtask === undefined || !subtask.spawns) return undefined;
    const input = fields(call.input);
    const answer = text(call.rawOutput) ?? text(call.text);
    const ended =
      call.status === "completed"
        ? { status: "completed", ...(answer === undefined ? {} : { summary: answer }) }
        : call.status === "failed"
          ? { status: "failed", failure: { class: "provider_error" as const, message: answer ?? "The Kiro subagent failed.", retryable: false } }
          : call.status === "cancelled"
            ? { status: "cancelled" }
            : undefined;
    return { childKey: subtask.id, name: text(input?.["name"]), prompt: text(input?.["prompt"]), ...(ended === undefined ? {} : { ended }) };
  },
};

export const kiroDriver: Driver<KiroConfig> = createAcpDriver<KiroConfig>({
  kind: "kiro",
  metadata: meta.metadata,
  configSchema: KIRO_CONFIG_SCHEMA,
  defaultConfig: () => ({ ...KIRO_DEFAULT_CONFIG, configDependencies: {} }),
  cliManifest: KIRO_CLI_MANIFEST,
  testedRange: { min: "3.0.0", below: "4.0.0", updateStep: KIRO_UPDATE_STEP },
  launchIdentity: (config) => config.command,
  probeTarget: async ({ config }) => ({ kind: "command", command: config.command, versionArgs: ["--version"] }),
  launch: async ({ config }) => ({ command: config.command, args: [...KIRO_ACP_ARGS], env: {} }),
  agentModes: () => KIRO_MODES,
  childTranscripts: KIRO_CHILD_TRANSCRIPTS,
});

export default kiroDriver;
