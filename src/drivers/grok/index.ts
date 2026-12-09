// `ari/drivers/grok`: xAI's Grok Build CLI as an ACP agent. Quirks it keeps:
// - Grok takes its permission mode on its command line, as a public client
//   that xAI built launches it (docs/drivers/grok.md): no mode named, `grok agent
//   stdio`, so the user's own Grok config applies; `approval_required`,
//   `--permission-mode default`; `auto`, `--permission-mode auto`;
//   `full_access`, `agent --always-approve`. Grok has no launch mode that
//   accepts edits only (it treats a settings-only `acceptEdits` as asking),
//   so `auto_accept_edits`, `read_only` and the plan interaction are refused;
// - the mode is fixed for the session's one Grok process, which every thread
//   shares: the session's first thread decides it, and a thread, resume,
//   fork or turn that names another is refused (`switchInSession` false).
//   Grok's ACP session modes play no part in permissions;
// - under `auto`, Grok asks only about what its classifier refused, so every
//   such request reaches the host; the driver never answers one itself;
// - its probe runs `grok --version` with `GROK_DISABLE_AUTOUPDATER=1`, so a
//   health check never starts the updater;
// - it runs the `grok` the user installed and never updates it; a `grok`
//   older than 1.0.70 is refused, naming `grok update`;
// - Grok runs each subagent in a child session of its own, without ACP's
//   `subagent_update`: `_x.ai/session_notification` reports
//   `subagent_spawned` and `subagent_finished`, and the spawn call and the
//   child's first frame name each other (`GROK_CHILD_TRANSCRIPTS`).

import { createAcpDriver } from "../acp/driver.ts";
import type { AcpAgentModes, AcpChildNotice, AcpChildTranscripts, AcpSpawn, AcpToolCallView } from "../acp/session.ts";
import { GROK_CLI_MANIFEST, GROK_CONFIG_SCHEMA, GROK_DEFAULT_CONFIG, GROK_UPDATE_STEP, meta } from "../../meta/grok.ts";
import type { GrokConfig } from "../../meta/grok.ts";
import type { Driver } from "../../runtime.ts";

export type { GrokConfig } from "../../meta/grok.ts";
export { GROK_CLI_MANIFEST, GROK_CONFIG_SCHEMA, GROK_DEFAULT_CONFIG } from "../../meta/grok.ts";

/** The arguments that start Grok as an ACP agent on stdio with no mode named, in the permission mode the user configured. */
export const GROK_ACP_ARGS: readonly string[] = ["agent", "stdio"];

/** The arguments that start Grok in each ARI runtime mode it can launch in. The order is the one Grok's own client uses. */
export const GROK_LAUNCH_ARGS: { readonly [mode: string]: readonly string[] } = {
  approval_required: ["--permission-mode", "default", "agent", "stdio"],
  auto: ["--permission-mode", "auto", "agent", "stdio"],
  full_access: ["agent", "--always-approve", "stdio"],
};

/** Grok's modes: the ones it launches in. Its ACP session modes are not permission modes. */
export const GROK_MODES: AcpAgentModes = { ids: {}, launchModes: Object.keys(GROK_LAUNCH_ARGS), known: true };

/** The arguments for a session's launch mode; undefined is none named. */
export function grokArgs(mode: string | undefined): readonly string[] {
  if (mode === undefined) return GROK_ACP_ARGS;
  const args = GROK_LAUNCH_ARGS[mode];
  if (args === undefined) throw new Error(`Grok has no launch for runtime mode ${mode}`);
  return args;
}

/** An object's fields, or undefined for anything else. */
function fields(value: unknown): { readonly [key: string]: unknown } | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as { [key: string]: unknown }) : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/** The notifications Grok reports a session's own events in, `subagent_spawned` and `subagent_finished` among them. */
const GROK_SESSION_NOTIFICATIONS: ReadonlySet<string> = new Set(["_x.ai/session_notification", "x.ai/session_notification", "_x.ai/session/update"]);

