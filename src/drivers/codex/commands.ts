// Codex's slash commands as ARI has them. The app-server lists none: the
// commands of Codex's own terminal are part of that terminal. It does document
// calls for what some of them do, and the driver offers those: `/review` is
// `review/start`, and each enabled skill `skills/list` names is a command that
// sends the documented `skill` input item. `/compact` is left out, since a
// host has `Session.compactThread` for it.

import type { SlashCommand } from "../../generated/config.ts";
import type { CodexAppServerClient, SkillMetadata } from "./generated/protocol.ts";

export const REVIEW_COMMAND = "review";

/** The enabled skills Codex finds for `cwd`; a skill named like a command of the driver's own is left out. */
export async function codexSkills(client: CodexAppServerClient, cwd: string): Promise<SkillMetadata[]> {
  const listed = await client.skillsList({ cwds: [cwd] });
  return listed.data.flatMap((entry) => entry.skills).filter((skill) => skill.enabled && skill.name !== REVIEW_COMMAND);
}

export function codexCommands(skills: readonly SkillMetadata[]): SlashCommand[] {
  return [
    { name: REVIEW_COMMAND, description: "Review the uncommitted changes, or what you describe", argumentHint: "[what to review]", source: "builtin" },
    ...skills.map((skill): SlashCommand => ({ name: skill.name, description: skill.interface?.shortDescription ?? skill.shortDescription ?? skill.description, source: skill.scope })),
  ];
}
