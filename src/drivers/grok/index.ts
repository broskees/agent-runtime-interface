// `ari/drivers/grok`: xAI's Grok Build CLI as an ACP agent. Quirks it keeps:
// - it launches `grok agent stdio` with no `--permission-mode`, so Grok runs
//   in the permission mode the user configured;
// - Grok's permission modes are `default`, `acceptEdits`, `auto`, `dontAsk`,
//   `bypassPermissions` and `plan` (`grok --help` of Grok 1.0.70). When Grok
//   offers them as its ACP modes, the driver sets the one for a host's mode
//   and reports Grok's by them. Whether Grok offers them over ACP is not
//   confirmed, and a public client sets Grok's reasoning effort with
//   `session/set_mode`, so a mode list naming none of the six is not taken
//   for permission modes: then the ACP driver enforces a host's mode at the
//   client boundary, as for an agent without modes;
// - its probe runs `grok --version` with `GROK_DISABLE_AUTOUPDATER=1`, so a
//   health check never starts the updater;
// - it runs the `grok` the user installed and never updates it; a `grok`
//   older than 1.0.70 is refused, naming `grok update`.

import { createAcpDriver } from "../acp/driver.ts";
import type { AcpAgentModes } from "../acp/session.ts";
import { GROK_CLI_MANIFEST, GROK_CONFIG_SCHEMA, GROK_DEFAULT_CONFIG, GROK_UPDATE_STEP, meta } from "../../meta/grok.ts";
import type { GrokConfig } from "../../meta/grok.ts";
import type { Driver } from "../../runtime.ts";

export type { GrokConfig } from "../../meta/grok.ts";
export { GROK_CLI_MANIFEST, GROK_CONFIG_SCHEMA, GROK_DEFAULT_CONFIG } from "../../meta/grok.ts";

/** The arguments that start Grok as an ACP agent on stdio, in the permission mode the user configured. */
export const GROK_ACP_ARGS: readonly string[] = ["agent", "stdio"];

/**
 * Grok's permission modes in ARI terms. Grok names them as Claude Code does,
 * so they map as the Claude driver maps Claude Code's: `dontAsk` has no ARI
 * mode and keeps its name, and `plan` is the plan interaction.
 */
export const GROK_MODES: AcpAgentModes = {
  ids: {
    default: { mode: "approval_required", interaction: "default" },
    acceptEdits: { mode: "auto_accept_edits", interaction: "default" },
    auto: { mode: "auto", interaction: "default" },
    bypassPermissions: { mode: "full_access", interaction: "default" },
    dontAsk: { mode: "dontAsk", interaction: "default" },
    plan: { interaction: "plan" },
  },
  knownIdsOnly: true,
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
  launch: async ({ config }) => ({ command: config.command, args: [...GROK_ACP_ARGS], env: {} }),
  agentModes: () => GROK_MODES,
});

export default grokDriver;
