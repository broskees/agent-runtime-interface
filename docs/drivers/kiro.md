# Kiro driver (`ari/drivers/kiro`)

`ari/drivers/kiro` runs Kiro CLI's V3 agent harness over ACP. It is the
[ACP base driver](acp.md) with Kiro's launch and quirks. `ari/meta/kiro`
holds its label, icon, config schema and form hints.

Kiro documents `kiro-cli acp` for ACP clients: "Start Kiro CLI as an Agent
Client Protocol server for an editor or other ACP client"
([Kiro CLI commands, `kiro-cli acp`](https://kiro.dev/docs/reference/cli-commands/#kiro-cli-acp)).

## Launch

`kiro-cli acp --agent-engine=v3 --auth-method=cli`

- `kiro-cli acp` serves ACP on stdio; `--agent-engine=v3` picks the V3
  harness whatever `acp.agentEngine` the user set, because older harnesses
  have another ACP surface (Kiro CLI docs, "Choose the agent harness").
- `--auth-method=cli` keeps access tokens inside Kiro. Sign in with
  `kiro-cli login`.
- Kiro advertises `loadSession`, so stored sessions come back through
  `session/load` (the driver suppresses the replayed history).
- `kiro-cli` gets the host's environment and the instance's `environment`,
  credentials included, minus only what the host's `envPolicy.stripAmbient`
  names (see the [ACP base driver](acp.md)).

## Quirk: autopilot is Kiro's mode switch

Kiro's `autopilot` session option, a select of `on` and `off`, decides
whether Kiro acts without asking. It is Kiro's mode switch for the
[ACP driver's runtime modes](acp.md#runtime-modes-the-agents-own-or-the-client-boundary):
`off` is `approval_required` and `on` is `full_access`. Kiro's session
modes and its `mode`-category option are something else, its agents
(`/agent` "Change[s] the advertised mode", Kiro's V3 migration guide), so
the driver neither sets nor reads them as permission modes and leaves the
agent as the user chose it.

- A host's `approval_required` or `full_access` sets `autopilot` with
  `session/set_config_option` before the next prompt, on create, resume and
  fork and on a turn whose `policy` names a mode; nothing is sent while
  `autopilot` has that value already (`test/drivers/kiro/kiro.suite.ts`).
  A host's `policy.mode` wins over a `config` value for `autopilot`.
- Any other mode, such as `auto`, is refused with `unsupported`, naming
  `on, off`: Kiro has no such mode, and the driver does not claim one.
- From the session's start, `runtimePolicy` declares `approval_required`
  and `full_access` `native` and the others off, with `switchInSession`, so
  a host that checks capabilities can start the first thread in either. A
  first thread whose Kiro offers no `autopilot` returns the session to the
  client-boundary declaration.
- A policy without `mode` leaves `autopilot` as the user set it. The
  thread's `effectiveMode` maps the option's current value through the same
  rule, with `source: "harness"`; each change of the option updates it.
  While Kiro offers no `autopilot` option the mode is unknown, and a host's
  mode is enforced at the client boundary only.

An earlier build set `autopilot` as a boolean in the `mode` category. Live
Kiro 2.32.0 transcripts that a public Kiro client recorded show a select of
`on` and `off` with no category, and that client sets it to `"off"` or
`"on"`; the driver and its fake now follow them. No transcript of a Kiro in
the tested range (3.x) was available, and the driver has never run against a
signed-in Kiro.

## Subagents

Kiro runs a subagent (a subtask) inside its parent's ACP session, not in a
child session of its own, so ACP's `subagent_update` plays no part. The
driver reads it the way a public Kiro client does (Sources):

- The spawn call carries `_meta.kiro` with `kind: "agent-subtask"` and the
  subtask's `agentSubtaskId`; its input has the subagent's `name` and
  `prompt`. The call is a `subagent_spawn` item, and the subagent's record
  points to it, with that `name` and `prompt`.
- Each frame of the subtask carries the same `_meta.kiro.agentSubtaskId`,
  with another kind or none. The driver routes such a frame to the subtask
  before the parent's own updates see it, so two subtasks that stream at once
  keep their own messages and never end or join the parent's. A frame that
  comes before its spawn call waits for it (`docs/subagents.md`).
- The subtask ends with its spawn call: `completed` completes it, with the
  call's result as its summary, and `failed` fails it. At the latest it ends
  with its turn.
- Not known: whether a subtask can spawn one of its own. A spawn call that
  carries a subtask id is placed in the parent's transcript.

Unverified against a real Kiro: the tests (`test/drivers/kiro/subagents.suite.ts`)
use the fake agent with frames in the shape that client reads.

## Config

| Field | Default | Meaning |
|---|---|---|
| `command` | `kiro-cli` | The Kiro CLI. |
| `maxProtocolVersion`, `forkAcrossDirectories`, `configDependencies` | `1`, `true`, `{}` | As for the [ACP base driver](acp.md#config). |

## Tested versions

Kiro CLI `>=3.0.0 <4.0.0` (the ACP registry lists Kiro CLI 3.0.0 with this
launch; V3 settles turns from the `session/prompt` response, which is ACP
v1). `status()` reports the version `kiro-cli --version` prints, an
`untested_version` advisory above that range, and `driver_unavailable` below
it (next section).

## The user's own `kiro-cli`, and its minimum

ARI runs the `kiro-cli` the user installed, found on `PATH` or at the path the
config names, and never downloads, installs or updates one. The minimum is
Kiro CLI 3.0.0, the lower bound of the tested range `>=3.0.0 <4.0.0`. With an
older `kiro-cli`, `status()` is `unavailable` with `driver_unavailable` (with
`installed: true` and the version found), and `openSession` rejects with the
same error before any agent starts: the only process that runs is `kiro-cli
--version`. The error names the version found, the path, the minimum and
Kiro's update step:

```text
Kiro 2.40.1 (/usr/local/bin/kiro-cli) is older than 3.0.0, the oldest version this driver supports. Update Kiro CLI with `kiro-cli update`.
```

The update step is Kiro's own. Kiro documents `kiro-cli update` as "Update
Kiro CLI to the latest version"; for a Kiro CLI a package manager installed,
it prints how to update with that package manager
([Kiro CLI commands, `kiro-cli update`](https://kiro.dev/docs/reference/cli-commands/#kiro-cli-update)). A
`kiro-cli` above the tested range still runs, with an `untested_version`
advisory. `kiro-cli --version` prints `kiro-cli <version>`, such as `kiro-cli
2.13.0` (`test/fixtures/cli-version-output/kiro-cli.txt`; Kiro CLI is closed
source, and the fixtures' `SOURCES.md` cites where the format comes from).

## Resuming conversations ARI did not create

The Kiro driver is the ACP base driver with the `kiro-cli acp` launch, so it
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
| Switch runtime mode mid-session | – | agent | Declared once a thread shows Kiro's `autopilot` option ([above](#quirk-autopilot-is-kiros-mode-switch)) |
| Policy enforcement | client-boundary | agent: `native` through `autopilot` (`approval_required`, `full_access`), else `client_boundary` | Kiro's `autopilot` session option |
| Session model | (not in §1.2) | `process_per_session` | One agent process per ARI session, shared by its threads ([acp.md](acp.md#capabilities)) |

## Optional members

As the [ACP base driver](acp.md#optional-members-42); `test/drivers/kiro/rules.suite.ts`
checks all 42.

## MCP tool identity

Kiro's V3 guide says CLI V3 "can include a versioned `_meta.kiro.mcpTool`
envelope with host-resolved server and tool identity", and shows it, with
`identity.serverName` and `identity.toolName`, in the `_meta` of a
`session/request_permission`
([Migrate an ACP client to CLI V3, "Treat MCP annotations as untrusted claims"](https://kiro.dev/docs/cli/v3/acp-migration/),
read 2026-12-14). It documents no such field on tool call updates. Tool
items follow the [ACP base driver](acp.md) ("Tool identity"): no item has
`tool.server`, and the driver reads none from `_meta`. The envelope reaches
the host unchanged as an `x:acp.meta` event from `session/request_permission`
(`source: "params"`), where a host can read Kiro's own claim.

## Missing CLI

With `kiro-cli` not on PATH, `create()` succeeds, `status()` is
`unavailable` with `driver_unavailable` naming `kiro-cli`, and
`openSession` rejects with `driver_unavailable`.

## Sources

- Subagents: T3 Code's Kiro provider at commit
  `bb6bb947bfc2c2f33641594666f116bde3c4a83d`,
  https://github.com/pingdotgg/t3code/blob/bb6bb947bfc2c2f33641594666f116bde3c4a83d/packages/provider-kiro/src/server/adapter.ts#L482-L521
  (`_meta.kiro.agentSubtaskId` on each frame of a sub-agent, `kind:
  "agent-subtask"` on the `invoke_sub_agent` call, its input's `name` and
  `prompt`, and the call completing with the sub-agent's final response).

- Kiro CLI ACP docs: https://kiro.dev/docs/cli/acp/ (page updated 2026-11-18).
- ACP registry entry `kiro` 3.0.0: https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json.
- Kiro's V3 ACP migration guide, https://kiro.dev/docs/cli/v3/acp-migration/
  (read 2026-11-28): `session/set_mode` and the `mode` option choose Kiro's
  agent (`/agent` "Change the advertised mode", `_kiro.dev/agent/switched`
  becomes `current_mode_update`).
- T3 Code's public Kiro provider, read for the launch arguments and the
  `autopilot` option only, at commit `67c442a17e6e5d6c9f768714820cecb5f15d4f9b`:
  https://github.com/pingdotgg/t3code/blob/67c442a17e6e5d6c9f768714820cecb5f15d4f9b/packages/provider-kiro/src/server/acpSupport.ts
  (`autopilot` set to `"on"` or `"off"`; `mode` is Kiro's agent select), and
  its live Kiro transcripts at the same commit, such as
  https://github.com/pingdotgg/t3code/blob/67c442a17e6e5d6c9f768714820cecb5f15d4f9b/apps/server/src/orchestration-v2/testkit/fixtures/kiro_model_switch/kiro_transcript.ndjson
  (Kiro 2.32.0: `autopilot` a select of `on` and `off` with no category) and
  `kiro_cloud_config/kiro_transcript.ndjson` (`"configId":"autopilot","value":"off"`).
