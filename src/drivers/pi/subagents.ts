// Subagents of Pi's example subagent extension, for a host that turns on
// `subagentExtension` (docs/drivers/pi.md, "Subagents"). Pi has no subagents
// of its own. The extension, `examples/extensions/subagent/index.ts` of
// `@earendil-works/pi-coding-agent` 1.6.0, is a tool named `subagent` that runs
// one child `pi` per task and reports the children in its result's
// `details`: `{ mode, results, isError }`. It sends the whole list again with
// each partial result (`tool_execution_update`) and with its final one
// (`tool_execution_end`), which Pi keeps in the session file's tool result
// message. Each result is one child: its `agent`, `task`, `status`, its
// `messages` so far (Pi messages) and, when it failed, its `errorMessage`
// and `stderr`.
//
// Only that shape decodes: any other `details`, under any tool name, leaves
// the call a tool call. Each result is a subagent under the call, in the
// order of the list (a chain's steps, a parallel run's tasks), and its
// messages are its own items, placed through child scopes
// (docs/subagents.md). The same calls rebuild a snapshot from the session
// file, so live events and `readSnapshot` give the same tree.

import { deriveId } from "../../driver-kit/ids.ts";
import { ChildScopes } from "../../driver-kit/child-scope.ts";
import type { ChildScope, TurnPlace } from "../../driver-kit/child-scope.ts";
import type { AriEventBody } from "../../generated/events.ts";
import type { Item } from "../../generated/item.ts";
import type { Subagent, SubagentOutcome } from "../../generated/subagent.ts";
import { IDENTITY_VERSION, failureFromError, messageItems, messageText } from "./transcript.ts";
import type { PiMessage } from "./transcript.ts";

/** The tool name the extension registers. */
export const SUBAGENT_EXTENSION_TOOL = "subagent";

/** One child of the extension: its `SingleResult`, as far as the driver reads it. */
export interface ExtensionResult {
  readonly agent: string;
  readonly task: string;
  readonly status: "pending" | "running" | "completed" | "failed" | "aborted";
  readonly messages: readonly PiMessage[];
  readonly errorMessage?: string;
  readonly stderr: string;
}

const MODES: ReadonlySet<unknown> = new Set(["single", "parallel", "chain"]);
const STATUSES: ReadonlySet<unknown> = new Set(["pending", "running", "completed", "failed", "aborted"]);

function asRecord(value: unknown): { readonly [key: string]: unknown } | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as { readonly [key: string]: unknown }) : undefined;
}

/**
 * The children in a `subagent` call's `details`, or undefined unless the
 * details have the extension's shape: `mode`, `results` and `isError`, and
 * each result every field its `SingleResult` always has (`agent`,
 * `agentSource`, `task`, `status`, `exitCode`, `messages`, `stderr`,
 * `usage`), with `step` a number when present.
 */
export function extensionResults(details: unknown): ExtensionResult[] | undefined {
  const record = asRecord(details);
  if (record === undefined || !MODES.has(record["mode"]) || typeof record["isError"] !== "boolean" || !Array.isArray(record["results"])) return undefined;
  const results: ExtensionResult[] = [];
  for (const entry of record["results"] as unknown[]) {
    const result = asRecord(entry);
    if (
      result === undefined ||
      typeof result["agent"] !== "string" ||
      typeof result["agentSource"] !== "string" ||
      typeof result["task"] !== "string" ||
      !STATUSES.has(result["status"]) ||
      !(typeof result["exitCode"] === "number" || result["exitCode"] === null) ||
      !Array.isArray(result["messages"]) ||
      typeof result["stderr"] !== "string" ||
      asRecord(result["usage"]) === undefined ||
      (result["step"] !== undefined && typeof result["step"] !== "number")
    ) {
      return undefined;
    }
    results.push({
      agent: result["agent"],
      task: result["task"],
      status: result["status"] as ExtensionResult["status"],
      messages: (result["messages"] as unknown[]).filter((message): message is PiMessage => asRecord(message) !== undefined),
      ...(typeof result["errorMessage"] === "string" ? { errorMessage: result["errorMessage"] } : {}),
      stderr: result["stderr"],
    });
  }
  return results;
}

/** How a child that ended did, for its record: its last answer, and for a failure what it said. */
function outcomeOf(result: ExtensionResult): SubagentOutcome | undefined {
  if (result.status === "pending" || result.status === "running") return undefined;
  const answer = result.messages.findLast((message) => message.role === "assistant" && messageText(message.content) !== "");
  const summary = answer === undefined ? undefined : messageText(answer.content);
  const withSummary = summary === undefined ? {} : { summary };
  if (result.status === "completed") return { status: "completed", ...withSummary };
  if (result.status === "aborted") return { status: "interrupted", ...withSummary };
  const failed = result.messages.findLast((message) => message.role === "assistant" && typeof message.errorMessage === "string" && message.errorMessage !== "");
  const message = result.errorMessage ?? (failed?.errorMessage as string | undefined) ?? (result.stderr.trim() === "" ? `The ${result.agent} subagent failed` : result.stderr.trim());
  return { status: "failed", failure: failureFromError(message), ...withSummary };
}

