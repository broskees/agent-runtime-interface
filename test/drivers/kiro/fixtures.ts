// Kiro's session config options as the fake agent offers them (ACP v1 shape),
// as live Kiro transcripts of a public Kiro client show them (SOURCES.md):
// `mode`, the `mode`-category select of Kiro's agents; `autopilot`, a select
// of `on` (Kiro may act without asking) and `off`, with no category; and
// `model`.

export const KIRO_OPTIONS_V1 = [
  { id: "mode", name: "Agent", category: "mode", type: "select", currentValue: "vibe", options: [{ value: "vibe", name: "Default" }, { value: "plan", name: "Plan" }] },
  { id: "autopilot", name: "Autopilot", type: "select", currentValue: "on", options: [{ value: "on", name: "On" }, { value: "off", name: "Off" }] },
  { id: "model", name: "Model", category: "model", type: "select", currentValue: "auto", options: [{ value: "auto", name: "Auto" }, { value: "claude-sonnet", name: "Claude Sonnet" }] },
];

/** Kiro's agents as v1 session modes, as Kiro offers them besides its `mode` option. */
export const KIRO_MODES_V1 = { currentModeId: "vibe", availableModes: [{ id: "vibe", name: "Default" }, { id: "plan", name: "Plan" }] };
