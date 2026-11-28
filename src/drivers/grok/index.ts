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
//   older than 1.0.70 is refused, naming `grok update`.

import { createAcpDriver } from "../acp/driver.ts";
import type { AcpAgentModes } from "../acp/session.ts";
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
});

export default grokDriver;
