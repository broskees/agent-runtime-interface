/**
 * fx's permission modes as v1 session modes, as a public fx client reads them
 * (SOURCES.md): fx 0.0.13 offers `ask` and `code` (its automatic review), fx
 * 0.0.14 and later `ask`, `auto` and `full-access`.
 */
export const FX_MODES_0_0_13 = { currentModeId: "ask", availableModes: [{ id: "ask", name: "Ask" }, { id: "code", name: "Code" }] };
export const FX_MODES_0_0_14 = { currentModeId: "ask", availableModes: [{ id: "ask", name: "Ask" }, { id: "auto", name: "Auto" }, { id: "full-access", name: "Full access" }] };

// fx's session config options as the fake agent offers them: a provider select
// and a model select (whose values depend on the provider), in ACP v1's shape.

export const FX_OPTIONS_V1 = [
  {
    id: "provider",
    name: "Provider",
    category: "other",
    type: "select",
    currentValue: "openai",
    options: [
      { value: "openai", name: "OpenAI" },
      { value: "anthropic", name: "Anthropic" },
    ],
  },
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "gpt-5",
    options: [
      { value: "gpt-5", name: "GPT-5" },
      { value: "gpt-5-mini", name: "GPT-5 mini" },
    ],
  },
];
