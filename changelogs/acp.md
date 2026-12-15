# Changelog: acp driver

## Unreleased

- Permission requests that come while no turn is active, such as v2
  background work after `idle`, now each get their own id. Before, every
  such request in a thread had order 0. Two at once with no tool call, or
  about the same call, shared one id, and the host's answer to one reached
  the other.
- A v2 `command` permission subject is checked before its command reaches
  the host. The request is a `command` request whatever the subject holds.
  Its `command` and `cwd` become the request's only when the command is a
  string that is not blank and holds no NUL byte, the directory is an
  absolute path with no NUL byte, and the call its `toolCallId` names, if
  the session saw it, is not one a flavor reads itself (Antigravity's
  `run_command`) and was an `execute` call in every frame that set its
  `kind` (a later update to another kind, or a v2 `null`, which resets it to
  `other`, contradicts the subject). An earlier v2 `tool_call` permission
  subject's tool call counts as a frame of its call, as ACP applies it like
  a `tool_call_update`. Frames count across the whole native session, a
  call that goes on as background work into the agent's next turn included.
  Before, both went out as sent, a
  malformed directory included, and the flavor's reader was skipped.
  Otherwise the request goes out with no command and the thread's
  directory, so a host that needs a command refuses. Under `full_access`
  the driver no longer accepts such a request itself: it reaches the host
  with `fullAccessOverride: "provider_check"`. v1 requests and v2 tool-call
  subjects are unchanged.
- Subagents: a v1 `initialize` advertises `clientCapabilities.subagents`.
  A child session that a `subagent_update` announces nests under the call of
  its owner that was open when it was announced and references it with
  `session` content; a later reference (a wait or send) never links or moves
  it, and a child no such call references stays unlinked. Its updates become
  items of its own transcript, its `idle` state ends it, and its permission
  requests name it and outlive the parent's turn. A `session/load` replay of
  a child is history. Capabilities: `subagents.supported` and `lifecycle`,
  `approvals.fromSubagents`, while the agent can expose child sessions.
  A flavor whose agent streams a subagent's frames its own way describes it
  with `AcpFlavor.childTranscripts` (`AcpChildTranscripts`: Kiro and Grok),
  and `AcpFlavor.advertiseSubagents: false` keeps `subagents` out of a v1
  `initialize` (Antigravity).
- A flavor can read the subagents its agent launches with a tool
  (`AcpFlavor.subagents`, an `AcpSubagentReader`). The session shows each
  launch as a subagent under the call, through the child scopes of
  `ari/driver-kit`, once the call runs or completes, and settles it with the
  outcome the reader gives, or with the turn when the call is cut off. The
  `acp` driver itself has no reader; `fx` and `antigravity` do.
- Added the ACP base driver (`ari/drivers/acp`, `ari/meta/acp`): runs any
  Agent Client Protocol agent on stdio, speaking ACP v1 or v2 as the agent
  negotiates (`maxProtocolVersion`, default 1).
- ARI installs no agent: the user installs it and names its `command`. The
  `acp-registry` flavor an earlier build offered, which installed ACP
  Registry agents, is gone; run a registry agent you installed with this
  driver instead.
- ACP clients typed by tables generated from ACP's v1 and v2 JSON Schemas,
  release `schema-v2.0.0-beta.3`, with a drift check (`codegen:acp:check`).
- Every agent process and version command gets the host's environment and
  the instance's `environment`, credentials included, minus only the host's
  `envPolicy.stripAmbient`, with the flavor's own variables over them. An
  earlier build passed none of the instance's `environment` on. This holds
  for every flavor: `grok`, `kiro`, `fx` and `antigravity`.
- v2 turns are accepted by the `session/prompt` response and settle on the
  `idle` `state_update`; updates are applied as upserts.
- Fork (draft `session/fork`) when the agent advertises it. A fork into
  another directory is asked of the agent (`forkAcrossDirectories` now
  defaults to `true`), and a refusal fails that fork with the agent's error.
  An earlier build refused such forks by default and, after one refusal of
  any kind, declared `crossCwd` off for the rest of the session.
