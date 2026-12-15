# Google Antigravity driver (`ari/drivers/antigravity`)

`ari/drivers/antigravity` runs the Google Antigravity CLI the user installed
over ACP. It is the [ACP base driver](acp.md) with Antigravity's launch and
quirks. `ari/meta/antigravity` holds its label, icon, config schema and form
hints. ARI never downloads, installs or updates the Antigravity CLI (`agy`).

Google documents `agy acp` for ACP clients: "The agy acp command starts an
Agent Client Protocol (ACP) server, so editors that support ACP … can run the
agent in their own chat panel"
([Agent Client Protocol (ACP)](https://antigravity.google/docs/cli/acp/)).

## Launch

The config's `profile` chooses whose Antigravity profile `agy` uses.

- `profile: "user"`, the default (also when the config names no `profile`):
  `agy acp`, with no other argument and no variable of the driver's. `agy`
  uses the user's own profile, settings, conversations and sign-in, as when
  the user runs it.
- `profile: "instance"`:
  `agy acp --gemini-dir <stateDir>/profile --app-data-dir antigravity-acp`
  with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`. The instance gets a profile of
  its own.

The driver sets no other variable: `agy` 1.5.x reads neither
`AGY_ACP_FORCE_FILE_STORAGE` nor `GEMINI_HOME`, which earlier releases of this
driver set. Only the version command, `agy --version`, runs with
`AGY_CLI_DISABLE_AUTO_UPDATE=true`, the switch of the CLI's self-updater (next
section).

## Quirks

- **`agy`'s modes.** `agy` 1.5 offers four modes, both as its `mode`
  option and as v1 session modes, which the recordings in
  `test/drivers/antigravity/recordings/` show with `agy`'s own
  descriptions. The driver maps them: `default` ("Ask before edits and
  commands, per your permission settings") to `approval_required`,
  `accept-edits` ("Approve file edits in the workspace without asking") to
  `auto_accept_edits`, `auto` ("Approve edits and safe commands; ask before
  irreversible actions") to `auto`, and `plan` ("Plan carefully before
  executing a task") to the `plan` interaction. Another id keeps `agy`'s
  name.
  - A host's mode puts `agy` in the matching one through its `mode` option
    (`session/set_config_option`; ACP says a client uses the option over
    session modes) before the next prompt, on create, resume and fork and on
    a turn whose `policy` names a mode or the `plan` interaction, as the
    [ACP base driver](acp.md#runtime-modes-the-agents-own-or-the-client-boundary)
    does. Nothing is sent while `agy` is in that mode already, so
    `approval_required`, `agy`'s `default`, sends nothing: the six live
    recordings, all `approval_required`, replay unchanged.
  - `agy` has no mode that acts without asking, so the driver runs a host's
    `full_access` at the client boundary: it holds `agy` in `default`
    (setting it when `agy` is in another mode) and answers each permission
    request itself with the narrowest accepting option. A turn can switch a
    thread into `full_access` and out of it again, and the thread reports
    `full_access` with `source: "host"`. `read_only` is none of `agy`'s
    modes and is refused with `unsupported`, naming the four.
  - The four, and `full_access` at the client boundary, are declared from
    the session's start, so a host that checks capabilities can start the
    first thread in any of them; the plan interaction too.
  - `default` asks only as `agy`'s own `toolPermission` setting says (its
    description: "per your permission settings"), so a user's
    `always-proceed` there keeps `agy` from asking even in `default`; the
    driver cannot change that setting.
  - A policy without `mode` leaves `agy`'s mode alone, and the thread's
    `effectiveMode` reports it, mapped.
- **The user's own profile, by default.** With `profile: "user"` the driver
  adds nothing to `agy acp`, so `agy` finds everything where it always does:
  `--gemini-dir` defaults to `.gemini` in the home directory and
  `--app-data-dir` to `antigravity-cli` (`agy acp --help`). It reads the
  user's settings, rules, skills and MCP servers from `~/.gemini/`
  (Antigravity's docs, "Customization discovery" and "Settings"), keeps its
  conversations there, and finds the user's Google sign-in where it keeps it:
  in the OS keyring (Apple Keychain, the Secret Service on Linux, Windows
  Credential Manager), service `gemini` and account `antigravity`, or in
  `~/.gemini/antigravity-cli/antigravity-oauth-token` when the keyring is
  bypassed or unreachable ("Local silent keyring sign-in" on Antigravity's
  "Authenticate" page; [How Antigravity finds the
  sign-in](../recordings.md#how-antigravity-finds-the-sign-in)). Every
  instance with `profile: "user"` shares that one Google account, its quota
  and its conversations, with each other and with the user's own `agy`; a
  token one of them refreshes is the one all of them use next.
  `test/drivers/antigravity/antigravity.suite.ts` runs two such instances
  against a fake `agy`, on a desktop whose keyring holds the user's sign-in
  and on a machine without a keyring, and shows both use the user's one
  sign-in and the second finds the first one's refresh.
- **A profile per instance, on request.** With `profile: "instance"` the
  instance's sign-in, settings and session files live in its own
  `<stateDir>/profile` (mode 0700, created when a session opens, never by a
  probe), so two such instances never share a Google account. The profile
  flags and `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` always go together: `agy`
  1.5.x keeps a Google sign-in in the OS keyring's one entry, service
  `gemini` and account `antigravity`, whatever `--gemini-dir` and
  `--app-data-dir` say, so with the flags alone every `agy` on the machine
  would share it, the user's own included. With
  `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` set it keeps the sign-in in its file
  storage instead, `<stateDir>/profile/antigravity-acp/antigravity-oauth-token`,
  and logs "Using file-based token storage because
  AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set". It neither reads nor changes the
  keyring's entry then. `test/drivers/antigravity/antigravity.suite.ts` runs
  two such instances against a fake `agy` that keeps its sign-in where 1.5.16
  does, on a machine whose keyring holds one, and shows each finds and
  refreshes only its own profile's.
- **Signing in.** The driver signs in for no instance; `agy` says when it
  needs a sign-in, and an ACP `-32000` reaches the host as `auth_required`
  with `agy`'s own message ([acp.md](acp.md#optional-members-42)). Use the
  executable the instance configures; `--login` is "Log in with Google
  interactively, then exit (ACP terminal auth)" (`agy acp --help`).
  - `profile: "user"`: an instance is signed in when the user's own `agy` is.
    Otherwise sign that in once with `agy acp --login`, with no other flag or
    variable, so `agy` keeps the sign-in where it chooses, as for the user's
    own runs.
  - `profile: "instance"`: a new instance has no sign-in of its own, also when
    the user's own `agy` is signed in. Sign it in once with
    `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1 agy acp --login --gemini-dir <stateDir>/profile --app-data-dir antigravity-acp`.
    Existing instances with a working profile credential do not need to sign
    in again. On Linux, `agy` can also use the profile file when the keyring
    is unreachable.
- **The self-updater runs as `agy` decides.** `status()` and `openSession`
  run `agy --version` with `AGY_CLI_DISABLE_AUTO_UPDATE=true`, so a status
  check never updates the binary it checks. `agy acp` gets no such switch
  from the driver, in either profile.
- **The environment passes through.** `agy` gets the environment the host
  gives it, Google credentials such as `GEMINI_API_KEY` and
  `GOOGLE_APPLICATION_CREDENTIALS` included, as it would in the user's shell.
  A host that wants a variable kept from the agent lists it in
  `process.envPolicy.stripAmbient`. A session starts under any policy, one
  that strips nothing included. The driver adds only
  `AGY_CLI_FORCE_FILE_TOKEN_STORAGE`, with `profile: "instance"`, and
  `AGY_CLI_DISABLE_AUTO_UPDATE`, to `agy --version`.
- **Fixed-choice prompts.** `requests.allowCustomAnswer` is false; a
  `custom` answer rejects with `unsupported`.
- **Commands in `CommandLine`.** `agy`'s shell tool, `run_command`, asks
  permission with the command in `rawInput.CommandLine` and the directory
  in `rawInput.Cwd`; the host gets them as the request's `command` and `cwd`
  ([Command permissions](#command-permissions)).
- **No conversation rollback.** Antigravity can checkpoint the workspace but
  cannot roll back its conversation. `rollbackThread` is present and rejects
  with `unsupported{threads.rollback}` before it reads or writes any file,
  calls the host or sends a frame (`test/drivers/antigravity/antigravity.suite.ts`
  watches all three). `checkpointing.workspace` stays false: the driver
  exposes no checkpoint extension.

## HTTP MCP servers

`agy` takes the host's HTTP MCP servers although its v1 `initialize` does
not say so. ACP v1 reads an answer without `mcpCapabilities` as stdio only,
and `agy` 1.5.x sends no `mcpCapabilities` at all (the committed recordings,
1.5.17; a live run of 1.5.24). ARI 0.3.2 therefore refused an HTTP server
before `session/new`, and a chat that gave one never started.

The driver makes one exception, in its `adjustCapabilities`: when a v1
`initialize` answer has no `mcpCapabilities` field, `mcp.acceptsHostServers`
is `["stdio", "http"]`. The server then reaches `session/new` and a native
`session/resume` (the same check guards both) with its name, URL and
headers as the host gave them. Nothing else changes:

- an `agy` that sends `mcpCapabilities` is taken at its word, so
  `http: false` stays refused;
- SSE is never added, and ACP v2 uses only the `session.mcp` it advertises;
- the generic ACP driver and every other flavor keep ACP's reading, stdio
  only.

The driver still talks to the user's own unmodified `agy acp` over ACP,
which Google documents for ACP clients
([Agent Client Protocol (ACP)](https://antigravity.google/docs/cli/acp/)).
`mcpServers` on `session/new` is ACP's own way to give an agent MCP servers.
The driver writes no setting. ARI holds the server's definition in memory
for the thread, does not persist it, and logs no header.

Evidence:

- A live run, 2026-12-14, of the unmodified `agy acp` 1.5.24 on the user's
  normal profile, in a temporary empty directory, with one HTTP MCP stub on
  the loopback address. The v1 `initialize` answer had no
  `mcpCapabilities`, and `session/new` with the stub succeeded. The stub got
  `initialize`, `notifications/initialized` and `tools/list`, each with the
  synthetic `Authorization` header it was given. No prompt was sent to a
  model.
- `test/drivers/antigravity/http-mcp.test.ts` replays that handshake with
  the fake agent (`--mcp-capabilities absent`) and checks each case above.
- For reference only, T3 Code accepts the same servers from `agy` 1.5.22:
  "agy 1.5.22 advertises no mcpCapabilities but accepts the user's HTTP MCP
  servers" (`acceptsUnadvertisedHttpMcp: true`,
  https://github.com/pingdotgg/t3code/blob/be97dbc73dc463b45ebbf2db21160be5468c766a/apps/server/src/provider/acp/AntigravityAcpSupport.ts#L150-L151).

## Command permissions

`agy` asks before it runs a shell command, with an ACP v1
`session/request_permission`. It first opens the call with a `tool_call`
frame, then asks about it. Both name `agy`'s own shell tool:
`kind: "execute"`, `name: "run_command"`, and a `rawInput` that holds the
whole command in `CommandLine` and, when `agy` names one, the directory in
`Cwd`. `rawInput.command`, where ACP agents usually put a command, is not
there. The committed live recordings of `agy` 1.5.17 (`approval_allowed`
and `approval_denied` in `test/drivers/antigravity/recordings/`) show this,
with no `Cwd`. Through 0.3.3 such a request reached the host with no
`command`, so a host that needs a command to approve one refused it without
asking the user.

The driver reads that call itself (`readAntigravityPermissionCommand`,
given to the ACP base driver as its `permissionCommand` reader). The session
keeps, for each call id in a turn, every distinct ACP `name` and `kind` its
frames sent and whether any frame carried the MCP mark: the opening
`tool_call`, each update, and a second `tool_call` that reuses the id. That
record grows only when a frame sends a name or kind not seen before, never
with the number of frames, and a flavor without a permission reader keeps
none. An opening frame that leaves out `name` or
`kind` counts as one that names no tool or kind, since it is the whole call,
not a patch. One rule then covers those frames and the permission request
together:

1. **An MCP tool.** An MCP mark (`_meta.is_mcp_tool_call`) on any of them,
   and no `CommandLine` key in the request's `rawInput`: the ACP base
   driver reads `rawInput.command`, as for any agent.
2. **`agy`'s shell tool.** Otherwise, `run_command` named by any of them:
   the driver alone reads the call, and the base never reads its
   `rawInput.command`.
3. **Anything else.** The ACP base driver reads `rawInput.command`, as
   before, whatever else the input holds: a `CommandLine` field does not
   make another tool `agy`'s shell tool.

Under rule 2, when the request names `run_command` with kind `execute`,
every name seen is `run_command`, every kind seen is `execute`, no MCP mark
was seen, and the input is well formed:

- `subject.command` is `[CommandLine]`: the whole command as one string,
  exactly as `agy` sent it, never split, trimmed or quoted again;
- `subject.cwd` is `Cwd` exactly as sent, or the thread's directory when
  `rawInput` has no `Cwd`;
- `subject.tool` keeps the call's title and its whole `rawInput`, unchanged;
- the request's kind, options and answers are as before: the host's
  allow-once and decline reach `agy` as its own `allow` and `deny`, and
  under `full_access` the driver still answers with the narrowest accepting
  option.

Otherwise the request goes out with no `command`, so a host that needs one
refuses. That covers:

- frames or a request that disagree on the name, the kind or the MCP mark,
  or leave one out, such as a partial request for a known `run_command`, a
  later update that renames the call or marks it MCP, or a call id opened
  again as an MCP tool;
- a `rawInput` that is not an object, or a `CommandLine` that is missing,
  not a string, empty, only whitespace or holds a NUL byte;
- a `command` beside `CommandLine`, so two fields name a command;
- a `Cwd` that is not an absolute path (`path.isAbsolute` on the machine
  where `agy` runs), such as an empty, padded or relative string, a number
  or `null`, or one that holds a NUL byte. No process runs a command line,
  and no file system opens a path, with a NUL byte in it.

`agy` 1.5 speaks ACP v1. Over ACP v2, a `command` permission subject that
names a call the driver reads as `agy`'s (rule 2) gives no command either,
whatever the subject holds: the driver reads that call alone, the subject
has no `rawInput` of its own, and the subject and `CommandLine` would both
name a command. Under `full_access` such a request reaches the host with
`fullAccessOverride: "provider_check"` instead of the driver's own answer.
A subject with no call, or one that names any other call, gets the ACP base
driver's reading of a command subject
([acp.md](acp.md#how-acp-maps-onto-ari), "Requests").

The title and `toolSummary` never become a command: they describe the call,
and `run_command` runs `CommandLine`. Only the permission request's own
`rawInput` holds the command; the other frames only have to agree on what
the call is. The generic `acp` driver and the other flavors have no such
reader, so nothing changes for them.

The driver still talks to the user's own unmodified `agy acp` over ACP
([Agent Client Protocol (ACP)](https://antigravity.google/docs/cli/acp/)),
and reads only `kind`, `name`, `rawInput` and `_meta`, fields of ACP's own
`ToolCallUpdate`. It changes no approval rule, mode, setting or credential.

Evidence: `test/drivers/antigravity/live-recordings.test.ts` replays both
recordings and checks each request's subject, and
`test/drivers/antigravity/command-permissions.test.ts` checks `Cwd`, each
refusal above (each disagreement either way round, partial requests for a
known `run_command`, later updates and a reused call id), MCP tools, other
tools and the generic `acp` driver against the fake agent.
`test/drivers/acp/command-subjects.test.ts` checks v2 command subjects,
`agy`'s `run_command` among them.

## Tool identity

Tool items follow the [ACP base driver](acp.md) ("Tool identity"). The
live captures show `agy`'s shell call with `name: "run_command"` and the
command line as its `title`, so its item's `tool.name` is `run_command`,
not the command. Google's ACP page for `agy`
([ACP server (agy acp)](https://antigravity.google/docs/cli/acp/), read
2026-12-14) defines no tool call field beyond ACP's, so none names an MCP
server and no item has `tool.server`. Whatever an MCP call's `rawInput`
holds stays in `tool.input` as sent; the driver reads no server from it, nor
from the MCP mark `_meta.is_mcp_tool_call`, which is a flag.
`test/drivers/antigravity/live-recordings.test.ts` checks the captured
call's item.

## Config

| Field | Default | Meaning |
|---|---|---|
| `command` | `agy` | The user's Antigravity CLI: a name found on `PATH`, or a path. |
| `profile` | `user` | Whose Antigravity profile `agy` uses: `user`, the user's own sign-in, settings and conversations; or `instance`, a profile private to the instance, `<stateDir>/profile`, with a sign-in of its own ([Launch](#launch)). A config without it gets `user`; `create()` refuses any other value with a `validation` error. |
| `maxProtocolVersion`, `forkAcrossDirectories`, `configDependencies` | `1`, `true`, `{}` | As for the [ACP base driver](acp.md#config): a fork into another directory asks `agy`, which may refuse it. |

There is no managed install. An earlier version could install `agy` itself
(`installation: "managed"`, with `releaseManifestUrl` and `version`); those
settings are gone, and `create()` refuses a config that still names one of
them with a `validation` error that names them and says how to install `agy`:

```text
ARI no longer downloads, installs or updates the Antigravity CLI (agy), so the config may not name installation. Remove it; the driver runs the agy on PATH, or the one `command` names. Install the Antigravity CLI yourself: `curl -fsSL https://antigravity.google/cli/install.sh | bash` on macOS and Linux, or `irm https://antigravity.google/cli/install.ps1 | iex` in Windows PowerShell.
```

The install commands are Google's own
([Antigravity CLI README, Installation](https://github.com/google-antigravity/antigravity-cli#installation)).

## Tested versions

The Antigravity CLI `>=1.5.0 <1.6.0` (`agy acp` 1.5.x; the ACP registry
lists `antigravity-acp` 1.5.2). `status()` reports the version, an
`untested_version` advisory above that range, and `driver_unavailable` below
it (next section).

## The user's own `agy`, and its minimum

ARI runs the `agy` the user installed, found on `PATH` or at the path the
config names, and never downloads, installs or updates one. The minimum is the
Antigravity CLI 1.5.0, the lower bound of the tested range `>=1.5.0 <1.6.0`.
With an older `agy`, `status()` is `unavailable` with `driver_unavailable`
(with `installed: true` and the version found), and `openSession` rejects with
the same error before any agent starts: the only process that runs is `agy
--version`. The error names the version found, the path, the minimum and
Antigravity's update step:

```text
Google Antigravity 1.4.9 (/usr/local/bin/agy) is older than 1.5.0, the oldest version this driver supports. Update the Antigravity CLI with `agy update`.
```

The update step is Antigravity's own: "update your CLI binary to the latest
version using `agy update`" ([Antigravity CLI, Changelog
command](https://antigravity.google/docs/cli/commands/changelog/)); `agy
--help` 1.5.17 lists `update Update CLI`. An `agy` above the tested range
still runs, with an `untested_version` advisory. `agy --version` prints the
bare version, such as `1.5.17` (`test/fixtures/cli-version-output/agy.txt`).

## Resuming conversations ARI did not create

The Antigravity driver is the ACP base driver with the `agy acp` launch, so it
resumes the way [the `acp`
driver](acp.md#resuming-conversations-ari-did-not-create) does: it asks the
agent for any session id the host names, with only the host's LaunchContext,
and replaces a session only when the agent reports it missing
(`resource_not_found`), with a fresh one and `session.replaced`; any other
error goes to the caller. It lists no native sessions. What `agy` finds follows the
profile:

- `profile: "user"`: `agy` looks in the user's own profile, so it resumes a
  session the user's own `agy` keeps there, or one another such instance
  started.
- `profile: "instance"`: the instance's profile directory holds only that
  instance's session files, so a session the user's own `agy` or another
  instance keeps is not found there and is replaced.

`test/drivers/antigravity/antigravity.suite.ts` resumes one session in both
profiles. Every instance's `continuationKey` is `antigravity:<command>`, in
both profiles, as before.

## Subagents

`agy` starts its own subagents with two tools. `invoke_subagent` starts one
subagent with a role and a prompt, `{ Role, Prompt }`, or a batch,
`{ Subagents: [{ Role, Prompt }, ...] }`. `swarm` with `action: "add"` adds
swarm workers: one per entry of `tasks`, at least `n`, named `<name>-<k>`
when there are several, each told the `brief` and its task. Over ACP `agy`
sends nothing of a subagent's own: no frame of its messages, reasoning or
tools.

What the driver shows, and why:

- **Each confirmed launch, as a subagent under its call.** A launch counts
  once its call completes. A call still waiting for approval, or one that
  failed or was declined, launched nothing the driver can show. A call that
  launched several subagents or workers (a fan-out) has one record for
  each, all with that call as their `parentItemId`. A record has the role
  or worker name as `name` and the prompt (the brief, a blank line, then
  the task) as `prompt`.
- **No child ids, except a worker's conversation.** `agy` reports no id for
  a subagent, so a record's native reference is its place among the call's
  launches. When a `swarm` `add` call's output names the one worker's
  conversation (`rawOutput.conversation_id`), that is the record's native
  id. The driver does not offer it as a thread, because it never checked
  that the conversation can be opened as one (`exposesThreadIds: false`).
- **Settled with its launch.** `agy` 1.5.24 completes the launch call at
  once, with no output, and runs the subagents detached: their replies
  reach the parent later, in the parent's own words. Nothing on ACP names
  the subagent again or says it ended. So each record settles when its
  launch call completes, `completed` with the outcome summary "Launched;
  Antigravity runs it in the background and doesn't report when it ends."
  That `completed` is the launch's, not the subagent's own end, which no
  frame reports; without it, the record would read `running` for good.
  `subagents.lifecycle` is `false`, because the record does not follow the
  subagent's life. The call's own item keeps whatever result the call had.
- **Not launches.** Other `swarm` actions (status, messages to workers,
  stopping one) and an MCP tool that shares a name (`_meta.is_mcp_tool_call`)
  start no subagent.
- **No transcript.** `agy` writes each subagent's conversation to its own
  files. Reading those files is out of scope for now, so a subagent has no
  items of its own.
- **No ACP child sessions.** The ACP base driver advertises
  `clientCapabilities.subagents` in a v1 `initialize`, so a v1 agent exposes
  its child sessions ([acp.md](acp.md#how-acp-maps-onto-ari)). This driver
  does not (`advertiseSubagents: false`): its live `agy` 1.5.17 recordings
  (`test/drivers/antigravity/recordings/`) pin the handshake without it, and
  replay fails on any other frame. Nobody has recorded what `agy` sends a
  client that advertises `subagents`. To turn it on, remove
  `advertiseSubagents: false` from `src/drivers/antigravity/index.ts`, record
  the six scenarios again (`docs/recordings.md`, "How to refresh"), and
  review what `agy` sends. The driver still places any `subagent_update`
  that `agy` sends.

Verified live with `agy` 1.5.24 on macOS, 2026-12-08 (the user's own
profile, a scratch Git repository): one prompt made two `invoke_subagent`
calls (`name`, `kind: "other"`, `title: "Run invoke_subagent"`,
`rawInput` `{ Prompt, Role, TypeName }`, `in_progress` then `completed`
with no output), and another made one `swarm` call with `action: "add"`,
`name: "worker"` and two `tasks`, whose workers `agy` called `worker-1`
and `worker-2`. That call also completed at once, with no output. The batch
form and `conversation_id` did not appear live; they come from the client
named in Sources, so they are tested with fixtures only
(`test/drivers/antigravity/subagents.suite.ts`).

## Capabilities

The proposal's §1.2 has no column for this provider (its Grok column was
unreadable, and Antigravity, fx, Kiro and registry agents were not
extracted), so the nearest column, the ACP base, is compared. This driver
declares what the ACP base driver declares ([acp.md](acp.md#capabilities)),
with the differences in the last rows.

| Capability | §1.2 ACP base | This driver | Source for the difference |
|---|---|---|---|
| Switch model mid-session | – | agent | ACP has no model method; `session/set_config_option` changes an option in the `model` category. Declared while the agent offers one, with `capabilities.updated` on a change ([acp.md](acp.md#capabilities)) |
| Roll back thread | Y | – | ACP defines no rollback method |
| Fork thread / fork from a turn | –/– | agent/– | Draft `session/fork`, declared when the agent advertises it |
| Steer by interrupt + restart | Y | – | ACP has no method that changes a running prompt: cancel with `session/cancel`, then a new `session/prompt` ([v1 prompt turn, "Cancellation"](https://agentclientprotocol.com/protocol/v1/prompt-turn.md#cancellation)); the host does that through `planFallback` |
| Queued messages / interrupt | Y/Y | –/Y | ACP has no native queue; the host queues |
| MCP tools | – | Y | `session/new` takes `mcpServers` |
| Host MCP transports | (not in §1.2) | stdio; http when advertised, or when a v1 `initialize` has no `mcpCapabilities` | `agy` 1.5.x advertises none but takes HTTP servers ([HTTP MCP servers](#http-mcp-servers)) |
| Structured questions | Y | – | The driver does not advertise ACP elicitation |
| Todo list / proposed plan | Y/– | Y/v2 | v2 markdown plans |
| Accepts system / developer context | –/– | agent/first message | `systemPrompt` capability of `session/new` |
| Can generate summaries | Y | – | Neither ACP version's method list has a summary request ([v1 overview](https://agentclientprotocol.com/protocol/v1/overview.md), [v2 overview](https://agentclientprotocol.com/protocol/v2/overview.md)) |
| ID strength (turn / item / request) | weak/weak/weak | none/weak/weak | ACP has no turn id |
| Switch runtime mode mid-session | – | agent | Declared once a thread shows `agy`'s modes ([Quirks](#quirks)) |
| Policy enforcement | client-boundary | `native` for `agy`'s modes (`approval_required`, `auto_accept_edits`, `auto`, the `plan` interaction); `client_boundary` for `full_access`, with `agy` held in `default` | `agy`'s `mode` option ([Quirks](#quirks)) |
| Session model | (not in §1.2) | `process_per_session` | One agent process per ARI session, shared by its threads ([acp.md](acp.md#capabilities)) |
| Roll back thread | Y | present, rejects `unsupported` | Antigravity cannot roll back its conversation |
| Custom answers to prompts | (not in §1.2) | – | Antigravity's permission prompts take fixed choices |
| Subagents / lifecycle | –/– | Y/– | Launches only, each record settled with its launch: `invoke_subagent` and a swarm `add` ([Subagents](#subagents)) |

## Optional members

As the [ACP base driver](acp.md#optional-members-42), except that
`rollbackThread` is present and rejects `unsupported`. The instance has no
`maintenance` member (no `maintenance.advisory`): ARI never installs or
updates `agy`, so over `ari/wire` its `InstanceDescriptor.members` lists no
`maintenance` member.
`test/drivers/antigravity/rules.suite.ts` checks all 42, and
`test/standalone/user-installed-cli.e2e.ts` checks the standalone
`ari-driver`.

## Missing CLI

With `agy` not on PATH, `create()` succeeds, `status()` is `unavailable`
with `driver_unavailable` naming `agy`, and `openSession` rejects with
`driver_unavailable`.

## Terms of service

ARI runs the user's own, unmodified `agy acp`, the way Google's ACP page
shows it ("Any ACP client can launch Antigravity CLI",
https://antigravity.google/docs/ide/extensions/acp). It never runs headless
`agy -p`, and never reads, copies or proxies `agy`'s sign-in token. On a
consumer plan, a host must not automate account rotation
([FAQ](https://antigravity.google/docs/faq);
[Terms](https://antigravity.google/terms), §6).

## Sources

- ACP registry entry `antigravity-acp` 1.5.2 (https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json),
  and Antigravity's docs link there: https://antigravity.google/docs/ide/extensions.
- T3 Code's public Antigravity code, read for the launch arguments, the
  environment it strips and sets, and the rollback rule only, at commit
  `67c442a17e6e5d6c9f768714820cecb5f15d4f9b`:
  https://github.com/pingdotgg/t3code/blob/67c442a17e6e5d6c9f768714820cecb5f15d4f9b/apps/server/src/provider/antigravityAuthSupport.ts and
  https://github.com/pingdotgg/t3code/blob/be6ff17f5171c8a55969ec74af46ff1d86666c3a/docs/internals/providers.md (cited by the proposal §1.3).
- `agy`'s subagent launches: a live run of `agy` 1.5.24, 2026-12-08
  ([Subagents](#subagents)); and, for the batch form, the swarm `add`
  arguments (`name`, `brief`, `tasks`, `n`), `rawOutput.conversation_id`
  and the `is_mcp_tool_call` mark, T3 Code's Antigravity code at commit
  `bb6bb947bfc2c2f33641594666f116bde3c4a83d`:
  https://github.com/pingdotgg/t3code/blob/bb6bb947bfc2c2f33641594666f116bde3c4a83d/apps/server/src/provider/acp/AntigravityProtocol.ts#L1079-L1114 and
  https://github.com/pingdotgg/t3code/blob/bb6bb947bfc2c2f33641594666f116bde3c4a83d/apps/server/src/provider/acp/AntigravityChildWork.ts#L52-L141.
  That client keeps a launch's record running and reads the subagents'
  transcripts from `agy`'s files; this driver reads no files, so it
  settles the record with the launch instead.
- `agy`'s modes: their ids and descriptions from the committed live
  recordings (`agy` 1.5.17); that `default` asks only as `agy`'s own
  `toolPermission` setting says, from HAPI's guide to the agents it runs
  (https://hapi.run/docs/guide/agents, "Antigravity", read 2026-11-28).
- Google's Antigravity CLI README, for the install commands:
  https://github.com/google-antigravity/antigravity-cli#installation; and
  the Antigravity CLI docs, for the update step:
  https://antigravity.google/docs/cli/commands/changelog/.
- Where `agy` 1.5.x keeps the sign-in, read 2026-11-25:
  - Antigravity CLI issue https://github.com/google-antigravity/antigravity-cli/issues/1610
    (open): 1.5.10 and 1.5.11 keep the Google sign-in in one keyring entry
    whatever `--gemini-dir` and `--app-data-dir` say, and ignore
    `AGY_ACP_FORCE_FILE_STORAGE`.
  - T3 Code issue https://github.com/pingdotgg/t3code/issues/41973, with the
    1.5.16 log line "Using file-based token storage because
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE is set" and the profile's
    `antigravity-acp/antigravity-oauth-token` (mode 0600) it then writes; and
    the pull requests https://github.com/pingdotgg/t3code/pull/41982 and
    https://github.com/pingdotgg/t3code/pull/42633, checked against 1.5.16
    with a live macOS Keychain: with the variable, a profile's own token
    file is used and the Keychain is not read; `acp --login` logs the file
    storage. The 1.5.16 entry of the CLI's changelog
    (https://github.com/google-antigravity/antigravity-cli/blob/main/CHANGELOG.md)
    and the same issue show that 1.5.16 on macOS no longer keeps the sign-in
    in a file only because `SSH_CONNECTION` is set, so that variable is no
    way to isolate a profile.
  - The `agy` 1.5.15 and 1.5.17 binaries hold `AGY_CLI_FORCE_FILE_TOKEN_STORAGE`
    and the log text "Using file-based token storage because %s is set", and
    hold neither `AGY_ACP_FORCE_FILE_STORAGE` nor `GEMINI_HOME` (read with
    `strings`).
  - `agy acp --help` of 1.5.17: `--gemini-dir`, `--app-data-dir` and `--login`,
    and the defaults `profile: "user"` relies on: `--gemini-dir` defaults to
    `.gemini` in the home directory and `--app-data-dir` to `antigravity-cli`.
  - Antigravity's "Authenticate" page (https://antigravity.google/docs/install),
    "Local silent keyring sign-in": "When launching `agy` on your local
    machine, the CLI attempts to access your operating system's native secure
    keyring".
- Antigravity's docs "Customization discovery"
  (https://antigravity.google/docs/customization-discovery) and "Settings"
  (https://antigravity.google/docs/settings), read 2026-11-25, for the
  user's setup under `~/.gemini/`.
