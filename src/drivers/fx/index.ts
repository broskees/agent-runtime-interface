// `ari/drivers/fx`: the multi-provider fx agent over ACP (`fx acp`). Quirks it
// keeps:
// - fx offers a `provider` select and a `model` select whose values change
//   with the provider. ACP config options cannot state that, so the driver
//   marks the model option `dependsOn: ["provider"]`, on every option list
//   the agent sends;
// - fx's modes are its permission modes (`ask`, `auto` or, in fx 0.0.13,
//   `code`, and `full-access` from fx 0.0.14): the driver sets the one for a
//   host's mode, and sets it when a session opens even when fx reports it
//   already, because fx 0.0.13 enforces its saved default until a client
//   sets one;
// - it runs the `fx` the user installed and never updates it; an `fx` older
//   than 0.0.13 is refused, naming `fx upgrade`.

import { createAcpDriver } from "../acp/driver.ts";
import type { AcpAgentModes } from "../acp/session.ts";
import { FX_CLI_MANIFEST, FX_CONFIG_DEPENDENCIES, FX_CONFIG_SCHEMA, FX_DEFAULT_CONFIG, FX_UPDATE_STEP, meta } from "../../meta/fx.ts";
import type { FxConfig } from "../../meta/fx.ts";
import type { Driver } from "../../runtime.ts";

export type { FxConfig } from "../../meta/fx.ts";
export { FX_CLI_MANIFEST, FX_CONFIG_DEPENDENCIES, FX_CONFIG_SCHEMA, FX_DEFAULT_CONFIG } from "../../meta/fx.ts";

/**
 * fx's modes in ARI terms, as a public fx client uses them (docs/drivers/fx.md,
 * Sources): `ask` for Supervised, its automatic review for Auto (`auto`, which
 * fx 0.0.13 calls `code`; fx then asks only about what it refused itself),
 * and `full-access` (fx 0.0.14 and later) for Full access. Any other id keeps
 * its name.
 */
export const FX_MODES: AcpAgentModes = {
  ids: {
    ask: { mode: "approval_required", interaction: "default" },
    auto: { mode: "auto", interaction: "default" },
    code: { mode: "auto", interaction: "default" },
    "full-access": { mode: "full_access", interaction: "default" },
  },
  setOnOpen: true,
  known: true,
};

export const fxDriver: Driver<FxConfig> = createAcpDriver<FxConfig>({
  kind: "fx",
  metadata: meta.metadata,
  configSchema: FX_CONFIG_SCHEMA,
  defaultConfig: () => ({ ...FX_DEFAULT_CONFIG, configDependencies: { ...FX_CONFIG_DEPENDENCIES } }),
  cliManifest: FX_CLI_MANIFEST,
  // docs/drivers/fx.md, "Tested versions": the fx releases the fake's ACP surface comes from.
  testedRange: { min: "0.0.13", below: "0.0.18", updateStep: FX_UPDATE_STEP },
  launchIdentity: (config) => config.command,
  probeTarget: async ({ config }) => ({ kind: "command", command: config.command, versionArgs: ["--version"] }),
  launch: async ({ config }) => ({ command: config.command, args: ["acp"], env: {} }),
  agentModes: () => FX_MODES,
});

export default fxDriver;
