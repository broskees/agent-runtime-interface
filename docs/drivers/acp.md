# ACP base driver (`ari/drivers/acp`)

`ari/drivers/acp` runs any agent that speaks the
[Agent Client Protocol](https://agentclientprotocol.com) (ACP) on stdio.
The user names the agent: the driver spawns the configured `command` with
its `args` through the host's `process.spawn`, speaks newline-delimited
JSON-RPC 2.0 with it, and maps ACP onto ARI. `ari/meta/acp` holds its label,
icon, config schema and form hints, and imports nothing at run time.

The four flavor drivers are this driver with a fixed launch and a few
quirks: [`grok`](grok.md), [`fx`](fx.md), [`kiro`](kiro.md) and
[`antigravity`](antigravity.md). Build your own with
`createAcpDriver(flavor)`.

ARI installs no agent. The user installs it and names its `command` here.
That includes agents from the [ACP Registry](https://agentclientprotocol.com/get-started/registry):
install one with its own installer, then point `command` and `args` at it.
There is no `acp-registry` driver; an earlier build had one that installed
registry agents.

```ts
import { acpDriver } from "ari/drivers/acp";

const instance = await acpDriver.create(host, {
  instanceId: "my-agent",
  config: { ...acpDriver.defaultConfig(), command: "my-acp-agent", args: ["acp"] },
  environment: {},
});
```

## Config

| Field | Default | Meaning |
|---|---|---|
| `command` | `""` | The agent executable, found on PATH unless it is a path. Until it is set, `status()` reports `setup_required`. |
| `args` | `[]` | Arguments that start the agent in ACP mode. |
| `env` | `{}` | Extra environment variables for the agent, set over the instance's `environment`. Not for credentials: config is not secret. |
| `versionArgs` | `["--version"]` | What `probe()` runs to read the agent's version. |
| `modeIds` | `{}` | The agent's own mode id for an ARI runtime mode, for an agent whose modes have other names: ARI mode to the agent's id, such as `{ "approval_required": "ask", "full_access": "code" }`. An agent mode id named after an ARI mode needs no entry ([Runtime modes](#runtime-modes-the-agents-own-or-the-client-boundary)). |
| `maxProtocolVersion` | `1` | The newest ACP version to request. ACP v2 is in Preview and ACP's migration guide suggests clients request it opt-in, so the default asks for v1; set `2` to ask for v2 (a v1 agent still answers with v1). |
| `forkAcrossDirectories` | `true` | Whether `forkThread` asks the agent for a fork into another directory. The agent may refuse a destination; `false` refuses every such fork before the agent hears of it. |
| `configDependencies` | `{}` | Dependencies between the agent's config options that ACP cannot state, as option id to the ids it depends on. |

## How ACP maps onto ARI

- **Environment.** Every agent process and version command gets the host's
  environment and the instance's `environment`, credentials included, minus
  only what the host's `envPolicy.stripAmbient` names, with the flavor's own
  variables (`env` here) over them. The same holds for every flavor: `grok`,
  `kiro`, `fx` and `antigravity`.
- **Versions.** `initialize` asks for `maxProtocolVersion`; the agent answers
  with the version it speaks, and the connection uses that version's frames
  from then on. The driver's ACP clients are typed by tables generated from
  ACP's own v1 and v2 JSON Schemas (`scripts/codegen-acp.ts`, vendored in
  `vendor-schemas/acp/schema-v2.0.0-beta.3/`, drift-checked by
  `pnpm run codegen:acp:check`). The package does not depend on
  `@agentclientprotocol/sdk`; tests use it for their fake agents.
- **Threads.** One ACP session is one ARI thread; the agent process (one per
  ARI session) holds as many as the host creates. Thread ids derive from the
  ACP session id. `cwd` is resolved to its real path first, so a workspace
  reached through a symbolic link gives the same thread.
- **Turns.** ACP has no turn ids; a turn is its position in the thread
  (identity `none`).
  - v1: the `session/prompt` response ends the turn; its `stopReason` gives
    the status.
  - v2: the `session/prompt` response only says the prompt was accepted
    (`startTurn` returns its `messageId` as `providerMessageId`). The turn
    ends on the `state_update` that reports `idle` after the turn's work was
    reported `running` or `requires_action`; an idle snapshot that comes
    before that is an earlier state repeated, and ends nothing. A `running`
    state with no turn open is work the agent started itself: a turn with
    `origin: "provider_initiated"`.
  - Stop reasons: `end_turn` completes; `cancelled` interrupts; v2 `error`
    fails with `provider_error`; `max_tokens`, `max_turn_requests` and
    `refusal` complete with a warning notice. Nothing settles a turn on a
    timer: only the agent's answer or its process exiting does (then the
    turn fails with `transport_error`, thread `broken`; the next call starts
    the agent again and loads the thread's session).
- **Items are upserts.** An assistant message (or a thought, as `reasoning`)
  is one item whose text grows with its chunks. ACP v1 has no end-of-message
  signal, so a message settles when any other update arrives, or when the
  turn ends; a v2 whole-message update (`agent_message`) carries the finished
  message, so it settles it and replaces what the chunks built. A tool call is
  one item: created by its first `tool_call` (v1) or `tool_call_update`
  (v2), patched by later ones under each version's own rule:
  - v2 (`ToolCallUpdate` in the vendored schema): an omitted field keeps
    its value, `null` clears it (a `null` title or `locations` clears the
    item's `title` or `paths`), a value replaces it.
  - v1 ([Tool Calls](https://agentclientprotocol.com/protocol/v1/tool-calls.md)):
    "Only the fields being changed need to be included", and `null` clears
    nothing. For `rawInput` and `rawOutput` the docs say omission and `null`
    "both leave the previously reported value unchanged", and for `name`
    "Omission and `null` both leave the existing name unchanged". Clearing
    with `null` is new in v2 ([v2 migration](https://agentclientprotocol.com/protocol/v2/migration.md):
    `tool_call_update` is "Now an explicit upsert with omit/`null`/value
    patch semantics"). A concrete value, including `[]`, still replaces.

  The item's `output` is the agent's `rawOutput` when it sent one, else the
  text of the tool's content; its `tool` field always carries the stored
  input and `rawOutput` (as `result`), because an ARI patch replaces `tool`
  whole. See "Tool identity" below for `tool.name`. A v2 `user_message` replaces a user message's content and a
  `user_message_chunk` appends to it (`UserMessage`): the first one in a
  turn the host started is the agent's copy of the prompt, so it updates the
  turn's user item rather than opening another. That item shows only the
  host's own words: while the agent's copy matches what the driver sent
  (whole, or the chunks so far), it keeps the host's text, and a copy the
  agent changed (a redaction, say) shows the agent's text without the
  instructions the driver put first. Later user messages open their own user
  items. v1 user chunks only echo the prompt and are ignored. Tool kinds map to item kinds (`read` to
  `file_read`, `edit`/`delete`/`move` to `file_change`, `search` to
  `file_search`, `execute` to `command_execution`, `fetch` to `web_search`,
  others to `tool_call`); diff content becomes `changes` (with diff text
  unless `openSession({ emitDiffs: false })`). Plans become `todo_list`
  items; v2 markdown plans become `proposed_plan` items.
- **Tool identity.** A host can match a tool item by what ACP says of the
  call, and by nothing the driver guesses:
  - The item's native id is the call's `toolCallId` (`strong`).
  - `tool.name` is ACP's `name`, "the programmatic name of the invoked
    tool, such as `read_file`. This identifies which tool is being used",
    while `title` "describes this invocation for users"
    ([v2 Tool Calls, "Reporting"](https://agentclientprotocol.com/protocol/v2/tool-calls.md#reporting);
    `ToolCall.name` in the v1 schema too). The title is the item's `title`,
    and a new title renames nothing. A later `name` replaces the name; under
    v2 a `null` name clears it. A call with no name is named by its current
    title, as through 0.3.4, and a call with neither by the generic `tool`.
    A name or title the agent cleared never names the tool again, in the
    turn that cleared it or a later one.
  - `tool.input` is the latest `rawInput`, and `tool.result` the latest
    `rawOutput`, from the frame that opens the call through every update.
  - A call can go on past its turn. ACP tool call ids are the session's,
    and an agent "SHOULD keep that tool call `pending`, `in_progress`, or
    `paused` and list it" when its work continues as background work
    ([v2 Prompt Lifecycle, "Background work"](https://agentclientprotocol.com/protocol/v2/prompt-lifecycle.md#background-work)).
    The driver keeps the name, title, kind and input of each call that is
    still open when its turn ends, in both versions. v2 frames that come
    while no turn runs, and v2 permission requests' embedded tool calls,
    patch them, and can open such a call. The next
    turn that sees the call opens an item of its own for it, under the same
    native id. That item starts from the kept name, title, kind and input,
    and the frame then patches them: an omitted field keeps its value, and a
    v2 `null` clears it. Outputs are not kept. A call with a final status
    keeps nothing, since "the Agent does not reopen a tool call that has a
    final status. It starts a new one instead", so a later frame about it
    opens an item from that frame alone. Another native session's call with
    the same id is another call.
  - A v2 permission request's embedded tool call patches the title, name and
    input of the call's item when the turn has one, as a notification would
    (`ToolCallPermissionSubject`).
  - ACP has no field that names a tool's MCP server, in either version. So
    no ACP item has `tool.server` and none is `mcp_tool_call`. The driver
    reads no server from a title, a name, an input key or `_meta`. A vendor's
    `_meta` reaches the host unchanged as `x:acp.meta`, with the call id as
    `nativeEntityId`. No flavor maps a vendor's own MCP mark to a server:
    Antigravity's `_meta.is_mcp_tool_call` names no server, and Kiro
    documents its server identity only on permission requests
    ([kiro.md](kiro.md#mcp-tool-identity)). A host that must link an
    interactive call of its own MCP server, such as a question, to a tool
    item cannot do it from the item alone, and shows such a call by itself.

  `test/drivers/acp/tool-identity.test.ts` checks this for both versions,
  and `test/drivers/antigravity/live-recordings.test.ts` checks it against
  the live `agy` captures.
- **Requests.** `session/request_permission` becomes a `live` request whose
  options keep the agent's own option ids; `respond` answers with that id,
  never a label. ACP gives a permission request no id of its own, so its id
  comes from the tool call it guards and its order in its scope: the turn,
  the subagent, or, while no turn is active (v2 background work after
  `idle`), the thread. Requests that are pending at the same time therefore
  stay separate, and an answer reaches only the request it names. Its tool call's `rawInput.command`, a string or an array of
  strings, becomes the request's `command`; a flavor may read its own
  agent's command tool instead (Antigravity's `run_command`,
  [antigravity.md](antigravity.md#command-permissions)). A v2 `command`
  subject (`CommandPermissionSubject`: `command`, `cwd` and, when the agent
  knows it, the `toolCallId` of its call) makes a `command` request whatever
  it holds. Its `command`, one string exactly as sent, and its `cwd` become
  the request's only when the command is a string that is not blank and holds
  no NUL byte, the directory is an absolute path with no NUL byte, and the
  named call, if the session saw it, is not one a flavor reads itself and
  was an `execute` call in every frame that set its `kind`: the frame that
  opened it (no `kind` there is ACP's `other`) and each later update (v2
  `null` resets it to `other`). A v2 `tool_call` subject's tool call counts
  as such a frame, whether it opens the call or updates it, since ACP applies
  it "exactly like a `tool_call_update` notification"
  (`ToolCallPermissionSubject`); the driver keeps what it says of the call
  but opens no item for a call that only a request named (see "Tool
  identity" for what reaches an item). These frames count
  across the whole native session, since ACP tool call ids are the
  session's: a call that goes on as background work after its turn ends
  keeps what it said in that turn, and a frame that comes while no turn is
  active counts too. A frame about a call the session already saw is a
  patch, so leaving the kind out keeps it. Another native session's call
  with the same id is another call. Otherwise the request goes out with no
  command and the thread's directory, so a host that needs a command
  refuses. The title never becomes a command, and the named call keeps its
  own kind. `allow_once` is `accept` reaching `once`; `allow_always`
  is `accept_always` reaching `project` (ACP says the choice is remembered,
  not how widely, so the driver claims the widest reach a local agent can
  have). Under `full_access` the driver answers itself with the narrowest
  accepting option, whether or not the agent has a mode of its own for it
  ([Runtime modes](#runtime-modes-the-agents-own-or-the-client-boundary)),
  with one exception: a v2 `command` subject that gives the host no command
  is never accepted for it. It reaches the host pending, with
  `fullAccessOverride: "provider_check"`, so a host's `full_access`
  auto-reply does not answer it and the user must.
  On Stop, v1 pending requests are answered `cancelled`; v2 agents cancel
  them with `$/cancel_request`.
- **Config options** become ARI config options (`scope: "thread"`,
  `changeEffect: "next_turn"`); values passed to `createThread` or
  `startTurn` are sent with `session/set_config_option` first. Every list the
  agent sends keeps the `dependsOn` from `configDependencies`.
- **Host instructions.** `launch.appendSystemPrompt` and `context.system`
  go in `session/new`'s `systemPrompt` when the agent advertises it (channel
  `system`), else at the top of the thread's first prompt; `launch.developerPrompt`
  and `context.developer` always go at the top of the first prompt (channel
  `first_user_message`). Without them, the driver adds no text of its own.
  Instructions sent in the first prompt never appear in the turn's
  `user_message` item, which holds the host's content only.
  `resumeThread` does the same with its `launch`: `system` goes in the
  `systemPrompt` of `session/resume` or `session/load` (both versions take
  one) or of the `session/new` that replaces a session the agent could not
  open, and the rest goes at the top of the first prompt after the resume.
- **Resume.** v2 and v1 agents that advertise it get `session/resume`; v1
  agents that only load get `session/load`, whose replayed history is not
  reported as live output. ACP v2 sends the session's current state after
  any replay and before the resume response ([current-state
  synchronization](https://agentclientprotocol.com/protocol/v2/session-setup.md#current-state-synchronization));
  the driver applies it once the thread is registered, so work already
  `running` becomes a `provider_initiated` turn that the agent's later `idle`
  settles. A session the agent reports missing (`resource_not_found`) is
  replaced by a fresh one, with `session.replaced` and `contextLost: true`;
  any other refusal goes to the caller.
- **Resume of a held thread.** A resume of a session this ARI session holds
  open sends no `session/resume`: its `config` and `policy` take effect at
  once (`session/set_config_option`), and its first-prompt instructions go
  at the top of the next prompt. ACP fixes a session's MCP servers and
  system prompt when it opens it, so a resume that brings other ones is
  refused with `invalid_state` (`session_open`), as is any change while a
  turn runs (`turn_active`).
- **Host tools.** `launch.mcpServers` go to `session/new` under exactly the
  names the host gave them. ACP fixes a session's MCP servers in
  `session/new`, before an ARI thread id exists, so the driver does not call
  `hostTools.mcpServerFor` itself: a host that wants per-thread host tools
  calls it and passes the result in `launch`. A host with no tools of its
  own needs neither. ACP's `McpServer` has no tool-call timeout, so a
  server's `toolTimeoutMs` is left out.
- **Subagents.** An agent can expose a subagent as a child session
  ([v1 subagents](https://agentclientprotocol.com/protocol/v1/subagents.md),
  [v2 subagents](https://agentclientprotocol.com/protocol/v2/subagents.md)).
  A v1 agent does so only for a client that advertises `subagents`, so the
  driver's v1 `initialize` sends `clientCapabilities.subagents: {}`; v2 needs
  no capability. The driver places each child's transcript the way every
  driver does ([docs/subagents.md](../subagents.md)):
  - A `subagent_update` on a session announces a child that session owns (the
    root session, or a child for a nested one). The child's record is the
    ARI subagent: its id derives from the child's session id, `name` is the
    announcement's `title`, and its status follows the child's state
    (`running`; `requires_action` is `waiting`; no state yet is `pending`).
    Later `subagent_update`s patch the title and state; they never move the
    child.
  - The child's own updates, which carry its session id, become items of its
    transcript, with ids derived in the child's own scope: ACP scopes tool
    call and message ids to their session. They never end or join the
    parent's message. A `user_message` in the child's session is its prompt,
    which the spawn call's input holds, and not an item. Updates the driver
    does not map, `session_message` among them, arrive as `x:acp.update`
    events under the child's turn.
  - ACP names no spawn call. A tool call's `session` content reference "can
    link to" a session that the call "spawns, waits on, or otherwise operates
    on" and "does not establish ownership" (v2 subagents, "Session
    references in tool calls"). So a reference proves a spawn only from a
    call of the owner's transcript that was open when the child was
    announced: a call that waits on, sends to or stops a child names one that
    exists already. The first such call is the child's parent for good;
    several children under one call (a fan-out) are fine. A child that no
    such call references stays unlinked: its record has no `parentItemId`.
    Its items wait while a call open at its announcement could still
    reference it, and go out unlinked once none can.
  - An `idle` state ends the child's work, with the turn's stop reasons:
    `end_turn` completes it, `cancelled` interrupts it, `error` fails it. v1
    reports it on the parent's `subagent_update.state`, v2 also as the
    child's own `state_update`; the second copy changes nothing. A child that
    gets more work runs again in the same place. A parent's turn ending, or
    its cancel, does not end a child.
  - A child's `session/request_permission` reaches the host as the child's
    request: its `origin` names the child's tool item and the subagent, under
    the turn of the child's spawn call. It outlives the parent's turn and its
    cancel, and is withdrawn when the child's work ends or the agent exits.
  - A `session/load` replay of a child is history, like its parent's: the
    driver shows none of it, and remembers which session owns the child. A
    child that works on after the load goes under its owner, unlinked, with
    the same subagent id.
  - A flavor whose agent streams a subagent's own frames its own way says
    how (`AcpFlavor.childTranscripts`, `AcpChildTranscripts`):
    [`kiro`](kiro.md#subagents) and [`grok`](grok.md#subagents). One whose
    agent shows only the launch reads its calls instead (`AcpFlavor.subagents`,
    `AcpSubagentReader`): [`fx`](fx.md) and [`antigravity`](antigravity.md).
- **Extension `acp`.** Vendor `_meta` objects (on `initialize`, `session/new`,
  prompt results, updates, tool calls, permission requests and their options)
  reach the host as `x:acp.meta` events; session updates the driver does not
  map arrive as `x:acp.update` events, and so does v1 `current_mode_update`,
  which also updates the thread's `effectiveMode`, and the empty
  `session/set_mode` response's `_meta` as `x:acp.meta`.
  `session.ext("acp", "_method", params)` sends an ACP extension request.
  Schemas: `spec/v1/extensions/acp.schema.json`.

## Slash commands

An agent lists its commands for a session (`available_commands_update`), and
the driver reports them in `commands.updated`. ACP has no list before a
session, so `workspace.snapshot` is left out. An agent runs a command from the
text of a prompt, so a turn whose text starts with `/name` goes to it as the
host sent it ([ACP slash
commands](https://agentclientprotocol.com/protocol/slash-commands)).

## Resuming conversations ARI did not create

The driver resumes any ACP session the host names, whoever created it: it
keeps no record of which sessions it started. `resumeThread` sends
`session/resume` (v2, or v1 when the agent advertises it) or `session/load`
(v1) for that id in the directory `policy.cwd` names; for a session this ARI
session has not seen, a missing `policy.cwd` is refused with `validation`. The
request carries only what the host supplied: the host's MCP servers under the
names it chose, and its launch instructions (`systemPrompt` where the agent
takes one, the rest in the thread's first prompt). When the agent reports
the session missing (`resource_not_found`), the driver starts a fresh session
in that directory and emits `session.replaced` with `contextLost: true`. Any
other error goes to the caller as the agent gave it: ACP has no error for a
session another process holds, so the driver cannot tell a held session from
another failure. An agent that can neither resume nor load sessions refuses
with `unsupported` (`acp.session/resume`). The driver lists no native
sessions (`nativeSessions` is absent). The five flavors below share this
behaviour.

A resume with `purpose: "history"` of a session this ARI session does not
hold is refused with `unsupported` (`resumeThread.purpose.history`), and the
driver sends nothing: ACP opens a session only to run it (`session/resume`,
`session/load`), so there is no read-only history. A thread this session
holds is reported as it is.

## Capabilities

The proposal's §1.2 column for the ACP base, against what this driver
declares. "Agent" means it depends on what the agent advertises in
`initialize`.

| Capability | §1.2 ACP base | This driver | Source for the difference |
|---|---|---|---|
| Switch model mid-session | – | agent | ACP has no model method; `session/set_config_option` changes a running session's option in the `model` category ([v1](https://agentclientprotocol.com/protocol/v1/session-config-options.md), [v2](https://agentclientprotocol.com/protocol/v2/session-config-options.md)). Declared while a thread's agent offers such an option; `capabilities.updated` reports the change |
| Switch runtime mode mid-session | – | agent | ACP has no runtime mode of ARI's; a turn's `policy.mode` sets the agent's own mode, with `session/set_mode` ([v1 session modes](https://agentclientprotocol.com/protocol/v1/session-modes.md)) or `session/set_config_option` on its `mode`-category option ([v1](https://agentclientprotocol.com/protocol/v1/session-config-options.md), [v2](https://agentclientprotocol.com/protocol/v2/session-config-options.md)). Declared (`sessions.switchRuntimeMode`, `runtimePolicy.switchInSession`) once a thread's agent offers modes, with `capabilities.updated` |
| Read thread snapshot | – | – | |
| Roll back thread | Y | – | ACP defines no rollback method in v1 or v2 (the `x-method` tables of `vendor-schemas/acp/schema-v2.0.0-beta.3`); host checkpoints stay in the host (proposal §16) |
| Fork thread / fork from a turn | –/– | agent/– | Draft `session/fork` ([RFD](https://agentclientprotocol.com/rfds/session-fork.md)), declared when the agent advertises `session.fork`; forking at a position needs session cursors, which this driver does not use |
| Fork into another directory | (not in §1.2) | agent | The RFD lets an agent refuse a fork into a different `cwd`. `crossCwd` follows `forkAcrossDirectories` (default `true`): the driver asks the agent, and a refusal fails that fork with the agent's error while later forks are still asked |
| Fork from a subagent thread | – | – | |
| Steer an active turn | – | – | |
| Steer by interrupt + restart | Y | – | ACP has no method that changes a running prompt: the client cancels it with `session/cancel` and, once the turn ends, sends another `session/prompt` ([v1 prompt turn, "Cancellation"](https://agentclientprotocol.com/protocol/v1/prompt-turn.md#cancellation)). The host does that through `interruptTurn` and `startTurn` (its `planFallback`), so the driver declares no steering |
| Queued messages / interrupt | Y/Y | –/Y | v1 has no queue; a v2 agent may insert a prompt into running work ([prompt lifecycle](https://agentclientprotocol.com/protocol/v2/prompt-lifecycle.md)), which is not a separate queued turn; the host queues |
| Streams tool output | Y | Y | |
| Streams plan text | – | – | |
| MCP tools | – | Y | `session/new` takes `mcpServers` in both versions ([v2 migration](https://agentclientprotocol.com/protocol/v2/migration.md), "MCP server configuration") |
| Dynamic tool callbacks | – | – | |
| Command / file-change approval | Y | Y | |
| File-read approval | Y | Y | |
| Approvals from subagents | – | Y | While the agent can expose child sessions (v2, or v1 with `subagents` advertised: every flavor but `antigravity`). A child session's `session/request_permission` carries the child's session id ([v2 subagents](https://agentclientprotocol.com/protocol/v2/subagents.md), "Child session updates"); the request names the child ([Subagents](#how-acp-maps-onto-ari)) |
| Structured questions | Y | – | ACP elicitation needs the client's `elicitation` capability ([v2 elicitation](https://agentclientprotocol.com/protocol/v2/elicitation.md)); this driver does not advertise it |
| Todo list / proposed plan | Y/– | Y/v2 | v2 `plan_update` markdown plans ([v2 agent plan](https://agentclientprotocol.com/protocol/v2/agent-plan.md)) |
| Subagents / exposes child thread IDs | –/– | Y/– | While the agent can expose child sessions, as above. Child sessions (`subagent_update`) nest under their spawn call with their state (`lifecycle`); a child session is no ARI thread. A flavor whose agent launches subagents with a tool and shows nothing more of them can read its calls (`AcpFlavor.subagents`, [subagents.md](../subagents.md#a-transport-without-the-childs-own-frames)): `fx` and `antigravity` do |
| Wait for / close subagents | –/– | –/– | ACP lets a client only cancel a child that advertises `cancel`; the driver sends nothing to a child |
| Accepts system / developer context | –/– | agent/first message | v1 `sessionCapabilities.systemPrompt` and v2 `session.systemPrompt` (schema `SessionSystemPromptCapabilities`) |
| Can generate summaries | Y | – | Neither version's method list has a summary request ([v1 overview](https://agentclientprotocol.com/protocol/v1/overview.md), [v2 overview](https://agentclientprotocol.com/protocol/v2/overview.md), "Agent"); a compaction summary comes only when the agent compacts on its own ([v1 prompt turn, "Session compaction"](https://agentclientprotocol.com/protocol/v1/prompt-turn.md#session-compaction)) |
| Native turn / item / request ID strength | weak/weak/weak | none/weak/weak | ACP has no turn id ([prompt lifecycle](https://agentclientprotocol.com/protocol/v2/prompt-lifecycle.md)) |
| Policy enforcement | client-boundary | agent: `native` for the agent's own modes, else `client_boundary` | An agent that offers modes enforces the one the driver sets; one that offers none gets the driver's permission replies only ([Runtime modes](#runtime-modes-the-agents-own-or-the-client-boundary)) |
| Session model | (not in §1.2) | `process_per_session` | `openSession` starts one agent process for the ARI session, and its threads share it (an ACP connection holds many sessions: [v2 session setup](https://agentclientprotocol.com/protocol/v2/session-setup.md)). None of the four named `SessionModel` values says that; the schema allows other strings |

Runtime modes follow the agent's own modes (next section). Until a thread's
agent shows modes, and for an agent that offers none, `approval_required`
and `full_access` are supported, both `client_boundary`, and the others are
declared off. `requests.allowCustomAnswer` is false, `responseModes` is
`live`. Diffs are emitted and can be turned off.

### Runtime modes: the agent's own, or the client boundary

ACP has no runtime mode of ARI's, but an agent may offer modes of its own.
Its mode switch is the select option it offers in the `mode` category, else
its v1 session modes (`modes`, set with `session/set_mode`); ACP says a
client that understands config options uses them instead of `modes`
([v1 session config options](https://agentclientprotocol.com/protocol/v1/session-config-options.md),
"Relationship to session modes"), and v2 has only the option
([v2 migration](https://agentclientprotocol.com/protocol/v2/migration.md):
`session/set_mode` and `current_mode_update` are removed). A flavor may name
another option instead (`kiro`'s `autopilot`), and an agent whose launch
fixes its mode has no switch (below). The agent reports its mode in
the response that opens a session (`session/new`, `session/resume`,
`session/load`, `session/fork`), in each `config_option_update` and
`session/set_config_option` response, and in each v1 `current_mode_update`.

ARI maps an agent's mode ids only where there is evidence of what they mean.
This driver knows that an id named after an ARI runtime mode (`read_only`,
`approval_required`, `auto_accept_edits`, `auto`, `full_access`) is that
mode, and the config's `modeIds` names the agent's other ids. Each flavor
maps its own agent's ids from evidence: [`antigravity`](antigravity.md),
[`grok`](grok.md), [`kiro`](kiro.md), [`fx`](fx.md).

**A host's mode, when the agent offers modes.** The driver puts the agent in
the first of its own modes that fits the host's `policy.mode` and
`policy.interaction` (an interaction mode such as `plan` alone fits any
runtime mode), before the next prompt:

- on `createThread`, a `resumeThread` that opens the session (its policy, or
  the thread's own when it names none), and `forkThread`;
- on a `startTurn` whose `policy` names a mode, mid-thread, before that
  turn's `session/prompt`. The agent keeps that mode after the turn, so the
  thread runs it from then on; a later turn without a mode sends nothing;
- on a `resumeThread` of a thread the session holds whose `policy` names a
  mode;
- after the agent process restarted, when the driver loads the thread's
  session again, before the next prompt.

It sends `session/set_config_option` on the mode option, or
`session/set_mode` with the agent's mode id, and nothing while the agent
reports that mode already (a flavor whose agent needs it sets it anyway when
a session opens: `fx`). The host's `config` values go first, so a host's
`policy.mode` wins over a `config` value for the agent's mode option. A
host's mode the agent offers no mode for is refused with `unsupported`
(capability `runtimePolicy.modes.<mode>`, or `runtimePolicy.interactionModes`
when only the interaction is missing), naming the agent's modes, before the
thread exists or changes: `createThread`, `resumeThread` and `forkThread`
reject, and `startTurn` returns `{ status: "unsupported", capability }`
without sending the prompt. The driver never claims a mode the agent is not
in.

**A mode the driver enforces while the agent asks.** A flavor may name an
ARI mode its agent has no mode for that the driver enforces at the client
boundary, and the agent mode to hold the agent in meanwhile, one that asks
before it acts: `antigravity` runs `full_access` with `agy` held in its
`default`. The driver puts the agent in that mode as above and answers each
permission request itself with the narrowest accepting option (except a v2
`command` subject with no command, as under Requests); a turn can
switch into and out of it. The thread reports the host's mode while the
agent is in the held mode, and `runtimePolicy` declares the mode with
`enforcement: "client_boundary"`.

**A mode the agent's launch fixes.** A flavor whose agent takes its mode on
its command line (`grok`) has no mode switch: its ACP modes play no part.
The session opens the agent with no mode named; the session's first
`createThread` or `resumeThread` that names one restarts the agent in it
before the thread's session exists. From then on the mode is fixed for the
session's agent process, which its threads share: another mode, or one
named when the session started with none, is refused with `unsupported`
(`runtimePolicy.switchInSession`), naming the session's mode, and a
restarted process starts in the same mode. A policy that names no mode
reports the session's mode with `source: "harness"`.

**The thread's `effectiveMode`** follows the agent's confirmation: the
host's mode with `source: "host"` once the agent reports a mode that fits
it, from the response to the driver's request (an empty `session/set_mode`
response confirms the mode it asked for) or any later update. An agent that
keeps or leaves the host's mode, such as one that switches itself, is
reported in its own mode, mapped, still with `source: "host"` (an
interaction mode alone keeps the host's runtime mode).

**A host's mode, when the agent offers none.** The driver enforces it only
in how it answers permission requests: `full_access` answers each itself
with the narrowest accepting option (except a v2 `command` subject with no
command, as under Requests), and the others leave every request to
the host. The thread reports the host's mode. An agent that sits in its own
mode that acts without asking never asks, so the driver cannot enforce
`approval_required` on it; it can only report what the host chose.

**No host mode.** A policy without `mode` sends the agent nothing: every
permission request goes to the host, and the agent applies its own mode. The
thread's `effectiveMode` reports the agent's mode, mapped, else its id as the
agent names it (`{ mode: "<id>", source: "harness" }`), or no mode when the
agent offers none. A turn's or a held thread's resume policy that names no
mode keeps the thread's mode. A `current_mode_update` still reaches the host
as `x:acp.update` too.

**Capabilities.** ACP gives an agent's modes only with a session, so before
the first thread the session declares what is known:

- the `antigravity`, `kiro` and `fx` flavors declare the modes their mapping
  says the agent offers, and `grok` its launch modes, so a host that checks
  capabilities can start the first thread in any of them;
- this driver knows nothing of an unknown agent's modes, so it declares the
  client-boundary modes above until a thread's agent shows its own.

Once a thread's agent offers modes, `runtimePolicy` declares each ARI
runtime mode those modes map to as supported with `enforcement: "native"`
(a held client-boundary mode with `"client_boundary"`) and the others off,
adds `plan` to `interactionModes` when one of them is the plan interaction,
and turns `switchInSession` and `sessions.switchRuntimeMode` on (off for a
launch-fixed mode); `capabilities.updated` says when that changes. A thread
whose agent offers no modes returns the session to the client-boundary
declaration. A host may therefore see a mode refused that it saw declared,
such as `full_access` on an fx 0.0.13 that has no such mode; it reads the
capabilities again after `capabilities.updated`.

## Optional members (43)

| Members | Outcome |
|---|---|
| `forkThread` | Present. Works when the agent advertises `session/fork` (at `latest`; `fromTurn` and `fromItem` reject `unsupported`); otherwise rejects `unsupported{threads.fork}` |
| `ext` | Works for namespace `acp`; any other namespace rejects `unsupported` |
| The other 15 Session members (`readSnapshot`, `rollbackThread`, `compactThread`, `injectHistory`, `unloadThread`, `backgroundTasks.*`, `stopSubagent`, `mcpApps.*`, `contextWindow`, `canReuseContextUsage`, `uploadFeedback`) | Left out |
| All 26 optional Instance members (`invalidateCaches`, `maintenance.advisory`, `auth.*`, `catalog.refresh`, `workspace.snapshot`, `plugins.list`, `limits.*`, `usageHistory.scan`, `textGeneration.generate`, `nativeSessions.*`, `subProviders.*`) | Left out. Agents sign in through their own CLI, so `auth` is left out and an ACP `-32000` becomes `auth_required` |

`test/drivers/acp/rules.suite.ts` checks every one of the 43.

## Missing agent

Importing the driver starts nothing. With `command` not found, `create()`
succeeds, `status()` reports `unavailable` with a `driver_unavailable` error
naming the binary, and `openSession` rejects with `driver_unavailable`.
`probe()` only resolves the executable and runs it with `versionArgs`.

## Tested versions

The base driver runs any agent, so its vendor is the protocol: it is tested
against ACP protocol versions 1 and 2 at schema release
`schema-v2.0.0-beta.3` (`testedVersions.range` is `1 - 2`). The driver
cannot speak another version, so an agent that answers `initialize` with one
fails `openSession` with a `protocol` error, and from then on `status()`
gives an `untested_version` advisory naming the version it answered
(`testedRange: "1 - 2"`). Every flavor gives the same protocol advisory; a
flavor with a fixed vendor CLI also gives one for a release outside its own
range. `test/drivers/acp/driver-rules.ts` checks both for all five drivers.

## Tests

- `test/drivers/acp/conformance.suite.ts`: all 15 scenarios against an agent
  written with `@agentclientprotocol/sdk` 2.9.1, once over v1 and once over
  v2, with every frame checked against ACP's schema.
- `test/drivers/acp/protocol.suite.ts`: negotiation, the v2 lifecycle, upserts,
  fork constraints, `dependsOn`, native option ids, `_meta` passthrough, and
  runtime modes: the agent's mode set on create, on a turn, on a held resume
  and after a restart (v1 `session/set_mode`, v2 mode option), a mode the
  agent lacks refused, `effectiveMode` from the agent's confirmation, the
  declared capabilities, and an agent without modes.
- `test/drivers/acp/standalone.suite.ts`: the self-contained fake agent under
  real `ari/node` host services.
- `test/drivers/acp/subagents.suite.ts`: child sessions over v1 and v2
  (the v1 opt-in), nesting and fan-out, `session` references that prove no
  spawn (a wait call, a child no open call references), both arrival
  orders, a child's permission request, and a `session/load` replay.
- `test/drivers/acp/command-subjects.test.ts`: v2 `command` permission
  subjects, well formed and malformed, with no call, linked to an `execute`
  call, to a call of another kind or to one a later update changed, under
  `approval_required` and `full_access`, on the generic driver and on
  Antigravity's `run_command`. It is a file of its own, outside
  `acp-drivers.test.ts`, because its malformed subjects break ACP's schema
  on purpose.
- `test/drivers/acp/frames.suite.ts`: every recording the ACP suites make
  (conformance, protocol, rules, flavor and standalone runs) checked against
  ACP's schema, with the number of recordings per test file pinned.
- `test/drivers/acp/SOURCES.md`: where the fakes' protocol comes from.

## Not done

- ACP authentication (`authenticate`, `auth/login`), elicitation and session
  list/delete are not mapped.
- Of subagents, the driver does not send `session/cancel` to a child
  (`stopSubagent`), does not map `session_message` (the messages between
  sessions, such as the parent's outgoing view of a child's prompt) or a
  child's `cwd`, and keeps ACP's `unknown` state out of the record. An agent
  that shows no spawn call, and launches a child with a `session_message`
  only, gets unlinked children. No agent that exposes ACP child sessions has
  been run against the driver: the tests use the fake agent.
- A host's mode refused on `createThread`, `resumeThread` or `forkThread`
  is refused after the agent opened the session, because ACP gives an
  agent's modes only with it: the driver does not close that session, and
  the agent may keep it in its own history.
- A v1 agent that can neither resume nor load sessions cannot resume:
  `resumeThread` refuses with `unsupported` (`acp.session/resume`).
- A v2 tool call's `kind` and `status` reset by `null` are not applied: an
  ARI item keeps the kind it opened with, and ACP agents do not move a tool
  call back to `pending`. (Under v1, `null` changes nothing anyway.)