- Permission replies use the agent's own option ids; `full_access` answers
  with the narrowest accepting option; enforcement is `client_boundary`.
- Config options keep `dependsOn` from `configDependencies`.
- Vendor `_meta` and unmapped updates pass through as `x:acp.meta` and
  `x:acp.update`; `ext("acp", "_method", params)` sends extension requests.
- Tool updates follow each version's rules: v2 keeps omitted fields and
  clears `null` ones; under v1, `null` changes nothing (v1 Tool Calls). A v2
  `user_message` updates the turn's user item, which shows only the host's
  own text, never the driver's first-prompt instructions. Resume applies the
  agent's current-state snapshot, so running work becomes a
  `provider_initiated` turn.
- `resumeThread` passes launch instructions on: `systemPrompt` on
  `session/resume`, `session/load` or the replacing `session/new`, the rest
  in the first prompt.
- A resume with `purpose: "history"` of a session the ARI session does not
  hold is `unsupported`, and nothing reaches the agent: ACP opens a session
  only to run it. An earlier build opened it as an interactive resume does.
- A resume replaces only a session the agent reports missing
  (`resource_not_found`). Any other error goes to the caller, and an agent
  that cannot resume at all refuses with `unsupported`; an earlier build
  started a fresh session for any of them. ACP has no error for a session
  another process holds, so the conformance kit's locked-session check does
  not apply.
- A resume of a session the ARI session holds applies its config and policy
  and passes its first-prompt instructions on; new MCP servers or a new
  system prompt, which ACP fixes when a session opens, are refused with
  `invalid_state`. An earlier build reported success and changed nothing.
- `switchModel` is declared only while the agent offers a `model` option;
  `sessionModel` is `process_per_session`.
- Tested against ACP protocol versions 1 and 2 (`testedVersions.range`
  `1 - 2`); `status()` gives an advisory after an agent answers another.
- A policy without a mode enforces none: every permission request goes to
  the host, and the agent keeps its own mode. The thread's `effectiveMode`
  reports the agent's mode, from its `mode`-category option or v1
  `modes.currentModeId` and each update, mapped where a flavor has evidence
  of what its ids mean, else as the agent names it. A cold resume of a known
  thread now records the resume's policy.
- A host's mode now reaches an agent that offers modes. The driver puts the
  agent in the matching mode of its own before the next prompt: on create,
  resume and fork, on a held thread's resume, after a restart, and mid-thread
  on a turn whose `policy` names a mode. It uses `session/set_config_option`
  on the agent's `mode`-category option, else v1 `session/set_mode`, and
  sends nothing while the agent is in that mode already. The thread's
  `effectiveMode` follows the agent's confirmation, so an agent that keeps
  or leaves the mode is reported in its own. A mode the agent has none for
  is refused with `unsupported`, naming the agent's modes. An earlier build
  never told the agent, so an agent in its own auto or bypass mode never
  asked while the thread reported the host's `approval_required`. An agent
  that offers no modes keeps the client-boundary enforcement.
- Runtime modes are declared from what the agent offers: once a thread's
  agent shows modes, the ones they map to are `native`, the others off, and
  `switchInSession` and `sessions.switchRuntimeMode` are on, with
  `capabilities.updated`.
- New config field `modeIds`: the agent's own mode id for an ARI runtime
  mode, for an agent whose modes have other names. An agent mode id named
  after an ARI mode needs none.
- `createAcpDriver` flavors describe their agent's modes with `agentModes`,
  which replaces `policyConfig` and `harnessMode`: the mode ids and what
  they are, the option that is the mode switch, modes the driver enforces at
  the client boundary with the agent held in an asking mode, whether the
  modes are known before a thread shows them (then declared from the
  session's start), and the modes an agent takes on its command line, fixed
  for the session's process by its first thread (`launch` gets the mode).
