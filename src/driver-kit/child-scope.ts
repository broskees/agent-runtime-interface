// Child scopes: one way for every driver to nest subagents.
//
// A subagent's own transcript (its messages, reasoning and tool calls) reaches
// the host as items of the parent's thread, under the call that spawned it:
// each item carries that call's item id as `parentItemId` and the subagent's
// id as `subagentId`, and goes out under the call's turn. A spawn call inside a
// subagent's transcript is one of that subagent's items, so its own subagent
// nests one level down, and so on. One scope is one subagent's transcript.
//
// The driver parses its provider, derives every id and does all I/O. The scope
// decides where each item of the child goes:
//
//   open    a scope under the turn of its spawn call, or under another scope
//           (a spawn inside a subagent), with what the driver knows so far:
//           the spawn call's item, the child's native key, its record.
//   bind    what the driver learns later: the spawn call's item, the native
//           key or the record. The first spawn item a scope gets is its parent
//           for good: a later call that names the child (wait, send, resume)
//           never moves it.
//   place   one `item.upsert` or `item.delta` of the child's own transcript.
//   release no call will prove the child: its waiting events go out unlinked.
//   settle  the child ended: its open items close and its record gets the
//           outcome. A child that runs again (it was sent more input) places
//           more items in the same scope, under the same call.
//
// The same calls place a transcript read back from history, so live events,
// a replay and a snapshot give the same tree.
//
// Until a scope knows both its spawn call and its subagent, its events wait,
// in order. A child can arrive before its call, and its record before or
// after its first frame; whichever comes, the waiting events go out placed as
// if the call had come first. The wait is bounded: past
// MAX_PENDING_CHILD_EVENTS, when the child settles first, or when the driver
// releases it (no call can prove it any more), the events go out with what the
// scope knows, and a call that comes later no longer links it.
// An announced child that no call ever proved stays unlinked: its record has
// no `parentItemId`.
//
// The scope owns three record fields: `parentThreadId`, `parentTurnId` and
// `parentItemId`. A driver's own `subagent.upsert` (a status change, say)
// never sets them.

import type { AriEventBody, ItemDeltaBody, ItemUpsertBody } from "../generated/events.ts";
import type { Subagent, SubagentOutcome } from "../generated/subagent.ts";

/**
 * Most events a scope holds while it waits for its spawn call or its
 * subagent: as many as `wire/streams.ts` holds for a stream before its
 * consumer attaches (`MAX_EARLY_ITEMS`).
 */
export const MAX_PENDING_CHILD_EVENTS = 100_000;

/** Where events go out: the parent's thread, and the turn (and its host tag) of the call that spawned the outermost subagent. */
export interface TurnPlace {
  readonly threadId: string;
  readonly turnId?: string;
  readonly hostTag?: string;
}

/** A subagent's record as the driver knows it. The scope adds `parentThreadId`, `parentTurnId` and `parentItemId`. */
export type ChildRecord = Omit<Subagent, "parentThreadId" | "parentTurnId" | "parentItemId">;

/** What a driver knows about a child: the spawn call's item, the child's native key, its record. */
export interface ChildIds {
  readonly spawnItemId?: string;
  /** The provider's key for the child's frames: a child thread id, the spawning call's native id, and so on. `find` looks it up. */
  readonly nativeChildKey?: string;
  readonly subagent?: ChildRecord;
}

/** One subagent's transcript. Drivers read it; only `ChildScopes` changes it. */
export interface ChildScope {
  /** Where its events go out: the turn place of its outermost ancestor's call. */
  readonly place: TurnPlace;
  /** The scope whose transcript holds its spawn call; undefined for a spawn in the parent's own turn. */
  readonly parent: ChildScope | undefined;
  readonly spawnItemId: string | undefined;
  readonly subagentId: string | undefined;
  readonly nativeChildKey: string | undefined;
  /** True while its events wait for its spawn call or its subagent. */
  readonly waiting: boolean;
}

