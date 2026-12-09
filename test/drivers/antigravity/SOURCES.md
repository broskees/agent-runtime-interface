# Where the antigravity driver's fake comes from

## Protocol

The fake agent is `test/drivers/acp/fake-agent.ts`, written with the official
ACP SDK, `@agentclientprotocol/sdk` **2.9.1** (with `zod` 4.6.7), and every
frame of the conformance run is checked against ACP's JSON Schemas, release
`schema-v2.0.0-beta.3` (commit `94824f11ec78f7a6699323a9342e47fa5edf2530` of
https://github.com/agentclientprotocol/agent-client-protocol), vendored in
`vendor-schemas/acp/schema-v2.0.0-beta.3/`. `test/drivers/acp/SOURCES.md` has
the file digests, and `test/drivers/acp/vendor.suite.ts` checks them.

## Antigravity

- ACP registry entry `antigravity-acp` **1.5.2**
  (https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json, read
  2026-11-23): Google's ACP server for Antigravity, distributed as zip
  archives per platform.
- The CLI launch of `profile: "instance"`
  (`agy acp --gemini-dir <profile> --app-data-dir antigravity-acp`)
  and the environment it strips and sets come from a public open-source ACP
  client of Antigravity, at the commit cited in `docs/drivers/antigravity.md`
  (the repository rule on host names keeps its name out of `test/`), and from
  the proposal's §1.3 Antigravity row. The default launch, `agy acp` with
  nothing added, relies on the defaults `agy acp --help` of 1.5.17 states
  (`--gemini-dir` is `.gemini` in the home directory, `--app-data-dir` is
  `antigravity-cli`); the fake applies the same defaults.
- The fake prints a bare version for `--version`, as the real `agy` does
  (`test/fixtures/cli-version-output/agy.txt`, captured from `agy` 1.5.17).
  The driver runs the user's own `agy`; the install and update steps it names
  come from Google's docs, cited in `docs/drivers/antigravity.md`.
- The fake `agy` (`fake-agy-cli.ts`) keeps its sign-in where `agy` 1.5.16
  does: in the OS keyring's one entry every profile shares, unless
  `AGY_CLI_FORCE_FILE_TOKEN_STORAGE` is set or the session bus is
  unreachable, and then in `<gemini dir>/<app data dir>/antigravity-oauth-token`;
  it reads neither `GEMINI_HOME` nor `AGY_ACP_FORCE_FILE_STORAGE`. Its log
  lines use the words `agy` 1.5.10 to 1.5.16 logged. The sources, read
  2026-11-25, are in `docs/drivers/antigravity.md`, "Sources": the Antigravity
  CLI's issue 1610, and the issue and pull requests of the same open-source
  ACP client (the repository rule on host names keeps its name out of
  `test/`), checked against 1.5.16 with a live macOS Keychain.
- `subagents.suite.ts`: the `invoke_subagent` and `swarm` `add` frames are
  those `agy` 1.5.24 sent in a live run on 2026-12-08 (`name`, `title`,
  `kind: "other"`, `rawInput`, `in_progress` then `completed` with no
  output; `docs/drivers/antigravity.md`, "Subagents"). The launch outcome
  the records settle with is the driver's own text, not `agy`'s. The batch form
  (`{ "Subagents": [...] }`), a `swarm` `add` output with
  `conversation_id` and the `is_mcp_tool_call` mark come from the same
  open-source ACP client, at the commit cited in
  `docs/drivers/antigravity.md` (the repository rule on host names keeps its
  name out of `test/`); they did not appear live.
