# Subagents: nesting a child's transcript (for driver authors)

A provider-native subagent does work of its own: it thinks, writes and calls
tools. ARI shows that work as items of the parent's thread, placed under the
call that spawned the subagent. Every driver places them the same way, with
the child scopes of `ari/driver-kit` (`src/driver-kit/child-scope.ts`). The
driver parses its provider, derives every id and does all I/O. The child
scope decides where each item of a child goes.

## What the host sees

- A subagent has one record (`subagent.upsert`). Its `parentItemId` is the
  call that spawned it, its `parentTurnId` is that call's turn, and its
  `parentThreadId` is the parent's thread. `threadId` is set only when the
  provider gives the child a thread of its own.
- Each item of the child's own transcript has `parentItemId` set to the spawn
  call and `subagentId` set to the child. It is in the spawn call's turn, and
  its events carry that turn's id and host tag. This stays true after that
  turn ended, for example for a background child.
- `item.subagentId` always names the item's owner: the subagent whose
  transcript holds the item. The parent's own items have no `subagentId`,
  and that includes the spawn calls the parent made. The link from a spawn
  call to the subagents it started is only in each record's `parentItemId`.
  Never put the spawned child's id on the spawn item.
- Nesting follows from those rules. A spawn call inside a child's transcript
  is that child's item: its `parentItemId` is the outer spawn call, and its
  `subagentId` is the outer child. The nested child's record has a
  `parentItemId` that points to the nested spawn call. Its items point there
  too.
- One spawn call can start several subagents (a fan-out). Each subagent has
  its own record and items, all under the same call.
- A child that was announced but that no call ever proved stays unlinked. Its
  record has no `parentItemId`, and its items have none.
- A call that names the child again later (wait, send input, resume) never
  moves it. The first spawn call stays its parent.

## The API

```ts
import { ChildScopes, MAX_PENDING_CHILD_EVENTS, treeOrder } from "ari/driver-kit";
import type { ChildIds, ChildRecord, ChildScope, TurnPlace } from "ari/driver-kit";

const children = new ChildScopes({
  emit: (body, place) => sequencer.emit({ body, ...place }), // place: { threadId, turnId?, hostTag? }
  now: () => new Date().toISOString(),                         // optional, for completedAt
});

children.open({ parentScope, spawnItemId?, nativeChildKey?, subagent? }): ChildScope;
children.bind(scope, { spawnItemId?, nativeChildKey?, subagent? }): void;
children.place(scope, body /* item.upsert or item.delta */): void;
children.release(scope): void;
children.settle(scope, outcome /* SubagentOutcome */): void;
children.find(nativeChildKey): ChildScope | undefined;
treeOrder(items): Item[];
```

- **`open`** starts one child's transcript. `parentScope` is the turn place of
  a spawn call in the parent's own turn (`{ threadId, turnId, hostTag }`), or
  the `ChildScope` whose transcript holds the spawn call. Pass what you know:
  `spawnItemId` (the spawn call's item id), `nativeChildKey` (the key your
  provider's child frames carry: a child thread id, the spawning call's
  native id), and `subagent` (the record without its three parent fields).
  When `subagent` is given, the record goes out at once.
- **`bind`** adds what you learn later. The first `spawnItemId` links the
  child: the record gets `parentItemId`. A later one is ignored. The first
  `subagent` sends the record, and a later one is ignored, because a scope
  belongs to one subagent.
- **`place`** sends one `item.upsert` or `item.delta` of the child's own
  transcript. The scope removes any `turnId`, `parentItemId` or `subagentId`
  the driver set on an upsert. On the upsert that opens an item, it sets the
  scope's turn, spawn call and subagent.
- **`release`** says no call can prove the child any more. Its waiting
  events go out now, with what the scope knows, and it stays unlinked. It
  is not an end: the child keeps running and placing items. The ACP driver
  uses it when every call that could still name the child has ended.
- **`settle`** ends the child. The items it left open close with the
  outcome's status, and the record gets `status`, `completedAt` and
  `outcome`. A child that runs again later (it got more input) places more
  items in the same scope, under the same call.
- **`treeOrder`** sorts a flat list of items into tree order: each item, then
  its children, recursively. A snapshot reads a child's transcript apart from
  the parent's, and this puts it right after the spawn call, where live
  events put it.

The scope owns three record fields: `parentThreadId`, `parentTurnId` and
`parentItemId`. A `subagent.upsert` the driver sends itself, such as a status
change while the child runs, must not set them.

## Arrival order and the pending bound

Until a scope knows both its spawn call and its subagent, its events wait, in
order. So the child's first frames can come before the call that spawned it,
and its record can come before or after its first frame. When the scope knows
both, the waiting events go out placed as if the call had come first. The
events, their order and the ids are all the same.