export interface ChildScopesOptions {
  /** Sends one event under `place`. */
  readonly emit: (body: AriEventBody, place: TurnPlace) => void;
  /** The current time as an ISO-8601 string, for `completedAt`. Defaults to the system clock. */
  readonly now?: () => string;
  /** Overrides MAX_PENDING_CHILD_EVENTS (tests). */
  readonly maxPending?: number;
}

/** An event of a child's own transcript. */
export type ChildEvent = ItemUpsertBody | ItemDeltaBody;

const OPEN_STATUSES: ReadonlySet<string> = new Set(["pending", "running", "waiting"]);
const SETTLED_ITEM_STATUS: { readonly [status: string]: "failed" | "cancelled" | "interrupted" } = { failed: "failed", cancelled: "cancelled", interrupted: "interrupted" };

class Scope implements ChildScope {
  readonly place: TurnPlace;
  readonly parent: Scope | undefined;
  spawnItemId: string | undefined = undefined;
  subagentId: string | undefined = undefined;
  nativeChildKey: string | undefined = undefined;
  /** Its waiting events, oldest first; undefined once they went out. */
  pending: ChildEvent[] | undefined = [];
  /** The items it has sent the opening upsert of. */
  readonly sent = new Set<string>();
  /** The items it placed that have not settled. */
  readonly open = new Set<string>();

  constructor(place: TurnPlace, parent: Scope | undefined) {
    this.place = place;
    this.parent = parent;
  }

  get waiting(): boolean {
    return this.pending !== undefined;
  }
}

/** The child scopes of one session (or of one history read): see the file comment. */
export class ChildScopes {
  readonly #emit: (body: AriEventBody, place: TurnPlace) => void;
  readonly #now: () => string;
  readonly #maxPending: number;
  readonly #byKey = new Map<string, Scope>();

  constructor(options: ChildScopesOptions) {
    this.#emit = options.emit;
    this.#now = options.now ?? ((): string => new Date().toISOString());
    this.#maxPending = options.maxPending ?? MAX_PENDING_CHILD_EVENTS;
  }

  /** Opens a child's scope under `parentScope`: the turn place of a spawn in the parent's own turn, or the scope holding the spawn call. */
  open(input: ChildIds & { readonly parentScope: TurnPlace | ChildScope }): ChildScope {
    const parent = input.parentScope instanceof Scope ? input.parentScope : undefined;
    const scope = new Scope(parent?.place ?? placeOf(input.parentScope as TurnPlace), parent);
    this.bind(scope, input);
    return scope;
  }

