// Claude Code's installed plugins, from its own documented command
// (`claude plugin list --json`, https://code.claude.com/docs/en/plugins/cli-reference).

import type { PluginInfo } from "../../generated/instance.ts";

/** The marketplace name of the plugins Claude Code ships: parts of Claude Code, which its docs say this list leaves out (2.1.358 prints them). */
const BUILT_IN = "@builtin";

/**
 * The plugins `claude plugin list --json` printed, each once: Claude Code
 * lists one row for each scope a plugin is installed in, and every row says
 * whether the plugin is on where the command ran. A plugin that managed
 * settings or the user's organisation require is locked. Null for output that
 * is not the list, so a caller never takes it for "none installed".
 */
export function claudePlugins(output: string): PluginInfo[] | null {
  let rows: unknown;
  try {
    rows = JSON.parse(output);
  } catch {
    return null;
  }
  if (!Array.isArray(rows)) return null;
  const plugins = new Map<string, PluginInfo>();
  for (const row of rows as readonly unknown[]) {
    const { id, version, scope, enabled, displayName, summary, lock, requiredByOrganization } = (row ?? {}) as { [field: string]: unknown };
    if (typeof id !== "string" || id === "" || typeof enabled !== "boolean") return null;
    if (id.endsWith(BUILT_IN)) continue;
    const locked = scope === "managed" || typeof lock === "string" || requiredByOrganization === true || plugins.get(id)?.locked === true;
    plugins.set(id, {
      id,
      name: typeof displayName === "string" && displayName !== "" ? displayName : id.slice(0, id.lastIndexOf("@") > 0 ? id.lastIndexOf("@") : undefined),
      ...(typeof version === "string" && version !== "" && version !== "unknown" ? { version } : {}),
      ...(typeof summary === "string" && summary !== "" ? { description: summary } : {}),
      enabled,
      ...(locked ? { locked } : {}),
    });
  }
  return [...plugins.values()];
}