/** The child a spawn's acknowledgement names in its text: `subagent_id: <uuid>` (Grok 2.0.9), or `Agent ID: <uuid>`. */
const ACKNOWLEDGED_CHILD = /(?:^|\n)\s*(?:subagent_id|Agent ID):\s*([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\b/i;

/** Whether a call is Grok's spawn: its `x.ai/tool` meta (Grok 2.0.9), else the tool's name in its title or input. */
function grokSpawns(call: AcpToolCallView, input: { readonly [key: string]: unknown } | undefined): boolean {
  const tool = fields(fields(call.meta)?.["x.ai/tool"]);
  if (tool !== undefined) return tool["name"] === "spawn_subagent";
  const title = call.title.trim().toLowerCase();
  return title === "spawn_subagent" || title === "task" || String(input?.["variant"]).toLowerCase() === "task";
}

/**
 * Grok's subagents, read from a live Grok 2.0.9 run (docs/drivers/grok.md,
 * Sources). Each runs in a child session of its own. `subagent_spawned` on
 * the parent's session names the child (`child_session_id`) and its
 * `description`; the child's first frame names the call that gave it its
 * prompt (`_meta.taskCallId`); the `spawn_subagent` call's result names the
 * child (`subagent_id`), and `subagent_finished` ends it. A call with
 * `resume_from` gives a child more work: it spawned nothing.
 */
export const GROK_CHILD_TRANSCRIPTS: AcpChildTranscripts = {
  lateChildSessions: true,
  spawnOf: (call): AcpSpawn | undefined => {
    const input = fields(call.input);
    if (!grokSpawns(call, input) || text(input?.["resume_from"]) !== undefined) return undefined;
    const output = fields(call.rawOutput);
    const childKey = text(output?.["subagent_id"]) ?? ACKNOWLEDGED_CHILD.exec(call.text)?.[1];
    const ended =
      call.status === "failed"
        ? { status: "failed", failure: { class: "provider_error" as const, message: text(output?.["error"]) ?? text(call.text) ?? "The Grok subagent failed.", retryable: false } }
        : output?.["type"] === "SubagentCompleted"
          ? { status: "completed", ...(text(output["output"]) === undefined ? {} : { summary: text(output["output"])! }) }
          : undefined;
    return { childKey, name: text(input?.["description"]), prompt: text(input?.["prompt"]), ...(ended === undefined ? {} : { ended }) };
  },
  frameSpawnCall: (update) => text(fields(fields(update)?.["_meta"])?.["taskCallId"]),
  notice: (method, params): AcpChildNotice | undefined => {
    if (!GROK_SESSION_NOTIFICATIONS.has(method)) return undefined;
    const ownerSessionId = text(fields(params)?.["sessionId"]);
    const update = fields(fields(params)?.["update"]);
    const childKey = text(update?.["child_session_id"]);
    if (ownerSessionId === undefined || update === undefined || childKey === undefined) return undefined;
    if (update["sessionUpdate"] === "subagent_spawned") return { kind: "spawned", ownerSessionId, childKey, ...(text(update["description"]) === undefined ? {} : { name: text(update["description"])! }) };
    if (update["sessionUpdate"] !== "subagent_finished") return undefined;
    const answer = text(update["output"]);
    switch (update["status"]) {
      case "completed":
        return { kind: "ended", ownerSessionId, childKey, outcome: { status: "completed", ...(answer === undefined ? {} : { summary: answer }) } };
      case "failed":
        return { kind: "ended", ownerSessionId, childKey, outcome: { status: "failed", failure: { class: "provider_error", message: text(update["error"]) ?? "The Grok subagent failed.", retryable: false } } };
      case "cancelled":
        return { kind: "ended", ownerSessionId, childKey, outcome: { status: "cancelled" } };
      default:
        return undefined;
    }
  },
};

export const grokDriver: Driver<GrokConfig> = createAcpDriver<GrokConfig>({
  kind: "grok",
  metadata: meta.metadata,
  configSchema: GROK_CONFIG_SCHEMA,
  defaultConfig: () => ({ ...GROK_DEFAULT_CONFIG, configDependencies: {} }),
  cliManifest: GROK_CLI_MANIFEST,
  testedRange: { min: "1.0.70", below: "1.1.0", updateStep: GROK_UPDATE_STEP },
  launchIdentity: (config) => config.command,
  probeTarget: async ({ config }) => ({ kind: "command", command: config.command, versionArgs: ["--version"], env: { GROK_DISABLE_AUTOUPDATER: "1" } }),
  launch: async ({ config }, _input, mode) => ({ command: config.command, args: [...grokArgs(mode)], env: {} }),
  agentModes: () => GROK_MODES,
  childTranscripts: GROK_CHILD_TRANSCRIPTS,
});

export default grokDriver;
