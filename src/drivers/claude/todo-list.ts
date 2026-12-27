// Claude Code's own to-do list, kept from the calls that change it.
//
// TaskCreate and TaskUpdate each carry one change, not the list (TodoWrite,
// the older tool, carries the whole list and needs none of this). So the
// driver folds them: a call counts once its result says that Claude Code did
// it. The stream gives the result as data (`tool_use_result`: TaskCreateOutput
// and TaskUpdateOutput in the SDK's sdk-tools.d.ts). A transcript row has only
// the text the model reads, so there the text says it. A task goes by the id
// Claude Code gave it, never by its place or its subject: a result that names
// no id changes nothing.

import type { TodoEntry } from "../../generated/item.ts";
import { asRecord, asString, toolResultText } from "./mapping.ts";
import type { ClaudeSessionMessage } from "./sdk.ts";

/** What Claude Code 2.1.357 answers when it did it: "Task #3 created successfully: <subject>" and "Updated task #3 status". */
const CREATED = /^Task #(\S+) created successfully/;
const UPDATED = /^Updated task #/;

const STATUSES = new Set(["pending", "in_progress", "completed"]);

export function isTodoListTool(name: string): boolean {
  return name === "TaskCreate" || name === "TaskUpdate";
}

export class ClaudeTodoList {
  /** By Claude Code's task id, in the order the tasks were made. */
  readonly #entries = new Map<string, TodoEntry>();
  /** The calls that wait for their result, by tool_use id. */
  readonly #calls = new Map<string, { readonly name: string; readonly input: { [key: string]: unknown } }>();

  entries(): TodoEntry[] {
    return [...this.#entries.values()];
  }

  called(toolUseId: string, name: string, input: unknown): void {
    if (isTodoListTool(name)) this.#calls.set(toolUseId, { name, input: asRecord(input) });
  }

  /**
   * Applies a call's `tool_result` block, with the result as data where the
   * stream gave it. True when Claude Code carried the call out, also when the
   * list has it already: a transcript read late holds the results that
   * waited for it.
   */
  answered(block: { [key: string]: unknown }, data?: unknown): boolean {
    const toolUseId = asString(block["tool_use_id"]);
    const call = toolUseId === undefined ? undefined : this.#calls.get(toolUseId);
    if (call === undefined) return false;
    this.#calls.delete(toolUseId!);
    if (block["is_error"] === true) return false;
    const text = toolResultText(block["content"]);
    return call.name === "TaskCreate" ? this.#created(call.input, asRecord(asRecord(data)["task"]), text) : this.#updated(call.input, asRecord(data), text);
  }

  /** Applies one transcript row of the thread itself. True when it holds a call Claude Code carried out. */
  read(entry: ClaudeSessionMessage): boolean {
    const content = asRecord(entry.message)["content"];
    if (entry.parent_tool_use_id !== null || !Array.isArray(content)) return false;
    let carriedOut = false;
    for (const raw of content) {
      const block = asRecord(raw);
      if (entry.type === "assistant" && block["type"] === "tool_use" && typeof block["id"] === "string" && typeof block["name"] === "string") this.called(block["id"], block["name"], block["input"]);
      else if (entry.type === "user" && block["type"] === "tool_result") carriedOut = this.answered(block) || carriedOut;
    }
    return carriedOut;
  }

  #created(input: { [key: string]: unknown }, task: { [key: string]: unknown }, text: string): boolean {
    const id = asString(task["id"]) ?? CREATED.exec(text)?.[1];
    const subject = asString(task["subject"]) ?? asString(input["subject"]);
    if (id === undefined || subject === undefined) return false;
    this.#entries.set(id, { id, text: subject, status: "pending" });
    return true;
  }

  #updated(input: { [key: string]: unknown }, data: { [key: string]: unknown }, text: string): boolean {
    const done = typeof data["success"] === "boolean" ? data["success"] : UPDATED.test(text);
    const id = asString(input["taskId"]);
    if (!done || id === undefined) return false;
    const status = asString(input["status"]);
    if (status === "deleted") {
      this.#entries.delete(id);
      return true;
    }
    const entry = this.#entries.get(id);
    // A task this thread's rows never showed (made before a compaction, or by a subagent) has no subject to show.
    if (entry === undefined) return false;
    this.#entries.set(id, {
      ...entry,
      text: asString(input["subject"]) ?? entry.text,
      status: status !== undefined && STATUSES.has(status) ? (status as TodoEntry["status"]) : entry.status,
    });
    return true;
  }
}