  /** Records what the driver learned about a child. Each id is taken once; the first spawn item is the parent for good. */
  bind(scope: ChildScope, ids: ChildIds): void {
    const own = this.#own(scope);
    if (ids.nativeChildKey !== undefined && own.nativeChildKey === undefined) {
      own.nativeChildKey = ids.nativeChildKey;
      this.#byKey.set(ids.nativeChildKey, own);
    }
    // A call proves the child only while its events still wait.
    const linked = ids.spawnItemId !== undefined && own.spawnItemId === undefined && own.waiting;
    if (linked) own.spawnItemId = ids.spawnItemId;
    if (ids.subagent !== undefined && own.subagentId === undefined) {
      own.subagentId = ids.subagent.id;
      const { turnId } = own.place;
      this.#emit(
        {
          type: "subagent.upsert",
          subagent: {
            ...ids.subagent,
            parentThreadId: own.place.threadId,
            ...(turnId === undefined ? {} : { parentTurnId: turnId }),
            ...(own.spawnItemId === undefined ? {} : { parentItemId: own.spawnItemId }),
          },
        },
        own.place,
      );
    } else if (linked && own.subagentId !== undefined) {
      this.#emit({ type: "subagent.upsert", subagent: { id: own.subagentId, parentItemId: own.spawnItemId! } }, own.place);
    }
    if (own.waiting && own.spawnItemId !== undefined && own.subagentId !== undefined) this.#release(own);
  }

  /** Places one event of the child's transcript, now or once the scope stops waiting. */
  place(scope: ChildScope, body: ChildEvent): void {
    const own = this.#own(scope);
    if (body.type === "item.upsert" && body.item.status !== undefined) {
      if (OPEN_STATUSES.has(body.item.status)) own.open.add(body.item.id);
      else own.open.delete(body.item.id);
    }
    if (own.pending === undefined) {
      this.#send(own, body);
      return;
    }
    own.pending.push(body);
    // Past the bound the child stops waiting: its events go out with what it knows.
    if (own.pending.length > this.#maxPending) this.#release(own);
  }

  /** No call will prove the child: its waiting events go out now with what the scope knows, and a call that comes later does not link it. */
  release(scope: ChildScope): void {
    const own = this.#own(scope);
    if (own.pending !== undefined) this.#release(own);
  }

  /** The child ended with `outcome`: what it left open closes with that status, and its record gets the outcome. */
  settle(scope: ChildScope, outcome: SubagentOutcome): void {
    const own = this.#own(scope);
    if (own.pending !== undefined) this.#release(own);
    const now = this.#now();
    const status = SETTLED_ITEM_STATUS[outcome.status] ?? "completed";
    for (const itemId of own.open) this.#emit({ type: "item.upsert", item: { id: itemId, status, completedAt: now } }, own.place);
    own.open.clear();
    if (own.subagentId !== undefined) this.#emit({ type: "subagent.upsert", subagent: { id: own.subagentId, status: outcome.status, completedAt: now, outcome } }, own.place);
  }

  /** The scope bound to a native child key. */
  find(nativeChildKey: string): ChildScope | undefined {
    return this.#byKey.get(nativeChildKey);
  }

  #own(scope: ChildScope): Scope {
    if (!(scope instanceof Scope)) throw new TypeError("ChildScopes: not a scope this helper opened");
    return scope;
  }

  #release(own: Scope): void {
    const pending = own.pending ?? [];
    own.pending = undefined;
    for (const body of pending) this.#send(own, body);
  }

  /**
   * Sends one event. An upsert never keeps the driver's own `turnId`,
   * `parentItemId` or `subagentId`; the one that opens an item gets the
   * scope's turn, spawn call and subagent (its owner).
   */
  #send(own: Scope, body: ChildEvent): void {
    if (body.type === "item.upsert") {
      const { turnId: _turnId, parentItemId: _parentItemId, subagentId: _subagentId, ...item } = body.item;
      const opening = !own.sent.has(item.id);
      own.sent.add(item.id);
      const { turnId } = own.place;
      body = {
        type: "item.upsert",
        item: opening
          ? {
              ...item,
              ...(turnId === undefined ? {} : { turnId }),
              ...(own.spawnItemId === undefined ? {} : { parentItemId: own.spawnItemId }),
              ...(own.subagentId === undefined ? {} : { subagentId: own.subagentId }),
            }
          : item,
      };
    }
    this.#emit(body, own.place);
  }
}

function placeOf(place: TurnPlace): TurnPlace {
  return { threadId: place.threadId, ...(place.turnId === undefined ? {} : { turnId: place.turnId }), ...(place.hostTag === undefined ? {} : { hostTag: place.hostTag }) };
}

/**
 * Items in tree order: each item, then the items whose `parentItemId` names
 * it (recursively), in the order given. An item whose parent is not in the
 * list stays where it is. Snapshots read a child's transcript apart from the
 * parent's; this puts it right after its spawn call, where live events put it.
 */
export function treeOrder<T extends { readonly id: string; readonly parentItemId?: string | undefined }>(items: readonly T[]): T[] {
  const ids = new Set(items.map((item) => item.id));
  const children = new Map<string, T[]>();
  const roots: T[] = [];
  for (const item of items) {
    const parent = item.parentItemId;
    if (parent === undefined || parent === item.id || !ids.has(parent)) roots.push(item);
    else children.set(parent, [...(children.get(parent) ?? []), item]);
  }
  const ordered: T[] = [];
  const seen = new Set<T>();
  const visit = (item: T): void => {
    if (seen.has(item)) return;
    seen.add(item);
    ordered.push(item);
    for (const child of children.get(item.id) ?? []) visit(child);
  };
  for (const item of roots) visit(item);
  // Items caught in a parent cycle have no root; they keep their place at the end.
  for (const item of items) visit(item);
  return ordered;
}