The wait has a bound: `MAX_PENDING_CHILD_EVENTS`, 100,000 events per scope.
That is as many as `ari/wire` holds for a stream before its consumer attaches
(`MAX_EARLY_ITEMS` in `src/wire/streams.ts`). If the bound is passed, the
child settles first, or the driver releases it, the waiting events go out
with what the scope knows, and none is lost. From then on the child stays
unlinked: a call that comes later does not link it.

## Ids

Derive a child's item ids in a scope of the child's own, never the parent's,
so they never meet the parent's ids. Codex derives them from the subagent id
and the child's native turn id. Cursor derives them from the turn id and the
task call's id, with ordinals of the child's own. Claude Code's native keys
are unique in the session already. The same native data must give the same
ids live, in a replay and in a snapshot.

## Live, replay and snapshot

Use the same calls for history. Open a `ChildScopes` whose `emit` collects
bodies, then open, place and settle each child as you read its transcript
(recursively, for nested children). Put the items through `treeOrder` for a
snapshot or a replay. The Claude and Codex drivers do this. Their tests check
that the live events, `readSnapshot` and a resumed thread's replay give the
same tree.

## How each driver finds its children

| Driver | A child's frames | Spawn call | Record | Ends |
|---|---|---|---|---|
| `claude` | `parent_tool_use_id` names the Agent call | the Agent call's `tool_use`, in the parent's turn or in a subagent's transcript | `task_started` (`local_agent`) | `task_notification`, or the call's turn when no task runs on |
| `codex` | the child's own thread and turn ids; `thread/started` with `parentThreadId` announces it | `collabAgentToolCall` `spawnAgent` naming the child in `receiverThreadIds`, in the parent's turn or in a child's | announced with the child | the child's turn ends, or a collab state reports it ended |
| `cursor` | `tool-call-delta` with the task call's `callId`; its `taskUpdate` is one of the child's updates | the `task` tool call | with the call | the call returns; a background child (`isBackground`) ends with the run |
| `opencode` | the child session's own parts and tools (`sessionID`); `session.created` with a `parentID` announces it under its parent session | the spawn tool (1.x `task`, 2.x `subagent`) whose metadata names the child (1.x `sessionId`, 2.x `sessionID`), in the parent session's transcript | announced with the child session | the child session's run ends (1.x `session.idle`, 2.x `session.execution.*`); a later run under the same call |
| `muse` | the child session's items, read with `session/read` once the child ended | the `subagent` item naming the child (`subagentId`), in the parent's view or in a child's transcript; a view row with `parentSubagentId` announces a nested child | with the `subagent` item | the `subagent` item's terminal revision |
| `acp` | `session/update` with the child's session id, announced by a `subagent_update` on the session that owns it (the root or another child) | a call of the owner that was open when the child was announced and whose content has a `session` reference to it; no such call, no link | announced with the child | an `idle` state: the parent's `subagent_update.state`, or on v2 the child's own `state_update` |
| `kiro` | a frame of the parent's session whose `_meta.kiro.agentSubtaskId` names the subtask | the call whose `_meta.kiro` has kind `agent-subtask` and that id | with the call | the call ends, or at the latest its turn |
| `grok` | `session/update` with the child's session id | the `spawn_subagent` call that the child's first frame names (`_meta.taskCallId`), or whose result names the child (`subagent_id`) | `subagent_spawned` (`_x.ai/session_notification`), or the call | `subagent_finished` |
| `fx` | none: fx sends nothing of a child's own over ACP | a `run` call of the `subagent` tool; a `message` call proves no new child and stays a tool call | when the call runs | the call's outcome; a `pending` result runs on |
| `antigravity` | none: `agy` sends nothing of a child's own over ACP | a completed `invoke_subagent` call, or a `swarm` call with `action: "add"`; one record per subagent or worker it launched | when the call completes | at once, with its launch: `agy` runs it detached and never reports its end |
| `pi` | the `messages` of each result in the `subagent` call's `details` (Pi's example subagent extension, with `subagentExtension` on) | the `subagent` call whose `details` have the extension's shape | with the result | the result's `status`, or the call's end |

### A transport without the child's own frames

Some providers say only that a call started a subagent, and how the call
ended. The ACP base driver takes a flavor's `subagents` reader
(`AcpSubagentReader` in `src/drivers/acp/session.ts`) for that. The reader
looks at a tool call after each update and lists the subagents it launched,
each with its outcome once the call shows one. The session opens a child
scope per launch under the call, once the call runs or completes, and
settles it with its outcome. When the turn ends while the call is still
open, the launch ends with the turn. No item is placed in such a scope,
because there is no transcript to place. Declare
`subagents.lifecycle: true` only when the reader follows a subagent to its
end, as fx's does. Antigravity's records settle with the launch, with an
outcome that says the subagent runs on unreported, so it declares `false`.

A flavor whose agent does stream a child's own frames, in a way ACP's child
sessions (`subagent_update`) do not cover, says how with `childTranscripts`
(`AcpChildTranscripts`): Kiro's subtasks and Grok's child sessions. Their
frames go through child scopes like any transcript, under the call that
spawned them.
