// Reads the subagent tree a session's events build, for the ACP driver's
// subagent tests and its flavors': each item where it sits (turn, spawn call,
// owner) and what it says, and each subagent's record.

import { EventGrammar } from "../../../src/host/event-grammar.ts";
import { reduceEvents } from "../../../src/host/reducer.ts";
import type { AriEvent, Item, Subagent } from "../../../src/index.ts";

export interface Tree {
  readonly items: Item[];
  readonly subagents: Subagent[];
  /** The item whose tool or title is `name`, or whose text is `name`. */
  item(name: string): Item;
  /** The items under a spawn call, in order. */
  under(spawnItemId: string): Item[];
}

/** The tree the events build. The events must pass the strict event grammar. */
export function treeOf(events: readonly AriEvent[]): Tree {
  const grammar = new EventGrammar({ mode: "strict" });
  for (const event of events) grammar.observe(event);
  const state = reduceEvents(events);
  const items = [...state.items.values()];
  return {
    items,
    subagents: [...state.subagents.values()],
    item: (name) => {
      const found = items.find((item) => item.tool?.name === name || item.title === name || item.text === name);
      if (found === undefined) throw new Error(`no item named ${name}`);
      return found;
    },
    under: (spawnItemId) => items.filter((item) => item.parentItemId === spawnItemId),
  };
}

/** Where an item sits, and what it says: [kind, text (or tool name), turnId, parentItemId, subagentId, status]. */
export function placed(item: Item): [string, string | undefined, string | undefined, string | undefined, string | undefined, string] {
  return [item.kind, item.text ?? item.reasoning ?? item.tool?.name, item.turnId, item.parentItemId, item.subagentId, item.status];
}

/** Where a record sits: [name, parentTurnId, parentItemId, status]. */
export function recorded(subagent: Subagent): [string | undefined, string | undefined, string | undefined, string] {
  return [subagent.name, subagent.parentTurnId, subagent.parentItemId, subagent.status];
}

/** The `x:acp.update` events the driver passed on for a native session. */
export function passedOn(events: readonly AriEvent[], nativeSessionId: string): unknown[] {
  return events.flatMap((event) => (event.body.type === "x:acp.update" && (event.body.data as { nativeSessionId?: string }).nativeSessionId === nativeSessionId ? [(event.body.data as { update: unknown }).update] : []));
}
