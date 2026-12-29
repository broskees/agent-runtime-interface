// Codex's installed plugins (`plugin/installed`) and the launch override that
// switches them. Codex takes the switches only when an app-server starts:
// `thread/start`'s config changes no plugin, and `disabledPluginIds` is saved
// but "does not yet filter plugin capabilities" (codex-rs/app-server/README.md,
// "Thread plugin settings").

import { pluginSwitches } from "../../driver-kit/plugins.ts";
import type { PluginInfo } from "../../generated/instance.ts";
import type { CodexAppServerClient } from "./generated/protocol.ts";

/** The plugins installed in Codex's home, each once. */
export async function codexPlugins(client: CodexAppServerClient, cwd: string | undefined): Promise<PluginInfo[]> {
  const listed = await client.pluginInstalled(cwd === undefined ? {} : { cwds: [cwd] });
  const plugins = new Map<string, PluginInfo>();
  for (const plugin of listed.marketplaces.flatMap((marketplace) => marketplace.plugins)) {
    if (!plugin.installed) continue;
    const version = plugin.localVersion ?? plugin.version;
    const description = plugin.interface?.shortDescription;
    plugins.set(plugin.id, {
      id: plugin.id,
      name: plugin.interface?.displayName ?? plugin.name,
      ...(version === null || version === undefined || version === "" ? {} : { version }),
      ...(description === null || description === undefined || description === "" ? {} : { description }),
      enabled: plugin.enabled,
      ...(plugin.availability === "DISABLED_BY_ADMIN" ? { locked: true } : {}),
    });
  }
  return [...plugins.values()];
}

/**
 * The ids the user's `config.toml` names under `plugins` (`config/read`).
 * Codex loads an installed plugin from this table and its own copy of the
 * plugin, so one named here loads even when `plugin/installed` leaves it out:
 * its marketplace's file is broken, its folder is gone, or it no longer
 * offers the plugin. Only the first of the three is reported, in
 * `marketplaceLoadErrors` (0.172.0 and 0.180.0).
 */
async function configuredPlugins(client: CodexAppServerClient): Promise<string[]> {
  const { plugins } = (await client.configRead({ includeLayers: false })).config;
  return Object.keys((plugins ?? {}) as { [id: string]: unknown }).filter((id) => id !== "_default");
}

/** A switch for every plugin Codex could load: the installed ones it lists, and the ones `config.toml` turns on by name, which `_default` does not turn off. */
export async function codexPluginSwitches(client: CodexAppServerClient, chosen: readonly string[]): Promise<{ [id: string]: boolean }> {
  const [installed, configured] = await Promise.all([codexPlugins(client, undefined), configuredPlugins(client)]);
  const listed = new Set(installed.map(({ id }) => id));
  const unlisted = configured.filter((id) => !listed.has(id)).map((id) => ({ id, name: id, enabled: true }));
  return pluginSwitches([...installed, ...unlisted], chosen);
}

/**
 * `codex app-server` arguments that set every switch: one `plugins` table,
 * which Codex merges with the user's config.toml by plugin. A dotted key
 * cannot carry these ids: Codex splits it at each dot and keeps quotes as
 * part of the name, so `plugins."a@b".enabled=false` changes nothing.
 * `_default` turns off a plugin the list did not name, such as one a folder's
 * own marketplace installs by default. A JSON string is a TOML basic string.
 */
export function pluginArguments(switches: { readonly [id: string]: boolean }): string[] {
  const entries = Object.entries(switches).map(([id, enabled]) => `${JSON.stringify(id)}={enabled=${enabled}}`);
  return ["-c", `plugins={${["_default={enabled=false}", ...entries].join(", ")}}`];
}
