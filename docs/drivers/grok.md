# Grok driver (`ari/drivers/grok`)

`ari/drivers/grok` runs xAI's Grok Build CLI as an ACP agent. It is the
[ACP base driver](acp.md) with Grok's launch and quirks. `ari/meta/grok`
holds its label, icon, config schema and form hints.

Grok Build's docs name ACP as one way to run it: "Use it interactively,
headlessly in scripts or bots, or through the Agent Client Protocol (ACP) in
other apps" ([Grok Build overview](https://docs.grok.com/build/overview)).

## Launch

Grok takes its permission mode on its command line, and the session's first
thread decides it. The arguments are those of the public client xAI built for
T3 Code (Sources):

| The first thread's `policy.mode` | Launch |
|---|---|
| none | `grok agent stdio` |
| `approval_required` | `grok --permission-mode default agent stdio` |
| `auto` | `grok --permission-mode auto agent stdio` |
| `full_access` | `grok agent --always-approve stdio` |

- `agent stdio` runs Grok without its UI, as an ACP agent on stdio
  (`grok agent --help` of Grok 1.0.70; the ACP registry entry `grok-build`
  1.0.93 launches `agent stdio` too).
- With no mode named, Grok runs in the permission mode the user configured
  for it, and the thread's `effectiveMode` is `{ source: "harness" }`: Grok
  reports no mode.
- `openSession` starts Grok with no mode named, which learns its ACP
  capabilities and opens no session. A first `createThread` or
  `resumeThread` that names a mode restarts Grok in that mode before the
  thread's session exists. A refused policy (below) decides nothing.
- `probe()` runs `grok --version` with `GROK_DISABLE_AUTOUPDATER=1`, so a
  health check never starts Grok's updater; sessions keep the user's update
  setting.
- `grok` gets the environment the host gives it, an inherited
  `XAI_API_KEY` included, minus only what the host's `envPolicy.stripAmbient`
  names. The CLI manifest's terminal fallback is `grok`,
  `grok --resume <id>` and `grok --resume <id> --fork-session` (all in
  `grok --help`), with the same environment.

## Grok's permission modes

