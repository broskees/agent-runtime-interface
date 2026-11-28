# Grok driver (`ari/drivers/grok`)

`ari/drivers/grok` runs xAI's Grok Build CLI as an ACP agent. It is the
[ACP base driver](acp.md) with Grok's launch and quirks. `ari/meta/grok`
holds its label, icon, config schema and form hints.

## Launch

`grok agent stdio`

- `agent stdio` runs Grok without its UI, as an ACP agent on stdio
  (`grok agent --help` of Grok 1.0.70; the ACP registry entry `grok-build`
  1.0.93 launches `agent stdio` too).
- The launch names no `--permission-mode`, so Grok runs in the permission
  mode the user configured for it. An earlier build launched
  `grok --permission-mode default agent stdio`, so the user's own mode never
  applied.
- `probe()` runs `grok --version` with `GROK_DISABLE_AUTOUPDATER=1`, so a
  health check never starts Grok's updater; sessions keep the user's update
  setting.
- `grok` gets the environment the host gives it, an inherited
  `XAI_API_KEY` included, minus only what the host's `envPolicy.stripAmbient`
  names. The CLI manifest's terminal fallback is `grok`,
  `grok --resume <id>` and `grok --resume <id> --fork-session` (all in
  `grok --help`), with the same environment.

## Grok's permission modes

Grok Build 1.0.70's `grok --help` lists the values of `--permission-mode`:
`default, acceptEdits, auto, dontAsk, bypassPermissions, plan`, Claude Code's
names. The driver maps them as the [Claude driver](claude.md) maps Claude
Code's:

| Grok's mode | ARI |
|---|---|
| `default` | `approval_required` |
| `acceptEdits` | `auto_accept_edits` |
| `auto` | `auto` |
| `bypassPermissions` | `full_access` |
| `dontAsk` | `dontAsk` (no ARI mode; kept as Grok names it) |
| `plan` | the `plan` interaction |

What is confirmed and what is not:

- Confirmed: the six names, from `grok --help` of Grok 1.0.70, run locally
  with `--help` only.
- Not confirmed: that Grok offers them over ACP, as its session modes or a
  `mode` option. No xAI source says so, and the driver has never run against
  a signed-in Grok. One public client, HAPI, launches `grok agent stdio` and
  sends `session/set_mode` to Grok, but to change Grok's reasoning effort,
  not its permission mode; it changes the permission mode with Grok's
  `/auto` and `/always-approve off` commands. Another, T3 Code, sets Grok's
  permission mode only with launch flags (`--permission-mode`,
  `--always-approve`), and notes that "grok agent treats settings-only
  acceptEdits as ask".

So the driver uses whatever Grok offers in its session response, by the
[ACP driver's rules](acp.md#runtime-modes-the-agents-own-or-the-client-boundary),
counting only a mode list that names at least one of the six:

- **Grok offers its permission modes.** A host's mode puts Grok in the
  matching one (`session/set_mode`, or `session/set_config_option` on its
  `mode` option) before the next prompt, on create, resume, fork and on a
  turn whose `policy` names a mode; `read_only`, which none of the six is, is
  refused with `unsupported`. A thread without a mode reports Grok's
  current mode, mapped.
- **Grok offers modes that name none of the six,** such as reasoning
  efforts, or **no modes.** The driver neither sets nor reports them. A
  host's mode is enforced at the client boundary only (`full_access`
  answers each permission request with the narrowest accepting option), and
  the thread reports the host's mode. Grok follows the user's configured
  permission mode, so if that mode acts without asking, Grok never asks and
  `approval_required` does not hold. A thread without a mode reports no
  mode (`{ source: "harness" }`): Grok does not say which it runs.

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
| Switch runtime mode mid-session | – | agent | Declared once Grok offers its permission modes over ACP ([above](#groks-permission-modes)) |
| Policy enforcement | client-boundary | agent: `native` for Grok's permission modes, else `client_boundary` | [Grok's permission modes](#groks-permission-modes) |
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

- `grok --help` and `grok agent --help` of Grok Build 1.0.70 (run locally),
  for the launch and the six `--permission-mode` values.
- ACP registry entry `grok-build`: https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json (read 2026-11-23).
- T3 Code's public provider, read for the launch arguments per runtime mode and
  the probe's updater switch only, at commit `67c442a17e6e5d6c9f768714820cecb5f15d4f9b`:
  https://github.com/pingdotgg/t3code/blob/67c442a17e6e5d6c9f768714820cecb5f15d4f9b/packages/provider-grok/src/server/acpSupport.ts and
  https://github.com/pingdotgg/t3code/blob/67c442a17e6e5d6c9f768714820cecb5f15d4f9b/packages/provider-grok/src/server/probeEnvironment.ts.
- HAPI, a public client that runs `grok agent stdio`, read 2026-11-28 for how
  it sets Grok's modes only: its guide, https://hapi.run/docs/guide/agents
  ("Grok Build"), and its source at commit
  `88c2c1372274600b5614dfcd2e79aeb1ead7ddc1`:
  https://github.com/tiann/hapi/blob/88c2c1372274600b5614dfcd2e79aeb1ead7ddc1/cli/src/grok/grokRemoteLauncher.ts
  (effort through `setMode`, permission modes through `/auto` and
  `/always-approve off`) and
  https://github.com/tiann/hapi/blob/88c2c1372274600b5614dfcd2e79aeb1ead7ddc1/cli/src/grok/utils/grokBackend.ts
  (the launch).
