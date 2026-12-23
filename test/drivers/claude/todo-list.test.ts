// Claude Code's to-do list as a `todo_list` item, from its TaskCreate and
// TaskUpdate calls. The result texts are the ones Claude Code 2.1.357 writes;
// the structured results have the SDK's TaskCreateOutput and TaskUpdateOutput.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { TaskCreateOutput, TaskUpdateOutput } from "@anthropic-ai/claude-agent-sdk/sdk-tools.js";
import { reduceEvents } from "../../../src/host/reducer.ts";
import type { Item, TodoEntry } from "../../../src/generated/item.ts";
import type { AriEvent } from "../../../src/generated/events.ts";
import type { FakeTurn } from "./fake-sdk.ts";
import { openClaudeRig, until } from "./rig.ts";
import type { ClaudeRig, EventLog } from "./rig.ts";

const lists = (events: readonly AriEvent[]): Item[] => [...reduceEvents(events).items.values()].filter((item) => item.kind === "todo_list");
const rows = (todos: readonly TodoEntry[] | undefined): string[] => (todos ?? []).map((todo) => `${todo.id} ${todo.status} ${todo.text}`);

/** Drives the task tools as Claude Code answers them. */
class Tasks {
  readonly #native: FakeTurn;
  constructor(native: FakeTurn) {
    this.#native = native;
  }
  async created(call: string, id: string, subject: string): Promise<void> {
    await this.#native.answerTool(call, `Task #${id} created successfully: ${subject}`, { task: { id, subject } } satisfies TaskCreateOutput);
  }
  async create(id: string, subject: string): Promise<void> {
    await this.created(await this.#native.callTool("TaskCreate", { subject, description: `About ${subject}` }), id, subject);
  }
  async update(taskId: string, change: { status?: string; subject?: string }): Promise<void> {
    const call = await this.#native.callTool("TaskUpdate", { taskId, ...change });
    await this.#native.answerTool(call, `Updated task #${taskId} ${Object.keys(change).join(", ")}`, { success: true, taskId, updatedFields: Object.keys(change) } satisfies TaskUpdateOutput);
  }
}

async function inTurn(rig: ClaudeRig, threadId: string, run: (tasks: Tasks, native: FakeTurn) => Promise<void>): Promise<string> {
  const { turnId, native } = await rig.turn(threadId, "Plan the work.");
  await run(new Tasks(native), native);
  await native.say("Done.");
  await native.complete();
  await rig.terminal(turnId);
  return turnId;
}

async function withRig(run: (rig: ClaudeRig) => Promise<void>): Promise<void> {
  const rig = await openClaudeRig();
  try {
    await run(rig);
  } finally {
    await rig.cleanup();
  }
}

interface Resumed {
  readonly log: EventLog;
  /** Runs a turn of the resumed thread. */
  turn(run: (tasks: Tasks) => Promise<void>): Promise<void>;
}

/** The thread in another session of the driver, as after a restart. */
async function resumedElsewhere(rig: ClaudeRig, handle: string): Promise<Resumed> {
  const { session, log } = await rig.openAnother();
  const resumed = await session.resumeThread({ native: { handle }, policy: rig.policy(), quiet: true });
  let turns = 0;
  return {
    log,
    async turn(run) {
      turns += 1;
      const started = await session.startTurn({ threadId: resumed.id, clientTurnKey: `resumed-${turns}`, intent: "start", content: [{ type: "text", text: "Go on." }] });
      if (started.status !== "accepted") throw new Error(`startTurn answered ${JSON.stringify(started)}`);
      const native = await rig.world.nextTurn();
      await run(new Tasks(native));
      await native.complete();
      await until(() => log.find((event) => event.body.type === "turn.terminal" && event.body.turnId === started.turnId), "the turn to end");
    },
  };
}

describe("the to-do list Claude Code keeps with TaskCreate and TaskUpdate", () => {
  test("a turn has one list, with every task as its last result left it, and the calls keep their own items", async () => {
    await withRig(async (rig) => {
      const thread = await rig.thread();
      const turnId = await inTurn(rig, thread.id, async (tasks) => {
        await tasks.create("1", "Read the code");
        await tasks.create("2", "Write the fix");
        await tasks.create("3", "Drop me");
        await tasks.update("1", { status: "in_progress" });
        await tasks.update("1", { status: "completed" });
        await tasks.update("2", { subject: "Write the fix and its test", status: "in_progress" });
        await tasks.update("3", { status: "deleted" });
      });
      const [list, ...others] = lists(rig.log.events);
      assert.equal(others.length, 0);
      assert.deepEqual([list!.turnId, list!.status], [turnId, "completed"]);
      assert.deepEqual(rows(list!.todos), ["1 completed Read the code", "2 in_progress Write the fix and its test"]);
      const calls = [...reduceEvents(rig.log.events).items.values()].filter((item) => item.kind === "tool_call");
      assert.deepEqual(calls.map((item) => item.tool?.name), ["TaskCreate", "TaskCreate", "TaskCreate", "TaskUpdate", "TaskUpdate", "TaskUpdate", "TaskUpdate"]);
    });
  });

  test("calls that run at once and end in another order leave the whole list", async () => {
    await withRig(async (rig) => {
      const thread = await rig.thread();
      await inTurn(rig, thread.id, async (tasks, native) => {
        const first = await native.callTool("TaskCreate", { subject: "Same name", description: "" });
        const second = await native.callTool("TaskCreate", { subject: "Same name", description: "" });
        await tasks.created(second, "2", "Same name");
        await tasks.created(first, "1", "Same name");
        await tasks.update("1", { status: "completed" });
      });
      assert.deepEqual(rows(lists(rig.log.events)[0]!.todos), ["2 pending Same name", "1 completed Same name"]);
    });
  });

  test("a call Claude Code did not carry out, and one whose result names no task, change nothing", async () => {
    await withRig(async (rig) => {
      const thread = await rig.thread();
      await inTurn(rig, thread.id, async (tasks, native) => {
        await tasks.create("1", "Keep me");
        const failed: Array<[string, Record<string, unknown>, string, unknown, boolean?]> = [
          ["TaskUpdate", { taskId: "1", status: "completed" }, "A hook stopped it", { success: false, taskId: "1", updatedFields: [], error: "A hook stopped it" } satisfies TaskUpdateOutput],
          ["TaskUpdate", { taskId: "1", status: "completed" }, "Refused", undefined, true],
          ["TaskUpdate", { taskId: "9", status: "completed" }, "Updated task #9 status", { success: true, taskId: "9", updatedFields: ["status"] } satisfies TaskUpdateOutput],
          ["TaskCreate", { subject: "Refused", description: "" }, "Refused", undefined, true],
          ["TaskCreate", { subject: "No id", description: "" }, "Another wording", {}],
        ];
        for (const [name, input, text, output, isError] of failed) await native.answerTool(await native.callTool(name, input), text, output, isError);
      });
      assert.deepEqual(rows(lists(rig.log.events)[0]!.todos), ["1 pending Keep me"]);
      assert.equal(rig.log.filter((event) => event.body.type === "item.upsert" && event.body.item.todos !== undefined).length, 1);
    });
  });

  test("a snapshot has the same list items as the live events, though the transcript keeps only the results' text", async () => {
    await withRig(async (rig) => {
      const thread = await rig.thread();
      await inTurn(rig, thread.id, async (tasks, native) => {
        await tasks.create("1", "Read the code");
        await tasks.create("2", "Write the fix");
        await tasks.update("1", { status: "completed" });
        await native.answerTool(await native.callTool("TaskUpdate", { taskId: "7", status: "completed" }), "Task not found", { success: false, taskId: "7", updatedFields: [], error: "Task not found" } satisfies TaskUpdateOutput);
      });
      await inTurn(rig, thread.id, async () => undefined);
      await inTurn(rig, thread.id, async (tasks) => tasks.update("2", { status: "deleted" }));
      const snapshot = await rig.session.readSnapshot!(thread.id);
      const shape = (item: Item) => ({ id: item.id, native: item.native, turnId: item.turnId, status: item.status, todos: item.todos });
      const live = lists(rig.log.events);
      assert.deepEqual(live.map((item) => rows(item.todos)), [["1 completed Read the code", "2 pending Write the fix"], ["1 completed Read the code"]]);
      assert.deepEqual(snapshot.items.filter((item) => item.kind === "todo_list").map(shape), live.map(shape));
      assert.deepEqual(snapshot.items.map((item) => item.kind), [...reduceEvents(rig.log.events).items.values()].map((item) => item.kind));
    });
  });

  test("a resumed thread goes on with the list its transcript has, read only when a call needs it", async () => {
    await withRig(async (rig) => {
      const thread = await rig.thread();
      await inTurn(rig, thread.id, async (tasks) => {
        await tasks.create("1", "Read the code");
        await tasks.create("2", "Write the fix");
      });
      let reads = 0;
      const read = rig.world.sdk.getSessionMessages;
      (rig.world.sdk as { getSessionMessages: typeof read }).getSessionMessages = async (...args) => {
        reads += 1;
        return read(...args);
      };
      const { log, turn } = await resumedElsewhere(rig, thread.handle!);
      await turn(async () => undefined);
      assert.equal(reads, 0);
      await turn(async (tasks) => {
        await tasks.update("1", { status: "completed" });
        await until(() => lists(log.events)[0], "the list");
        await tasks.create("3", "Ship it");
      });
      assert.equal(reads, 1);
      assert.deepEqual(rows(lists(log.events)[0]!.todos), ["1 completed Read the code", "2 pending Write the fix", "3 pending Ship it"]);
    });
  });

  test("a transcript that already has the results of the calls that wait for it still gives the turn its list", async () => {
    await withRig(async (rig) => {
      const thread = await rig.thread();
      await inTurn(rig, thread.id, async (tasks) => {
        await tasks.create("1", "Read the code");
        await tasks.create("2", "Drop me");
      });
      const read = rig.world.sdk.getSessionMessages;
      for (const change of [["1", { status: "completed" }, ["1 completed Read the code", "2 pending Drop me"]], ["2", { status: "deleted" }, ["1 completed Read the code"]]] as const) {
        let release = (): void => undefined;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        const { log, turn } = await resumedElsewhere(rig, thread.handle!);
        (rig.world.sdk as { getSessionMessages: typeof read }).getSessionMessages = async (...args) => {
          await held;
          return read(...args);
        };
        await turn(async (tasks) => {
          await tasks.update(change[0], change[1]);
          await until(() => log.find((event) => event.body.type === "item.upsert" && event.body.item.output?.startsWith("Updated") === true), "the call's result");
          release();
          await until(() => lists(log.events)[0], "the list");
        });
        assert.deepEqual(rows(lists(log.events)[0]!.todos), change[2]);
      }
    });
  });

  test("a turn that ends while the transcript is read gets no late item; the next change shows the whole list", async () => {
    await withRig(async (rig) => {
      const thread = await rig.thread();
      await inTurn(rig, thread.id, async (tasks) => tasks.create("1", "Read the code"));
      const read = rig.world.sdk.getSessionMessages;
      let release = (): void => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const { log, turn } = await resumedElsewhere(rig, thread.handle!);
      (rig.world.sdk as { getSessionMessages: typeof read }).getSessionMessages = async (...args) => {
        const rowsNow = await read(...args);
        await held;
        return rowsNow;
      };
      await turn(async (tasks) => tasks.create("2", "Write the fix"));
      release();
      await turn(async (tasks) => {
        await tasks.update("2", { status: "completed" });
        await until(() => lists(log.events)[0], "the list");
      });
      assert.deepEqual(lists(log.events).map((item) => rows(item.todos)), [["1 pending Read the code", "2 completed Write the fix"]]);
    });
  });

  test("a subagent's task calls stay plain items of its own transcript", async () => {
    await withRig(async (rig) => {
      const thread = await rig.thread();
      await inTurn(rig, thread.id, async (tasks, native) => {
        await tasks.create("1", "Mine");
        const subagent = await native.startSubagent({ name: "helper" });
        await subagent.runTool("TaskCreate", { subject: "Its own", description: "" }, "Task #2 created successfully: Its own");
        await subagent.finish("Done.");
      });
      assert.deepEqual(lists(rig.log.events).map((item) => rows(item.todos)), [["1 pending Mine"]]);
      const snapshot = await rig.session.readSnapshot!(thread.id);
      assert.deepEqual(snapshot.items.filter((item) => item.kind === "todo_list").map((item) => rows(item.todos)), [["1 pending Mine"]]);
    });
  });

  test("a transcript that cannot be read leaves the tasks made since, and the host's log says why", async () => {
    await withRig(async (rig) => {
      const thread = await rig.thread();
      await inTurn(rig, thread.id, async (tasks) => tasks.create("1", "Lost"));
      const { log, turn } = await resumedElsewhere(rig, thread.handle!);
      (rig.world.sdk as { getSessionMessages: unknown }).getSessionMessages = async () => {
        throw new Error("the disk is gone");
      };
      await turn(async (tasks) => {
        await tasks.create("2", "New");
        await until(() => lists(log.events)[0], "the list");
      });
      assert.deepEqual(rows(lists(log.events)[0]!.todos), ["2 pending New"]);
      assert.ok(rig.host.calls.some((call) => call.operation === "diagnostics.log" && /to-do list .* the disk is gone/.test(String((call.args[0] as { msg?: string }).msg))));
    });
  });
});
