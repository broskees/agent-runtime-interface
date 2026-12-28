// The `plugins` driver config of an agent whose plugins are switched one by
// one: the ids of the only plugins the instance's threads load. The agent's
// own plugins, and those its user's organisation decides on, are not a choice.

import type { PluginInfo } from "../generated/instance.ts";

/**
 * Each installed plugin the choice decides on, and whether it is on. Every
 * one gets a value, so one the user installs later, or a folder turns on, is
 * off until it is chosen. An id that is not installed is left out: a choice
 * never makes an agent fetch a plugin.
 */
export function pluginSwitches(installed: readonly PluginInfo[], chosen: readonly string[]): { [id: string]: boolean } {
  const wanted = new Set(chosen);
  return Object.fromEntries(installed.filter((plugin) => plugin.locked !== true).map((plugin) => [plugin.id, wanted.has(plugin.id)]));
}
