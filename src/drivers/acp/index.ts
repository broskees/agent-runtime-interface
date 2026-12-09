// `ari/drivers/acp`: the ACP base driver. It runs any agent that speaks the
// Agent Client Protocol (v1 or v2) on stdio, with the command the user
// configures. The `grok`, `fx`, `kiro` and `antigravity` drivers are flavors
// of it, built with `createAcpDriver`. ARI installs no agent: the user
// installs the agent and names its command here.
//
// Importing this module starts nothing and loads no vendor package: the agent
// runs only when a session opens.

import { ACP_CONFIG_SCHEMA, ACP_DEFAULT_CONFIG, meta } from "../../meta/acp.ts";
import type { AcpDriverConfig } from "../../meta/acp.ts";
import type { Driver } from "../../runtime.ts";
import { createAcpDriver } from "./driver.ts";
import { ARI_NAMED_MODES } from "./session.ts";
import type { AcpAgentModes, AcpHarnessMode } from "./session.ts";

export { createAcpDriver, canonicalDirectory, compareVersions, inTestedRange, parseVersion, rangeText } from "./driver.ts";
export type { AcpFlavor, AcpFlavorContext, AcpProbeTarget, TestedRange } from "./driver.ts";
export { ARI_NAMED_MODES, AcpSession } from "./session.ts";
export type { AcpAgentModes, AcpChildNotice, AcpChildTranscripts, AcpHarnessMode, AcpSessionSettings, AcpSpawn, AcpSubagentLaunch, AcpSubagentReader, AcpToolCallView } from "./session.ts";
export { ACP_ERRORS, AcpConnection } from "./connection.ts";
export type { AcpHandshake, AcpLaunch } from "./connection.ts";
export { ACP_EXTENSION, ACP_IDENTITY_VERSION, ARI_RUNTIME_MODES, acpCapabilities } from "./capabilities.ts";
export { ACP_CONFIG_SCHEMA, ACP_DEFAULT_CONFIG } from "../../meta/acp.ts";
export type { AcpBaseConfig, AcpDriverConfig } from "../../meta/acp.ts";
export type * as AcpV1 from "./generated/v1.ts";
export type * as AcpV2 from "./generated/v2.ts";

/**
 * The agent's modes as the config names them: an id named after an ARI
 * runtime mode is that mode, and `modeIds` maps the agent's other ids. The
 * driver knows nothing else of an unknown agent's modes.
 */
export function acpAgentModes(config: Pick<AcpDriverConfig, "modeIds">): AcpAgentModes {
  const ids: { [agentModeId: string]: AcpHarnessMode } = { ...ARI_NAMED_MODES.ids };
  for (const [mode, agentModeId] of Object.entries(config.modeIds ?? {})) ids[agentModeId] = { mode };
  return { ids };
}

/** The ACP base driver. Set `command` (and `args`) to the agent to run. */
export const acpDriver: Driver<AcpDriverConfig> = createAcpDriver<AcpDriverConfig>({
  kind: "acp",
  metadata: meta.metadata,
  configSchema: ACP_CONFIG_SCHEMA,
  defaultConfig: () => ({ ...ACP_DEFAULT_CONFIG, args: [...ACP_DEFAULT_CONFIG.args], env: { ...ACP_DEFAULT_CONFIG.env }, versionArgs: [...ACP_DEFAULT_CONFIG.versionArgs], modeIds: {}, configDependencies: {} }),
  launchIdentity: (config) => [config.command, ...config.args].join(" "),
  probeTarget: async ({ config }) =>
    config.command === "" ? { kind: "unset", message: "Set command to the ACP agent's executable" } : { kind: "command", command: config.command, versionArgs: config.versionArgs },
  launch: async ({ config }) => ({ command: config.command, args: [...config.args], env: { ...config.env } }),
  agentModes: (config) => acpAgentModes(config),
});

export default acpDriver;
