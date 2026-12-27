// A slash command a host sends is the turn's text: `/name`, then its
// arguments. Harnesses whose documented interface reads that text themselves
// (Claude Code, ACP agents, Pi) get it as it is. The others have a documented
// call or input part per command, so their driver splits the text here, and
// uses the call only for a name the harness itself listed: any other text is
// an ordinary prompt.

import type { ContentBlock } from "../generated/common.ts";

export interface SlashCommandText {
  /** The name, without the slash. */
  readonly name: string;
  /** What follows the name, trimmed; empty when nothing does. */
  readonly args: string;
  /** The turn's other content: files, images and later text. */
  readonly rest: readonly ContentBlock[];
}

/** The command `content` starts with, or undefined for an ordinary prompt. A path (`/usr/bin`) is not a command. */
export function slashCommandOf(content: readonly ContentBlock[]): SlashCommandText | undefined {
  const first = content[0];
  if (first?.type !== "text") return undefined;
  const match = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(first.text);
  if (match === null) return undefined;
  return { name: match[1]!, args: (match[2] ?? "").trim(), rest: content.slice(1) };
}
