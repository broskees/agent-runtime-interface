// The rule every driver follows when it asks the host for its tool server.
// `hostTools.mcpServerFor` is optional: a host with no tools of its own
// leaves it out, or answers `unsupported`. Either way the thread starts with
// the agent's own tools and the launch MCP servers, and no thread fails
// because the host gave no tool server.

import type { HostToolServer, McpServerForOptions } from "../generated/host.ts";
import type { HostServices } from "../runtime.ts";

/**
 * The host's tool server for `threadId`, or undefined when the host gives
 * none. A host without `mcpServerFor` is skipped silently; one that answers
 * `unsupported` gets an `info` diagnostic; any other error a `warn`
 * diagnostic. Nothing is thrown.
 */
export async function hostToolServerFor(host: HostServices<unknown>, threadId: string, options: McpServerForOptions): Promise<HostToolServer | undefined> {
  const mcpServerFor = host.hostTools.mcpServerFor;
  if (mcpServerFor === undefined) return undefined;
  try {
    return await mcpServerFor.call(host.hostTools, threadId, options);
  } catch (error) {
    // Any copy of this package's AriError carries `callError`.
    const unsupported = typeof error === "object" && error !== null && (error as { callError?: { code?: unknown } }).callError?.code === "unsupported";
    const level = unsupported ? "info" : "warn";
    const reason = error instanceof Error ? error.message : String(error);
    host.diagnostics.log({ level, msg: `The host gave no tool server for thread ${threadId}: ${reason}` });
    return undefined;
  }
}