Grok 1.0.70's `grok --help` lists `--permission-mode` values `default,
acceptEdits, auto, dontAsk, bypassPermissions, plan`, and `grok agent --help`
lists `--always-approve`. The driver offers what Grok's own client offers:

- `approval_required` launches Grok's `default`: Grok asks, and every
  permission request goes to the host.
- `auto` launches Grok's `auto`: Grok's classifier approves what it can and
  asks only about what it refused. Those requests always go to the host; the
  driver never answers one ("Auto prompts represent classifier refusals and
  must reach the user", in that client).
- `full_access` launches with `--always-approve`; a request Grok still sends
  is answered by the driver with the narrowest accepting option.
- `auto_accept_edits`, `read_only` and the `plan` interaction are refused
  with `unsupported`. That client offers none of them: "grok agent treats
  settings-only acceptEdits as ask; it has no Auto-accept edits launch
  mode".

All three are declared `native` from the session's start, so a host that
checks capabilities can start the first thread in any of them.

**The mode is fixed for the session's Grok process.** One Grok process runs
each ARI session, and its threads share it. After the first thread, a
thread, resume, fork or turn that names another mode, or names one when the
session started with none, is refused with `unsupported`
(`runtimePolicy.switchInSession`), naming the session's mode; a turn returns
`{ status: "unsupported", capability: "runtimePolicy.switchInSession" }`.
The same mode is fine, and so is a policy that names none: such a thread
reports the session's mode with `source: "harness"`. A restarted process
starts with the same arguments. `switchInSession` and
`sessions.switchRuntimeMode` are false. Open another session for another
mode.

**Grok's ACP session modes play no part.** They are not permission modes: a
public client sends `session/set_mode` to Grok to change its reasoning
effort. The driver neither sets nor reads them. Grok's ACP `initialize`
answer (Grok 1.0.70, read without a session) lists among its commands
`always-approve <on|off>` ("Toggle always-approve mode (skip all permission
prompts)"), and none for `default` or `auto`. A later version of this driver
could switch the mode mid-session by restarting Grok and loading its
sessions again, or with that command for `full_access`; this one does not.

## Subagents

Grok runs each subagent in a child ACP session of its own, but announces it
with notifications of its own, not ACP's `subagent_update`, even to a client
that advertises `subagents`. The driver reads them as a live Grok 2.0.9 run
shows them (Sources):

- The `spawn_subagent` call (`_meta["x.ai/tool"].name`; title and input
  `variant` for an older Grok) is a `subagent_spawn` item. Its input's
  `description` and `prompt` are the subagent's `name` and `prompt`. A call
  with `resume_from` gives an existing child more work, and spawns nothing.
- `_x.ai/session_notification` with `subagent_spawned`, on the parent's
  session, names the child (`child_session_id`). The child's frames are
  `session/update`s with that session id, and its first one names the spawn
  call in `_meta.taskCallId`: that links the child to the call. The call's
  result names the child too (`rawOutput.subagent_id`, or `subagent_id:` in
  the text of a background spawn's acknowledgement), so an older Grok that
  sends no `subagent_spawned` still links it. A child's frames that come
  before anything names it wait for that, up to the child scopes' bound.
- `subagent_finished` ends the child, with its status (`completed`, with
  `output` as the summary; `failed`; `cancelled`).
- A child's own `spawn_subagent` call nests its child one level down.

Checked live: Grok 2.0.9 (`grok 2.0.9 (a43f92cc35ed, public 1.0.100)`,
above this driver's tested range), run on 2026-12-08 over ACP v1 with
`subagents` advertised and one prompt that spawned one foreground subagent.
That run gave the spawn call, `subagent_spawned`, the child's frames with
`taskCallId`, `subagent_finished` and the call's `SubagentCompleted` result;
`test/drivers/grok/subagents.suite.ts` replays those frames on the fake
agent. Not checked live: a background spawn's acknowledgement, a failed or
cancelled child, a nested spawn and `resume_from`.

## Config

| Field | Default | Meaning |
|---|---|---|
| `command` | `grok` | The Grok CLI. |
| `maxProtocolVersion`, `forkAcrossDirectories`, `configDependencies` | `1`, `true`, `{}` | As for the [ACP base driver](acp.md#config). |

## Tested versions

Grok Build CLI `>=1.0.70 <1.1.0`: the launch was read from the installed
CLI 1.0.70's `--help` (never run against an account) and the ACP registry
entry `grok-build` 1.0.93. `status()` reports the version `grok --version`
prints, an `untested_version` advisory above that range, and
`driver_unavailable` below it (next section).

## The user's own `grok`, and its minimum

ARI runs the `grok` the user installed, found on `PATH` or at the path the
config names, and never downloads, installs or updates one. The minimum is
Grok Build CLI 1.0.70, the lower bound of the tested range `>=1.0.70 <1.1.0`.
With an older `grok`, `status()` is `unavailable` with `driver_unavailable`
(with `installed: true` and the version found), and `openSession` rejects with
the same error before any agent starts: the only process that runs is `grok
--version`. The error names the version found, the path, the minimum and
Grok's update step:

```text
Grok 1.0.60 (/usr/local/bin/grok) is older than 1.0.70, the oldest version this driver supports. Update the Grok CLI with `grok update`.
```

The update step is Grok's own: "One command updates Grok for both interactive
and headless use: `grok update`" ([Grok Build,
Update](https://docs.x.ai/build/overview#update)). A `grok` above the tested
range still runs, with an `untested_version` advisory. `grok --version` prints
`grok 1.0.70 (f50904eaee6c)` (`test/fixtures/cli-version-output/grok.txt`).

## Resuming conversations ARI did not create

The Grok driver is the ACP base driver with Grok's `agent stdio` launch, so it
resumes the way [the `acp`
driver](acp.md#resuming-conversations-ari-did-not-create) does: it asks the
agent for any session id the host names, with only the host's LaunchContext,
replaces a session the agent reports missing with a fresh one and
`session.replaced`, and returns any other error. It lists no native sessions.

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
| Structured questions | Y | – | The driver does not advertise ACP elicitation |
| Todo list / proposed plan | Y/– | Y/v2 | v2 markdown plans |
| Accepts system / developer context | –/– | agent/first message | `systemPrompt` capability of `session/new` |
| Can generate summaries | Y | – | Neither ACP version's method list has a summary request ([v1 overview](https://agentclientprotocol.com/protocol/v1/overview.md), [v2 overview](https://agentclientprotocol.com/protocol/v2/overview.md)) |
| ID strength (turn / item / request) | weak/weak/weak | none/weak/weak | ACP has no turn id |
| Switch runtime mode mid-session | – | – | The launch fixes the mode for the session's Grok process ([Grok's permission modes](#groks-permission-modes)) |
| Policy enforcement | client-boundary | `native` for `approval_required`, `auto` and `full_access`, from the launch | Grok's `--permission-mode` and `--always-approve` ([Launch](#launch)) |
| Session model | (not in §1.2) | `process_per_session` | One agent process per ARI session, shared by its threads ([acp.md](acp.md#capabilities)) |

## Optional members

As the [ACP base driver](acp.md#optional-members-42): `ext` works, and
`forkThread` rejects `unsupported` unless Grok advertises `session/fork`;
the other 42 members are left out. `test/drivers/grok/rules.suite.ts`
checks all 42.

## Missing CLI

With `grok` not on PATH, `create()` succeeds, `status()` is
`unavailable` with `driver_unavailable` naming `grok`, and `openSession`
rejects with `driver_unavailable`.

## Sources

- Subagents: a live run of Grok 2.0.9 on 2026-12-08 (`grok agent
  --always-approve stdio`, ACP v1, `clientCapabilities.subagents: {}`, one
  prompt asking for one subagent). T3 Code's older Grok provider at commit
  `0d38e65611b545760194b75b701e92c16774b07f`, for the acknowledgement that
  names the child and for `subagent_finished`:
  https://github.com/pingdotgg/t3code/blob/0d38e65611b545760194b75b701e92c16774b07f/packages/provider-grok/src/server/xaiAcpExtension.ts#L839-L905
  (the `task`/`spawn_subagent` call, `Agent ID:` or `subagent_id:` in its
  output, `resume_from`) and
  https://github.com/pingdotgg/t3code/blob/0d38e65611b545760194b75b701e92c16774b07f/packages/provider-grok/src/server/xaiAcpExtension.ts#L483-L518
  (`subagent_finished` with `child_session_id`, `status`, `output` and
  `error`, on `x.ai/session_notification`, `_x.ai/session_notification` and
  `_x.ai/session/update`).

- `grok --help` and `grok agent --help` of Grok Build 1.0.70 (run locally),
  for the launch and the six `--permission-mode` values.
- ACP registry entry `grok-build`: https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json (read 2026-11-23).
- T3 Code's public Grok provider, which xAI built, read for the launch
  arguments per runtime mode, the modes it offers and the probe's updater
  switch only. The probe, at commit `67c442a17e6e5d6c9f768714820cecb5f15d4f9b`:
  https://github.com/pingdotgg/t3code/blob/67c442a17e6e5d6c9f768714820cecb5f15d4f9b/packages/provider-grok/src/server/probeEnvironment.ts.
  The modes, at commit `0d38e65611b545760194b75b701e92c16774b07f`:
  https://github.com/pingdotgg/t3code/blob/0d38e65611b545760194b75b701e92c16774b07f/packages/provider-grok/src/server/acpSupport.ts
  (lines 39–58: `GROK_SUPPORTED_RUNTIME_MODES` and the launch per mode) and
  https://github.com/pingdotgg/t3code/blob/0d38e65611b545760194b75b701e92c16774b07f/packages/provider-grok/src/server/adapter.ts
  (line 102, `supportsRuntimeModeSwitchInSession: false`; lines 260–267, the
  launch mode; lines 430–431, auto prompts reach the user).
- Grok 1.0.70's ACP `initialize` answer, read 2026-11-28 with no session and
  no prompt: `agentCapabilities.loadSession: true`, `sessionCapabilities`
  `list`, `resume` and `close`, and `_meta.availableCommands` with seven
  commands, `always-approve <on|off>` among them and none for `default` or
  `auto` (`test/drivers/grok/SOURCES.md`).
- HAPI, a public client that runs `grok agent stdio`, read 2026-11-28 for how
  it sets Grok's modes only: its guide, https://hapi.run/docs/guide/agents
  ("Grok Build"), and its source at commit
  `88c2c1372274600b5614dfcd2e79aeb1ead7ddc1`:
  https://github.com/tiann/hapi/blob/88c2c1372274600b5614dfcd2e79aeb1ead7ddc1/cli/src/grok/grokRemoteLauncher.ts
  (effort through `setMode`, permission modes through `/auto` and
  `/always-approve off`) and
  https://github.com/tiann/hapi/blob/88c2c1372274600b5614dfcd2e79aeb1ead7ddc1/cli/src/grok/utils/grokBackend.ts
  (the launch).
