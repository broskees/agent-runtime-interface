# Where the grok driver's fake comes from

## Protocol

The fake agent is `test/drivers/acp/fake-agent.ts`, written with the official
ACP SDK, `@agentclientprotocol/sdk` **2.9.1** (with `zod` 4.6.7), and every
frame of the conformance run is checked against ACP's JSON Schemas, release
`schema-v2.0.0-beta.3` (commit `94824f11ec78f7a6699323a9342e47fa5edf2530` of
https://github.com/agentclientprotocol/agent-client-protocol), vendored in
`vendor-schemas/acp/schema-v2.0.0-beta.3/`. `test/drivers/acp/SOURCES.md` has
the file digests, and `test/drivers/acp/vendor.suite.ts` checks them.

## Grok

- Launch: `grok agent stdio`, the six values of the top-level
  `--permission-mode` option (`default, acceptEdits, auto, dontAsk,
  bypassPermissions, plan`) and `grok agent --always-approve`, from
  `grok --help` and `grok agent --help` of Grok Build **1.0.70**
  (`grok 1.0.70 (f50904eaee6c)`, the CLI installed on the build machine; only
  `--help` and `--version` were run).
- Grok's ACP `initialize` answer, read on 2026-11-28 from the installed Grok
  1.0.70 by sending only `initialize` (no session, no prompt):
  `agentCapabilities.loadSession: true`; `sessionCapabilities` with `list`,
  `resume` and `close`; `_meta.availableCommands` listing 7 commands, among
  them `always-approve <on|off>` ("Toggle always-approve mode (skip all
  permission prompts)"), and none for `default` or `auto`. So a later driver
  could switch `full_access` mid-session with that command, or any mode by
  restarting Grok and loading its sessions; this one fixes the mode per
  process.
- The launch per runtime mode (`approval_required`
  `--permission-mode default agent stdio`, `auto`
  `--permission-mode auto agent stdio`, `full_access`
  `agent --always-approve stdio`), the modes refused (`auto_accept_edits`,
  `read_only`, the plan interaction), the mode fixed per process and auto's
  requests always reaching the host come from the public ACP client xAI built
  for Grok, cited in `docs/drivers/grok.md` (the repository rule on host
  names keeps its name out of `test/`).
- Grok's ACP session modes are not permission modes: a public client of Grok
  sends `session/set_mode` to change Grok's reasoning effort (cited in
  `docs/drivers/grok.md`). `grok.suite.ts` offers efforts as session modes in
  one test, and the driver neither sets nor reads them.
- ACP registry entry `grok-build` **1.0.93**
  (https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json, read
  2026-11-23): npx package `@xai-official/grok@1.0.93`, arguments
  `agent stdio`.
- Grok speaks ACP v1, so the fake answers `initialize` with version 1 and the
  version line `grok 1.0.70 (fake)`.
- The probe's updater switch (`GROK_DISABLE_AUTOUPDATER`) and the launch
  arguments per runtime mode come from a public open-source ACP client, cited
  in `docs/drivers/grok.md` (the repository rule on host names keeps its name
  out of `test/`).
