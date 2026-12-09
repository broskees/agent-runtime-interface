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
//   than 0.0.13 is refused, naming `fx upgrade`;
// - fx streams nothing of a subagent's own over ACP, so a `run` call of its
//   `subagent` tool is a subagent under the call with the call's outcome, and
//   a `message` call stays a tool call (`readFxSubagents`).

import { createAcpDriver } from "../acp/driver.ts";
import type { AcpAgentModes, AcpSubagentLaunch, AcpToolCallView } from "../acp/session.ts";
import type { SubagentOutcome } from "../../generated/subagent.ts";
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

/**
 * The subagent fx's `subagent` tool launched, if the call proves one
 * (docs/drivers/fx.md, "Subagents"). Its arguments are `{ action, ... }`, flat
 * or (fx 0.0.14) wrapped in `request`. `run` always starts a new one-off
 * subagent and returns its reply, so it is one launch that ends with the
 * call. `message` starts a named subagent or continues one, and fx's result
 * names neither the subagent nor which it did, so it launches nothing here.
 */
function readFxSubagents(call: AcpToolCallView): AcpSubagentLaunch[] | undefined {
  if (call.name !== "subagent") return undefined;
  const input = asRecord(call.input);
  const request = asRecord(input?.["request"]) ?? input;
  if (request?.["action"] !== "run" || typeof request["task"] !== "string") return undefined;
  const outcome = fxOutcome(call.status, call.output);
  return [{ native: { id: null, strength: "none", ordinal: 0 }, prompt: request["task"], ...(outcome === undefined ? {} : { outcome }) }];
}

function asRecord(value: unknown): { readonly [key: string]: unknown } | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as { readonly [key: string]: unknown }) : undefined;
}

/** How a `run` call's subagent ended, from the call's status and result; undefined while it runs. */
function fxOutcome(status: string, output: string): SubagentOutcome | undefined {
  if (status === "cancelled" || status === "interrupted") return { status };
  if (status !== "completed" && status !== "failed") return undefined;
  const result = fxResult(output);
  if (status === "completed" && result?.ok !== false) {
    // `pending`: the user steered past the call, and the subagent runs on; fx reports it later in its own words.
    if (result?.pending === true) return undefined;
    const summary = result === undefined ? output : result.result;
    return { status: "completed", ...(summary === null || summary === "" ? {} : { summary }) };
  }
  // A failed call carries fx's error envelope (`Cancelled` after a stop, say), or a result with `ok: false`.
  const error = asRecord(asRecord(parseJson(output))?.["error"]);
  const detail = asRecord(error?.["details"])?.["error"];
  const code = typeof error?.["code"] === "string" ? error["code"] : (result?.errorCode ?? undefined);
  const message = [detail, error?.["message"], result?.result, code].find((text): text is string => typeof text === "string" && text !== "") ?? (output === "" ? "The fx subagent failed." : output);
  return { status: "failed", failure: { class: "provider_error", message, ...(code === undefined ? {} : { code }), retryable: false } };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * fx's tool result, `{"ok":…,"result":…,"error_code":…}` with `"pending":true`
 * when the subagent runs on. fx clips a tool result mid-JSON (199 bytes), so a
 * long reply arrives cut off: then the readable start of `result` is kept,
 * marked with "…" where fx cut it.
 */
function fxResult(text: string): { ok: boolean; result: string | null; errorCode: string | null; pending: boolean } | undefined {
  const whole = asRecord(parseJson(text));
  if (whole !== undefined) {
    if (typeof whole["ok"] !== "boolean") return undefined;
    return { ok: whole["ok"], result: typeof whole["result"] === "string" ? whole["result"] : null, errorCode: typeof whole["error_code"] === "string" ? whole["error_code"] : null, pending: whole["pending"] === true };
  }
  const clipped = /^\{"ok":(true|false),"result":"((?:[^"\\]|\\.)*)/.exec(text);
  if (clipped === null) return undefined;
  const fragment = clipped[2]!;
  // A cut inside an escape leaves `\u` and up to three hex digits, which JSON cannot read: drop them.
  const prefix = parseJson(`"${fragment}"`) ?? parseJson(`"${fragment.replace(/\\u[0-9a-fA-F]{0,3}$/, "")}"`);
  const cut = text[clipped[0].length] !== '"';
  return { ok: clipped[1] === "true", result: typeof prefix === "string" ? `${prefix}${cut ? "…" : ""}` : null, errorCode: null, pending: false };
}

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
  subagents: readFxSubagents,
  // A `run` call's subagent: its record from the call's start to its outcome. fx gives a subagent no thread of its own over ACP.
  adjustCapabilities: (capabilities) => ({ ...capabilities, subagents: { supported: true, exposesThreadIds: false, lifecycle: true, wait: false, stop: false } }),
});

export default fxDriver;
