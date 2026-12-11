# fx driver (`ari/drivers/fx`)

`ari/drivers/fx` runs the multi-provider fx agent over ACP. It is the
[ACP base driver](acp.md) with fx's launch and quirk. `ari/meta/fx` holds its
label, icon, config schema and form hints.

fx's README offers ACP to outside clients: "fx is meant to be embedded and
extended", and `fx acp` serves "Editors and other Agent Client Protocol
clients, over stdio"
([vercel-labs/fx, "Embed and extend"](https://github.com/vercel-labs/fx#embed-and-extend)).

## Launch

`fx acp`, the fx executable in ACP mode on stdio. Every fx instance on a
machine shares the machine's fx login. `fx` gets the host's environment and
the instance's `environment`, credentials included, minus only what the
host's `envPolicy.stripAmbient` names (see the [ACP base driver](acp.md)).

## fx's modes

fx's modes are its permission modes, which a public fx client sets for its
runtime modes (see Sources): `ask` for Supervised, its automatic review for
Auto (`auto`; fx 0.0.13 calls it `code`), in which fx asks only about what
it refused itself, and `full-access` (fx 0.0.14 and later) for Full access.
The driver maps them for the
[ACP driver's runtime modes](acp.md#runtime-modes-the-agents-own-or-the-client-boundary):

| fx's mode | ARI |
|---|---|
| `ask` | `approval_required` |
| `auto`, `code` | `auto` |
| `full-access` | `full_access` |

- A host's mode puts fx in the matching mode before the next prompt (its
  `mode`-category option, else `session/set_mode`), on create, resume and
  fork and on a turn whose `policy` names a mode.
- When a session opens, the driver sets the host's mode even when fx
  reports it already: fx 0.0.13 reports `ask` on a new or loaded session
  but enforces its saved default until a client sets the mode. A turn that
  names the mode fx is in sends nothing.
- A mode fx does not offer is refused with `unsupported`, naming fx's
  modes: `full_access` on fx 0.0.13, and `auto_accept_edits` and
  `read_only` on every fx.
- From the session's start, `runtimePolicy` declares `approval_required`,
  `auto` and `full_access` `native`, so a host that checks capabilities can
  start the first thread in any of them. Once a thread shows fx's own modes,
  the declaration follows them: fx 0.0.13 has no `full-access`, so
  `full_access` turns off, with `capabilities.updated`.
- A policy without `mode` leaves fx's own, and the thread's `effectiveMode`
  reports it, mapped, or no mode while fx offers none.

No fx binary ran; the mode ids and their meaning come from that client
only.

## Quirk: the model depends on the provider

fx offers a `provider` select and a `model` select whose values change with
the provider. ACP config options cannot state a dependency, so the driver's
default `configDependencies` is `{ "model": ["provider"] }`: the ARI model
option carries `dependsOn: ["provider"]` on every option list fx sends,
including the list fx sends again after the provider changes
(`test/drivers/fx/fx.suite.ts`). A host shows the provider first and
re-reads the models after changing it.

## Config

| Field | Default | Meaning |
|---|---|---|
| `command` | `fx` | The fx executable. |
| `configDependencies` | `{ "model": ["provider"] }` | Keep it: it is how fx's model list is tied to its provider. |
| `maxProtocolVersion`, `forkAcrossDirectories` | `1`, `true` | As for the [ACP base driver](acp.md#config). |

## Tested versions

`>=0.0.13 <0.0.18`: fx 0.0.13 to 0.0.17. `status()` reports the version
`fx --version` prints and gives an `untested_version` advisory above that
range (and the [ACP protocol advisory](acp.md#tested-versions)); below it,
`driver_unavailable` (next section).

No fx binary ran. The range comes from the release the fake's protocol
facts come from, the way Kiro's range comes from Kiro's docs and registry
entry. Those facts (the `fx acp` launch and the `provider`, `model`, `mode`
and `effort` options) come from T3 Code's fx provider at commit `67c442a`
(see Sources), which describes fx 0.0.13 ("fx 0.0.13 has no such mode",
"fx 0.0.13 answers a cancelled prompt with `stopReason: cancelled`") and
fx 0.0.14 and later ("fx 0.0.14+"). That commit is dated 2026-11-23; the
newest fx release then was 0.0.17, of 2026-11-14
([vercel-labs/fx releases](https://github.com/vercel-labs/fx/releases):
0.0.13 on 2026-10-04 to 0.0.17). fx is pre-1.0, so the range stops at the
next unreleased patch, 0.0.18. The fake speaks ACP v1 with fx's provider and
model options; `test/drivers/fx/rules.suite.ts` checks `0.0.13` (no
advisory), `0.0.18` (advisory) and `0.0.12` (refused).

## The user's own `fx`, and its minimum

ARI runs the `fx` the user installed, found on `PATH` or at the path the
config names, and never downloads, installs or updates one. The minimum is fx
0.0.13, the lower bound of the tested range `>=0.0.13 <0.0.18`. With an older
`fx`, `status()` is `unavailable` with `driver_unavailable` (with `installed:
true` and the version found), and `openSession` rejects with the same error
before any agent starts: the only process that runs is `fx --version`. The
error names the version found, the path, the minimum and fx's update step:

```text
fx 0.0.12 (/home/me/.local/bin/fx) is older than 0.0.13, the oldest version this driver supports. Update fx with `fx upgrade`.
```

The update step is fx's own: "fx checks for updates in the background, and `fx
upgrade` installs the latest release right away" ([fx README,
Install](https://github.com/vercel-labs/fx#install)). A `fx` above the tested
range still runs, with an `untested_version` advisory. `fx --version` prints
the bare version, such as `0.0.17`
(`test/fixtures/cli-version-output/fx.txt`).

## Resuming conversations ARI did not create

The fx driver is the ACP base driver with the `fx acp` launch, so it resumes
the way [the `acp` driver](acp.md#resuming-conversations-ari-did-not-create)
does: it asks the agent for any session id the host names, with only the
host's LaunchContext, replaces a session the agent reports missing with a
fresh one and `session.replaced`, and returns any other error. It lists no
native sessions.

## Subagents

fx's `subagent` tool starts and talks to fx's own subagents. fx sends
nothing of a subagent's own over ACP: no frame of its messages, reasoning or
tools. So the driver shows what the call itself proves, through the
[ACP base driver's subagent reader](../subagents.md#a-transport-without-the-childs-own-frames):

- A call is fx's subagent tool when its ACP `name` is `subagent`. Its
  arguments are `{ action, ... }`: flat, or wrapped in `request` (fx 0.0.14).
- `action: "run"` always starts a new one-off subagent and returns its reply
  (`Plan.create_one_off` in fx 0.0.14's `src/core/subagent/model_contract.zig`).
  So it is one subagent under the call: its record has the call as
  `parentItemId`, the `task` as `prompt` and `running` as its status once the
  call runs. It settles with the call. A completed call with
  `{"ok":true,"result":…}` gives `completed` with the reply as the summary.
  A failed call, or `"ok":false`, gives `failed` with fx's message (its
  error envelope, such as `Cancelled` after a stop). A call that ends with
  its turn ends with the turn.
- fx clips a tool result mid-JSON (199 bytes), so a long reply arrives cut
  off. The summary keeps the readable start of `result` and ends with "…"
  where fx cut it.
- A result with `"pending":true` means the user steered past the call and
  the subagent runs on. fx reports it later in the parent's own words, which
  name no call, so the record stays `running`.
- `action: "message"` sends a named subagent a message. fx makes that
  subagent if it does not exist yet, or continues it (`create_persistent`,
  `continue_persistent` or `steer_persistent` in the same file). The result
  (`{"ok","result","error_code"}`) says neither which it did nor which child
  it was, and a `run` subagent has no name a message could use. So a
  message call proves no new subagent and names none the driver knows: it
  stays a tool call.
- fx 0.0.17 drops `run`: its subagent tool takes `message`, `wait`,
  `status`, `stop` and `close`, and `message` returns at once. On fx 0.0.17
  every call of the tool therefore stays a tool call.

`capabilities.subagents` is `{ supported: true, exposesThreadIds: false,
lifecycle: true, wait: false, stop: false }`: a `run` subagent's record
follows it from the call's start to its outcome, and fx gives it no thread
of its own over ACP. No fx binary ran; the frames in
`test/drivers/fx/subagents.suite.ts` follow fx's source and the client
named in Sources.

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
| Switch runtime mode mid-session | – | agent | Declared once a thread shows fx's modes ([fx's modes](#fxs-modes)) |
| Policy enforcement | client-boundary | agent: `native` for fx's modes, else `client_boundary` | [fx's modes](#fxs-modes) |
| Session model | (not in §1.2) | `process_per_session` | One agent process per ARI session, shared by its threads ([acp.md](acp.md#capabilities)) |
| Config option dependencies | (not in §1.2) | model `dependsOn` provider | fx's provider and model options, as fx clients configure them |
| Subagents / lifecycle | –/– | Y/Y | A `run` call of fx's `subagent` tool ([Subagents](#subagents)) |

## Optional members

As the [ACP base driver](acp.md#optional-members-42); `test/drivers/fx/rules.suite.ts`
checks all 42.

## Missing CLI

With `fx` not on PATH, `create()` succeeds, `status()` is `unavailable`
with `driver_unavailable` naming `fx`, and `openSession` rejects with
`driver_unavailable`.

## Sources

- fx publishes no ACP documentation this driver could find; the launch
  command (`fx acp`), the option ids (`provider`, `model`, `mode`,
  `effort`) and fx's modes (`ask`, `auto`, `code`, `full-access`, which
  runtime mode each serves, and fx 0.0.13 enforcing its saved default until
  a client sets the mode) come from T3 Code's public fx provider, read for
  those facts only, at commit `67c442a17e6e5d6c9f768714820cecb5f15d4f9b`:
  https://github.com/pingdotgg/t3code/blob/67c442a17e6e5d6c9f768714820cecb5f15d4f9b/packages/provider-fx/src/server/acpSupport.ts and
  https://github.com/pingdotgg/t3code/blob/67c442a17e6e5d6c9f768714820cecb5f15d4f9b/packages/provider-fx/src/settings.ts.
- fx's release dates: https://github.com/vercel-labs/fx/releases (read on
  2026-11-23; the newest release was 0.0.17), for the tested range.
- fx's subagent tool, read 2026-12-08: its arguments and results at
  [v0.0.14](https://github.com/vercel-labs/fx/blob/v0.0.14/src/tools/agent/subagent.zig)
  and its plans (`run` always creates; `message` creates or continues) and
  result encoding in
  [`model_contract.zig` at v0.0.14](https://github.com/vercel-labs/fx/blob/v0.0.14/src/core/subagent/model_contract.zig);
  `run` still there at v0.0.13, v0.0.15 and v0.0.16, gone at
  [v0.0.17](https://github.com/vercel-labs/fx/blob/v0.0.17/src/core/subagent/model_contract.zig).
- How a client reads that tool over ACP (the ACP `name` `subagent`, the
  `request` wrapper of fx 0.0.14, the result in the call's text content,
  fx's 199-byte clip and its error envelope): T3 Code's fx provider at
  commit `bb6bb947bfc2c2f33641594666f116bde3c4a83d`,
  https://github.com/pingdotgg/t3code/blob/bb6bb947bfc2c2f33641594666f116bde3c4a83d/packages/provider-fx/src/server/adapter.ts#L150-L186.
  It opens a child for a `message` call too; this driver does not, for the
  reason in [Subagents](#subagents).
- The ACP protocol: see [acp.md](acp.md) and `test/drivers/acp/SOURCES.md`.