interface Child {
  readonly scope: ChildScope;
  readonly id: string;
  status: string;
  /** Each item it placed, as last sent. */
  readonly sent: Map<string, string>;
  settled: boolean;
}

/** One `subagent` call: each child the extension reported, a subagent under the call. */
export class ExtensionCall {
  readonly #scopes: ChildScopes;
  readonly #emit: (body: AriEventBody, place: TurnPlace) => void;
  readonly #place: TurnPlace;
  readonly #callItemId: string;
  readonly #cwd: string;
  readonly #now: () => string;
  readonly #children: Child[] = [];

  /** `emit` is the one `scopes` sends through; it carries the children's own status changes. */
  constructor(input: { scopes: ChildScopes; emit: (body: AriEventBody, place: TurnPlace) => void; place: TurnPlace; callItemId: string; cwd: string; now: () => string }) {
    this.#scopes = input.scopes;
    this.#emit = input.emit;
    this.#place = input.place;
    this.#callItemId = input.callItemId;
    this.#cwd = input.cwd;
    this.#now = input.now;
  }

  /** The call's latest list: new children open, their new or changed items go out, and the ones that ended settle. */
  update(results: readonly ExtensionResult[]): void {
    for (const [index, result] of results.entries()) {
      // Children open in the list's order; the extension never drops one it reported.
      if (index > this.#children.length) break;
      const child = this.#children[index] ?? this.#open(index, result);
      if (child.settled) continue;
      if (result.status !== child.status && (result.status === "pending" || result.status === "running")) {
        child.status = result.status;
        this.#emit({ type: "subagent.upsert", subagent: { id: child.id, status: result.status } }, this.#place);
      }
      for (const item of messageItems(result.messages, child.id, this.#cwd, { openToolStatus: "running" })) {
        const json = JSON.stringify(item);
        if (child.sent.get(item.id) === json) continue;
        child.sent.set(item.id, json);
        this.#scopes.place(child.scope, { type: "item.upsert", item });
      }
      const outcome = outcomeOf(result);
      if (outcome !== undefined) this.#settle(child, outcome);
    }
  }

  /** The call ended: a child it still showed running ends with it. */
  end(status: "completed" | "failed" | "interrupted"): void {
    for (const child of this.#children) this.#settle(child, { status });
  }

  #open(index: number, result: ExtensionResult): Child {
    const native = { id: null, strength: "none" as const, ordinal: index };
    const id = deriveId({ kind: "subagent", native, identityVersion: IDENTITY_VERSION, scope: this.#callItemId });
    const subagent = { id, native, status: result.status === "pending" ? "pending" : "running", name: result.agent, prompt: result.task, startedAt: this.#now() };
    const scope = this.#scopes.open({ parentScope: this.#place, spawnItemId: this.#callItemId, subagent });
    const child: Child = { scope, id, status: subagent.status, sent: new Map(), settled: false };
    this.#children.push(child);
    return child;
  }

  #settle(child: Child, outcome: SubagentOutcome): void {
    if (child.settled) return;
    child.settled = true;
    this.#scopes.settle(child.scope, outcome);
  }
}

/**
 * The subagents and items a turn's `subagent` calls give a snapshot, from the
 * tool results the session file keeps, through the same calls as live events.
 */
export function extensionSnapshot(place: TurnPlace, cwd: string, calls: ReadonlyArray<{ readonly callItemId: string; readonly details: unknown; readonly isError: boolean }>): { items: Item[]; subagents: Subagent[] } {
  const items = new Map<string, Item>();
  const subagents = new Map<string, Subagent>();
  const emit = (body: AriEventBody): void => {
    if (body.type === "item.upsert") items.set(body.item.id, { ...items.get(body.item.id), ...body.item } as Item);
    else if (body.type === "subagent.upsert") subagents.set(body.subagent.id, { ...subagents.get(body.subagent.id), ...body.subagent } as Subagent);
  };
  const now = (): string => new Date().toISOString();
  const scopes = new ChildScopes({ emit, now });
  for (const call of calls) {
    const results = extensionResults(call.details);
    if (results === undefined) continue;
    const projected = new ExtensionCall({ scopes, emit, place, callItemId: call.callItemId, cwd, now });
    projected.update(results);
    projected.end(call.isError ? "failed" : "completed");
  }
  return { items: [...items.values()], subagents: [...subagents.values()] };
}
