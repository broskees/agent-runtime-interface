# Where the fx driver's fake comes from

## Protocol

The fake agent is `test/drivers/acp/fake-agent.ts`, written with the official
ACP SDK, `@agentclientprotocol/sdk` **2.9.1** (with `zod` 4.6.7), and every
frame of the conformance run is checked against ACP's JSON Schemas, release
`schema-v2.0.0-beta.3` (commit `94824f11ec78f7a6699323a9342e47fa5edf2530` of
https://github.com/agentclientprotocol/agent-client-protocol), vendored in
`vendor-schemas/acp/schema-v2.0.0-beta.3/`. `test/drivers/acp/SOURCES.md` has
the file digests, and `test/drivers/acp/vendor.suite.ts` checks them.

## fx

- fx publishes no ACP documentation this phase could find. The launch
  (`fx acp`), the option ids (`provider`, `model`, `mode`, `effort`) and the
  dependency of the model list on the provider come from a public open-source
  ACP client of fx, at the commit cited in `docs/drivers/fx.md` (the
  repository rule on host names keeps its name out of `test/`).
- `fixtures.ts` holds the provider and model options in ACP v1's
  `SessionConfigOption` shape, which the schema checks, and fx's modes as
  v1 session modes: `ask` and `code` for fx 0.0.13, `ask`, `auto` and
  `full-access` for fx 0.0.14 and later, as that client reads them
  (`ask` for Supervised, `auto` or `code` for Auto, `full-access` for Full
  access; fx 0.0.13 enforces its saved default until a client sets one).
- `subagents.suite.ts` sends fx's `subagent` tool calls as fx builds them,
  from fx's own source at v0.0.14 (`src/tools/agent/subagent.zig` and
  `src/core/subagent/model_contract.zig`, https://github.com/vercel-labs/fx):
  `run` and `message` arguments, flat or wrapped in `request`, and results
  of `{"ok":…,"result":…,"error_code":…}` with `"pending":true` for a
  steered run. The ACP `name` `subagent`, the result in the call's text
  content, fx's clip of a tool result at 199 bytes and its error envelope
  come from the same public client of fx, at the commit cited in
  `docs/drivers/fx.md` (Sources). No fx binary ran.
