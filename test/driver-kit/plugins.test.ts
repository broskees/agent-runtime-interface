import assert from "node:assert/strict";
import { test } from "node:test";
import { pluginSwitches } from "../../src/driver-kit/index.ts";

const INSTALLED = [
  { id: "a@m", name: "a", enabled: true },
  { id: "b@m", name: "b", enabled: false },
  { id: "org@m", name: "org", enabled: true, locked: true },
];

test("every installed plugin gets a switch, on only when it is chosen; a locked one and one that is not installed get none", () => {
  assert.deepEqual(pluginSwitches(INSTALLED, ["b@m", "org@m", "gone@m"]), { "a@m": false, "b@m": true });
});

test("an empty choice turns every plugin off", () => {
  assert.deepEqual(pluginSwitches(INSTALLED, []), { "a@m": false, "b@m": false });
});
