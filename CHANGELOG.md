# Changelog

Each driver also has its own changelog under [`changelogs/`](changelogs/).

## 0.3.9

Claude: `limits.current` reads the account's plan limits from Claude Code when
asked. Before, it only repeated rate limit events, which are absent before a
turn and often name no percentage.

## 0.3.8

Codex: a session no longer loads a plugin the config's `plugins` leaves out
when Codex does not list it, because its marketplace is broken, gone or no
longer offers it.

## 0.3.7

Plugins. A host can choose which of an agent's installed plugins an instance
loads, without changing the agent's own settings. For Claude and Codex the
config's `plugins` is a list of ids, and the new optional
`instance.plugins.list` gives the installed ones. For OpenCode and Pi
`plugins: false` starts the agent without any. Unset, nothing changes.

## 0.3.6

Slash commands. A host runs an agent's own command by starting a turn whose
text starts with `/name`, with the arguments after it. Claude, ACP agents and
Pi read that text themselves. Codex, OpenCode and Muse now run a name they
list and take any other text as an ordinary prompt.

A host lists the commands of a directory with `workspace.snapshot`, now
supported by Claude, Codex, OpenCode and Pi. Muse now reports its skills in
`commands.updated` once a thread runs, and Claude's list there now carries
descriptions and argument hints.

## 0.3.5

Codex. A host can set `LaunchMcpServer.autoApproveTools: true` to ask Codex
to approve one server's tools by default. False or absent leaves Codex's
settings in effect. Forks now inherit the latest launch servers and
instructions after a cold resume, not the original ones.

ACP (#15). The driver validates v2 command subjects, tracks tool identity
across turns and gives each permission request outside a turn its own id.

## 0.3.4

Antigravity. A host now gets the command `agy` asks to run. `agy` 1.5.x puts
a shell command in `rawInput.CommandLine`, and its directory, when it names
one, in `rawInput.Cwd`, not in ACP's `rawInput.command`. So through 0.3.3 its
permission request reached the host with no `command`, and a host that needs
one refused without asking. For `agy`'s own `run_command` execute call, the
driver now sends `CommandLine` as the request's `command`, one string, and
`Cwd`, else the thread's directory, as its `cwd`, both exactly as sent.
One rule covers every frame of the call id and the request. An MCP mark on
any of them, with no `CommandLine`, is an MCP tool and keeps ACP's
`rawInput.command`. Otherwise `run_command` named anywhere makes it `agy`'s
call, and `rawInput.command` is never read. It gets a command only when the
request names `run_command` and `execute`, every frame agrees, and none
carries the MCP mark. A missing, blank or malformed
`CommandLine`, a `command` beside it, a `Cwd` that is not an absolute path,
or a NUL byte in either also gives no command, and the title and
`toolSummary` never become one. Other tools and the generic `acp` driver
are unchanged, as are approvals and modes. See "Command permissions" in
`docs/drivers/antigravity.md`.

## 0.3.3

Antigravity. A host's HTTP MCP server reaches `agy` again. `agy` 1.5.x
answers a v1 `initialize` with no `mcpCapabilities`, which ACP reads as stdio
only, so 0.3.2 refused the server and the chat never started. With no
`mcpCapabilities` in a v1 answer, the driver now accepts `stdio` and `http`
servers. An `agy` that sends `mcpCapabilities` is taken at its word, SSE and
ACP v2 gain nothing, and the generic `acp` driver is unchanged. See "HTTP MCP
servers" in `docs/drivers/antigravity.md`.

## 0.3.2

A launch MCP server can say how long the agent waits for one of its tool
calls: `LaunchMcpServer.toolTimeoutMs`, in milliseconds, at least 1000. A
host whose tools can wait on a person (an approval, a question) sets it so
the agent does not give up first.

Codex. The driver passes it as the server's `tool_timeout_sec`. Without it,
Codex 0.172 waits 300 seconds for each call.

Claude. The driver passes it as the server's `timeout`. Without it, Claude
Code gives an HTTP or SSE server's request 60 seconds to answer, and aborts a
call that hears nothing for 5 minutes.

The other drivers leave it out. Cursor's inline server config and ACP's
`McpServer` have no such setting; the Muse, OpenCode and Pi drivers do not map
one yet. The Go,
Python and Rust clients carry the new field.

## 0.3.1

Reasoning items from the `codex` and `claude` drivers carry text again.
Before, both drivers asked for none, and the providers' defaults sent none.

Codex. Codex 0.172's model catalogue defaults every model's reasoning
summary to `"none"`. Before each `turn/start` the driver now reads the
user's config with `config/read` (a new request in the generated client),
and the `turn/start` names the user's `model_reasoning_summary`, `"none"`
included, else `"auto"`. It never picks `"detailed"` itself. On
`item/reasoning/summaryPartAdded` (also new in the client) each summary
section after the first starts with a blank line, and the settled item joins
its sections the same way, so the streamed and the settled text match. The
six live Codex tapes predate the `config/read`; their replay adapter answers
it beside the tape (`docs/recordings.md`, "Replaying the pre-admission
captures").

Claude. Current models send thinking blocks without their text unless the
request asks for it. Every thread query now passes the SDK's
`extraArgs: { "thinking-display": "summarized" }`. It sets only the display,
so whether Claude Code thinks stays with the user's `alwaysThinkingEnabled`.
The catalog and text generation queries pass none. Claude replay leaves
`options.extraArgs` out of the comparison, as it does
`forwardSubagentText`.

## 0.3.0

The `claude`, `codex`, `cursor`, `opencode` and `muse` drivers now emit a
subagent's own transcript as items under the call that spawned it. Before,
Claude dropped a subagent's text and thinking, Codex dropped every item of a
child agent, Cursor dropped every update of a `task` subagent, OpenCode
dropped a child session's parts and tools, and Muse never read a child
session. All five place those items
the same way, through the new child scopes of `ari/driver-kit`. A driver
author's guide is [`docs/subagents.md`](docs/subagents.md).

Child scopes. `ChildScopes` (`open`, `bind`, `place`, `settle`, `find`) and
`treeOrder` are in `ari/driver-kit`. One scope is one subagent's transcript.
It stamps each item of the transcript with `parentItemId` (the spawn call)
and `subagentId` (the subagent), in the spawn call's turn. It gives the
subagent's record its `parentThreadId`, `parentTurnId` and `parentItemId`.
A spawn call inside a subagent's transcript nests one level down. One call
can own several subagents. A child that arrives before its call, or before
its record, waits for it, with at most `MAX_PENDING_CHILD_EVENTS` (100,000)
events. A later call that names the child (wait, send, resume) never moves
it, and a child that no call proved stays unlinked. Live events, replays and
snapshots use the same placement.

`item.subagentId` names the item's owner: the subagent whose transcript holds
the item. The parent's own items have none, and that includes its spawn
calls. A spawn call made inside a subagent carries that subagent. A spawn
call never names the subagents it started; each record's `parentItemId`
points to it. The `spec/v1` descriptions of `Item`, `Item.subagentId`,
`Item.parentItemId` and `Subagent.parentItemId` now say so. No field or type
changed.

Claude. Every thread query sets `forwardSubagentText: true`, so Claude Code
sends a subagent's text and thinking as well as its tool calls. Each frame of
a subagent (`parent_tool_use_id`) becomes an item of the subagent's
transcript. A subagent streams into its own items, so its text never reaches
the parent's assistant message, and its frames never start a turn.
`task_started` before the Agent call, and frames before `task_started`, both
wait. An Agent call inside a subagent nests. `readSnapshot` reads each
subagent's transcript with the SDK's `listSubagents` and
`getSubagentMessages`, a nested one after the transcript that holds its call,
and puts its items right after the call. A permission prompt from a
subagent's tool names that tool's item.

Codex. `thread/started` with a `parentThreadId` announces a child, and the
`spawnAgent` call that names it in `receiverThreadIds` links it. The child's
items and deltas, routed by its own thread and turn ids, become items of its
transcript. A child's own `spawnAgent` call nests: grandchildren used to be
dropped, because a child's call was never registered and history read only
one level. A resumed thread's replay and `readSnapshot` read every level of
children with `thread/turns/list`, give each child a record (snapshots now
have `subagents`), and put its items right after its spawn call.

ACP, Kiro and Grok. The `acp` driver and its flavors now place subagents
too. A v1 `initialize` advertises `subagents`, so a v1 agent exposes its
child sessions. A `subagent_update` announces a child, and the child's own
updates, under its session id, become items of its transcript; nested
children nest. ACP names no spawn call: a `session` reference links a call to
a child only when the call was open when the child was announced, so a wait
or send call never links one, and a child no such call references stays
unlinked. A child's permission request names the child and outlives its
parent's turn. Kiro's subtasks, which run inside their parent's session, are
routed by `_meta.kiro.agentSubtaskId` before the parent's text, and nest
under the `agent-subtask` call. Grok's child sessions nest under their
`spawn_subagent` call, from `subagent_spawned` to `subagent_finished`. A
flavor describes such frames with `AcpFlavor.childTranscripts`
(`AcpChildTranscripts`), beside the launch reader below. The `acp`
capabilities declare `subagents.supported`, `lifecycle` and
`approvals.fromSubagents` while the agent can expose child sessions: on v2,
and on v1 unless the flavor keeps `subagents` out of its `initialize`, as
Antigravity does (`advertiseSubagents: false`) because its live recordings
pin its handshake. `ChildScopes.release` lets a driver say that no call can
prove a waiting child any more.

Cursor. A `task` call's `tool-call-delta` updates carry the subagent's own
updates (`taskUpdate`). They now fold into the subagent's transcript, with
ordinals of its own, so the run's item ids do not change. Subagents that run
at once keep their own segments. A background subagent's transcript stays
open after its call's acknowledgement and settles with the run. The `task`
item no longer carries the spawned subagent's id.

OpenCode. A subagent's own text, reasoning and tool calls are items under
the spawn call, through child scopes. Before, a child session's parts and
tools were dropped, every subagent was flattened to the root thread, and its
record had no `parentItemId`. `session.created` with a `parentID` announces a
child under its immediate parent, and only the spawn call whose metadata
names it links it: 1.x `task` (`sessionId` on its running part), 2.x
`subagent` (`session.tool.progress` and the result's `sessionID`, which the
driver did not read before). A child session no call names stays unlinked,
and a later call that continues a child never moves it. A spawn call inside a
subagent nests. `readSnapshot` reads each named child session, every level
deep, gives snapshots their `subagents`, and puts each transcript right after
its call. The spawn item no longer carries the spawned subagent's id.

Muse. A subagent's transcript is read from its child session with
`session/read`, which takes no lease, once its `subagent` item ended, and its
items go under the spawn. Before, the driver never read it. A `subagent` item
inside a child's transcript nests one level down. The parent view's row for a
nested spawn (`parentSubagentId`) is no longer taken for the thread's own
spawn: its subagent nests under the subagent it names and links to the spawn
that subagent's transcript holds. `readSnapshot` and a resumed thread's replay
read the children the same way. The `subagent_spawn` item no longer carries
the spawned subagent's id.

Claude replay leaves `options.forwardSubagentText` out of the comparison,
because recordings made before 0.3.0 do not have it.

The `fx`, `antigravity` and `pi` drivers now show subagents as far as each
transport allows, through the same child scopes. The ACP base driver takes a
flavor's subagent reader (`AcpSubagentReader`), which lists the subagents a
tool call launched. Each one is a subagent under the call.

fx. A `run` call of fx's `subagent` tool always starts a new subagent. Its
record points to the call and ends with the call's outcome: the reply as the
summary (cut where fx clipped it, marked "…"), fx's error, or `running` on
when the user steered past the call. A `message` call stays a tool call,
because fx's result says neither whether it made a new subagent nor which
one it was. fx sends nothing of a subagent's own over ACP, so a subagent has
no items.

Antigravity. A completed `invoke_subagent` call, and a `swarm` call with
`action: "add"`, show each subagent or worker they launched as a subagent
under the call, a fan-out included. `agy` runs them detached and says
nothing more of them over ACP, so each record settles when its launch call
completes, `completed` with the summary "Launched; Antigravity runs it in
the background and doesn't report when it ends.", and
`subagents.lifecycle` is `false`. A worker whose conversation the call's
output names keeps it as its native id. Checked live with `agy` 1.5.24.

Pi. With the new `subagentExtension` config field, the results of Pi's
example subagent extension are subagents under its `subagent` call, each
with its messages as its own items, live and in `readSnapshot`. Only the
extension's own `details` shape decodes, so another tool of that name stays
a tool call. Without the field, nothing changes.

## 0.2.0

The standalone `ari-driver` includes every vendor SDK its drivers load, so
the `cursor`, `opencode` and `muse` drivers run there with nothing installed
beside the binary, as `claude` already did. `scripts/build-binary.ts`
compiles in the pinned `@cursor/sdk` 1.4.2, `@opencode-ai/sdk` 1.19.6,
`@opencode/client` 2.1.2 and `@muse-code/sdk` 1.4.25 beside
`@anthropic-ai/claude-agent-sdk` 0.3.330, and hands each driver a loader over
its copy. An earlier binary reported each of those SDKs not installed, and
installing one beside the binary did not help. The SDKs' platform packages,
which hold native code, stay out. The drivers still run the user's own CLIs
where they did: `opencode`, `muse` and Claude Code.

`THIRD-PARTY-NOTICES.md` now gives the name, version and licence of every
package the binary includes: the SDKs, the packages they import, and the
open-source code inside the Cursor SDK's own build. The Cursor SDK is
© Anysphere Inc. and under Cursor's Terms of Service. The build fails when
it compiles in a package the notice does not name at its version.

Under Node nothing changes: every SDK is still an optional peer, and the npm
package holds none of their code.

## 0.1.0

The first version.

ARI installs nothing. It never downloads, unpacks, installs or updates a
vendor CLI, an agent or an SDK package; the user or the host installs every
one of them, and a driver whose CLI or SDK is missing reports
`driver_unavailable` naming what to install.

ARI passes the environment through. A host that wants a variable kept from
agents lists it in `envPolicy.stripAmbient`. No driver strips, refuses or
replaces a credential variable on its own; an instance's own stored
credential still wins over an inherited one. Every driver that starts
processes passes the instance's `environment` on to them, minus only what the
host's policy names; the ACP drivers passed none of it before.

ARI does not second-guess the user, the host or the vendor. A driver keeps
what a session saved, passes a value the vendor validates on to the vendor,
and reports a failure instead of replacing it with something else. Each
driver's changelog lists what changed:

- `opencode`: a resume without a policy keeps the session's saved permission
  rules instead of writing `approval_required` over them.
- A resume with `purpose: "history"` starts no writer, installs no MCP
  server, rewrites no permission and creates no conversation. `codex`,
  `opencode`, `claude` and `muse` read the stored thread and leave it
  `unloaded`; `acp` (and its flavors) and `pi`, which can open a session only
  to run it, refuse with `unsupported`. A missing session is `not_found`.
- A resume that fails for a reason other than a missing or held session
  returns the error instead of starting a fresh conversation (`acp` and its
  flavors, `claude`, `pi`).
- `pi` honours `persistSession: false` with Pi's `--no-session`; an earlier
  build saved the thread to disk anyway.
- A resume of a thread the session already holds applies its new launch,
  config and policy, or refuses naming what cannot change (`acp` and its
  flavors, `pi`, `muse`); an earlier build reported success and changed
  nothing.
- `acp` and its flavors ask the agent for a fork into another directory
  (`forkAcrossDirectories` defaults to `true`) and let it refuse one
  destination; an earlier build refused such forks by default and turned
  `crossCwd` off after one refusal.
- Smaller ones: `codex` passes every `x:codex.*` list filter and a named
  `permissions` profile in `policy.native` to Codex; `claude` accepts any
  unambiguous `claude --version` output and passes any `effort` on; `muse`
  passes any `reasoningEffort` on.
- `pi` and `opencode` find, probe and start their CLI with the instance's
  environment, as `codex` and `muse` do; an earlier build looked the CLI up
  on the host's `PATH`.

A host may leave the runtime mode to the harness. `RuntimePolicy.mode` is
optional: without it a driver sends the harness no permission override, so
the harness applies the user's own configuration for that workspace. Every
thread reports `effectiveMode`: the mode it runs in (an ARI mode, or the
vendor's own name when none fits), its interaction mode when known, and its
`source`, `host` or `harness`. A driver that cannot learn the mode reports
none. Each driver's changelog says what its harness reports:

- `claude`: no `permissionMode`; Claude Code's `system/init` and
  `system/status` report the mode. `codex`: no approval settings; every
  start, resume and fork answer and `thread/settings/updated` report them.
  `acp`: the agent's mode option or v1 mode id, as the agent names it;
  `antigravity`, `kiro` and `fx` map theirs; `grok` launches with no
  `--permission-mode` when no mode is named, so Grok follows the user's own
  permission mode, and reports none. `muse`: Muse's approval mode, in its
  own words.
  `cursor`: `full_access`, the options it gives a thread without a mode.
  `opencode` and `pi`: unknown.
- A turn's policy, or a resume of a thread the session holds, that names no
  mode sends nothing, and the thread keeps its mode.
- `acp` and its flavors tell the agent a host's mode. An agent that offers
  modes is put in the matching one of its own (`session/set_config_option`
  on its mode option, else `session/set_mode`) before the next prompt, also
  mid-thread through a turn's `policy.mode`, and the thread reports the mode
  the agent confirms. A mode the agent has none for is refused with
  `unsupported`, naming the agent's modes; an earlier build accepted any
  mode, never told the agent, and reported the host's mode even when the
  agent's own mode never asked. Runtime modes are declared `native` from
  what the agent offers, with `switchInSession`, and from the session's
  start for the flavors whose agents' modes are known. An agent without
  modes keeps the client-boundary enforcement. `grok` takes its mode on the
  command line instead, fixed for the session's Grok process by its first
  thread; `antigravity` runs `full_access` at the client boundary with
  `agy` held in `default`.
- `codex` and `claude` no longer record `approval_required` for a resume
  without a policy and send it again later; `codex` applies a loaded
  thread's resume policy and model with `thread/settings/update`, and
  refuses another launch or directory, naming it, where an earlier build
  returned the thread unchanged.

A host with no tools of its own can run every driver.
`hostTools.mcpServerFor` is optional; a host with no tools leaves it out.
Over the wire it is an optional host member like `hostTools.callDynamicTool`:
a host lists it in `driver/create`'s `hostMembers` when it has it, and a host
without it answers `unsupported`. Every driver that asks for the host's tool
server (`claude`, `codex`, `muse`, `pi`, `cursor`, `opencode`) follows one
rule: a host without the member, or one that answers `unsupported`, is
skipped (`unsupported` adds an `info` diagnostic), any other error is a
`warn` diagnostic, and the thread starts with the agent's own tools and the
launch MCP servers. An earlier build failed the thread in `claude` on
`unsupported`, and in `codex` and `muse` on any error; `muse` sends no
session `config` when there is no server to give.

### Contract (`ari`, `ari/json-schema/*`)

- The ARI wire contract, version 1, as JSON Schema draft 2020-12 under
  `spec/v1/`, with `methods.json` listing every `ari/wire` method, and the
  shared experimental extension `ari.goal`.
- `RuntimePolicy.mode` is optional; `EffectiveMode` (`mode`, `interaction`,
  `source`) is new, carried by `Thread.effectiveMode` and
  `ThreadPatch.effectiveMode`. The Go, Python and Rust clients follow.
- Generated TypeScript types and zero-dependency validators implementing
  Standard Schema v1 and Standard JSON Schema v1. Unknown enum values and `x:`
  extension variants validate and come back unchanged.
- Call errors with type guards, failure classes, the patch helper, capability
  helpers and the `Driver`, `Instance`, `Session` and `HostServices`
  interfaces in the root export.
- Published schema copies under `ari/json-schema/*`.

### Toolkits

- `ari/host`: the event grammar validator (`strict`, `warn`, `repair`), the
  event reducer, the request ledger, the capability guard and fallback
  planner, the approval reviewer hook and the replay recorder with its
  versioned fixture format.
- `ari/driver-kit`: the event sequencer, deterministic ID derivation, an
  NDJSON framer, a JSON-RPC 2.0 peer and UTF-8 truncation.
- `ari/cli-manifests`: CLI launch manifests and launch building for fresh,
  resume and fork launches. A launch keeps the environment the host gives
  it. `CliLaunchManifest` has no `envScrubPrefixes`, and `scrubEnv` is gone:
  an earlier build let a manifest strip variables, which no driver does now.
- `ari/conformance`: 15 conformance scenarios, a recording fake host, a
  `node:test` adapter (which also runs under `bun test`), virtual time and an
  in-memory reference driver. The fake host strips nothing without an
  `envPolicy` and honours `inheritEnv: false`. Scenario 10 checks that
  inherited credentials reach the agent while the host strips nothing, and
  that none does once the host's `envPolicy.stripAmbient` names them.
  Scenario 2 runs on a thread whose policy names no mode, under a host
  with no `hostTools.mcpServerFor`, and every thread the kit creates must
  report `effectiveMode` with the right `source`. The fake host's
  `hostToolServer` option (`offered`, `absent`, `unsupported`) sets what its
  `hostTools.mcpServerFor` does.
- The capability guard asks for no `runtimePolicy.modes.<mode>` when a
  policy names no mode, and counts a turn that names none as no switch.
- `ari/node`: process spawning with environment rules and process-group
  cleanup, file-backed secrets, instance paths, coordination leases,
  diagnostics and sign-in callbacks.

### Wire and clients

- `ari/wire`: newline-delimited JSON-RPC 2.0 on stdio, with a handshake that
  negotiates the contract, grammar, method and persistence versions; host
  services across the wire, with optional process delegation; and the
  `ari-driver` bin.
- A standalone `ari-driver` executable built with `bun build --compile`. It
  includes the JavaScript of the Claude Agent SDK
  (`@anthropic-ai/claude-agent-sdk` 0.3.330, © Anthropic PBC, under
  Anthropic's terms, not ARI's MIT License), so its `claude` driver needs no
  SDK install and no config. It includes none of the SDK's platform packages
  and no Claude Code. The npm package holds no SDK code.
- Thin Rust (`ari-client`), Python (`ari-client`) and Go (`ari-go`) clients
  generated from the JSON Schema.

### Drivers (`ari/drivers/<name>`, `ari/meta/<name>`)

- `pi`, `acp` (ACP v1 and v2), the ACP flavors `grok`, `fx`, `kiro` and
  `antigravity`, `codex`, `claude`, `opencode` (1.x and 2.x servers),
  `cursor` and `muse`.
- `antigravity` uses the user's own `agy` profile and sign-in by default
  (`profile: "user"`); `profile: "instance"` gives an instance a private
  profile and sign-in, as every instance had in earlier builds. Only
  `agy --version` runs with the self-updater off.

### Removed: every installation feature

Earlier builds of this unreleased version could install things. All of it is
gone:

- The `acp-registry` driver (`ari/drivers/acp-registry`,
  `ari/meta/acp-registry`), which installed ACP Registry agents. Install the
  agent yourself and run it with the `acp` driver, which runs any ACP agent
  you name with `command` and `args`.
- The wire methods `instance/maintenance.install` and
  `instance/maintenance.update`, and `Instance.maintenance.install` and
  `.update`, from the contract, the wire code, the JSON Schemas and the Rust,
  Python and Go clients. `maintenance.advisory` stays. The `SpawnPurpose`
  value `install` is gone too; a purpose is still any string.
- The `claude` driver's `maintenance.install` and `maintenance.update`, which
  downloaded the Claude Agent SDK, and its `sdkRegistry` config field. Under
  Node the host installs the SDK next to ari; the standalone `ari-driver`
  includes it. The `sdkDirectory` config field, which an earlier build of
  this version added for the standalone `ari-driver`, is gone too.
- `ari/node`'s managed adapter installer (`createAdapterInstaller`,
  `npmRegistryFetch`, install leases, `<cacheDir>/adapters/`), its tar
  extractor (`extractTarball`) and `DEFAULT_HANDSHAKE_TIMEOUT_MS`.

### Effect

- `ari/effect`: Effect services, session events as a `Stream`, tagged call
  errors and generated Effect schemas. `effect@^4` is an optional peer.

### Packaging and release

- The tarball is packed with `scripts/pack.ts`: its `package.json` leaves out
  the repository-only `development` export condition, so every condition a
  consumer's tools resolve names a shipped file.
- CI runs the gate on Node 22, 24 and 26 and on Bun. The release workflow
  publishes with npm trusted publishing and provenance, refuses runtime
  dependencies and attaches `ari-driver` binaries for five platforms to the
  GitHub release, with `THIRD-PARTY-NOTICES.md`, the notice for the Claude
  Agent SDK code they include.
