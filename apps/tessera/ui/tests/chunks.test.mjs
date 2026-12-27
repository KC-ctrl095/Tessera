// Which file a part of the app travels in (build/chunks.mjs), on a small app with the real names.
import assert from "node:assert/strict";
import test from "node:test";
import { fileOf } from "../build/chunks.mjs";
import { STARTUP_EDGES } from "../build/startup-edges.mjs";

const APP = {
  "index.html": ["src/main.tsx"],
  "src/main.tsx": ["src/App.tsx", "node_modules/screen/index.js"],
  "src/App.tsx": ["src/lib/store.ts"],
  "src/lib/store.ts": [],
  "node_modules/screen/index.js": [],
  "src/components/chat/ComposerKeys.ts": ["src/lib/keys.ts", "src/lib/everybody.ts", "src/lib/store.ts"],
  "src/lib/outbox.ts": ["src/lib/onlySoon.ts", "src/lib/soonAndSettings.ts", "src/lib/everybody.ts", "src/lib/pairing.ts"],
  "src/lib/updates.ts": ["src/lib/onlySoon.ts"],
  "src/components/Settings.tsx": ["src/lib/soonAndSettings.ts", "src/lib/onlySettings.ts"],
  "src/components/ConnectionDetails.tsx": ["src/lib/waiting.ts", "src/lib/servers.ts", "src/lib/store.ts"],
  "src/lib/mosaicActions.ts": ["src/lib/waiting.ts"],
  "src/components/Onboarding.tsx": ["src/lib/pairing.ts", "src/lib/servers.ts"],
  "src/lib/waiting.ts": [], "src/lib/servers.ts": [],
  "src/lib/keys.ts": [], "src/lib/everybody.ts": [], "src/lib/onlySoon.ts": [], "src/lib/soonAndSettings.ts": [], "src/lib/onlySettings.ts": [], "src/lib/pairing.ts": [],
};
const ALONE = ["src/components/ConnectionDetails.tsx", "src/lib/mosaicActions.ts", "src/components/chat/ComposerKeys.ts", "src/lib/outbox.ts", "src/lib/updates.ts", "src/components/Settings.tsx", "src/components/Onboarding.tsx"];
const info = (id) => {
  const part = id.replace(/^\/home\/a\/src\/ui\//, "");
  return APP[part] && {
    isEntry: part === "index.html", dynamicImporters: ALONE.includes(part) ? ["/home/a/src/ui/src/App.tsx"] : [],
    importers: Object.keys(APP).filter((from) => APP[from].includes(part)).map((from) => `/home/a/src/ui/${from}`),
  };
};
const file = (part) => fileOf(`/home/a/src/ui/${part}`, info);

test("the first screen is two files: the app and its libraries", () => {
  for (const part of ["index.html", "src/main.tsx", "src/App.tsx", "src/lib/store.ts"]) assert.equal(file(part), "index", part);
  assert.equal(file("node_modules/screen/index.js"), "vendor");
});

test("what always comes a moment later is one file, and one more for what an open chat asks for at once", () => {
  for (const part of ["src/components/chat/ComposerKeys.ts", "src/lib/keys.ts", "src/lib/everybody.ts"]) assert.equal(file(part), "chat", part);
  for (const part of ["src/lib/outbox.ts", "src/lib/updates.ts", "src/lib/onlySoon.ts"]) assert.equal(file(part), "soon", part);
  assert.equal(file("src/lib/soonAndSettings.ts"), "shared", "Settings doesn't fetch all of it for one part");
});

test("what the page that connects asks for is one file with all it needs, whoever else needs that", () => {
  for (const part of ["src/components/ConnectionDetails.tsx", "src/lib/waiting.ts", "src/lib/servers.ts"]) assert.equal(file(part), "connect", part);
  assert.equal(file("src/lib/mosaicActions.ts"), "soon");
});

test("what is only for a press, and what another kind of start needs, isn't pulled in", () => {
  for (const part of ["src/components/Settings.tsx", "src/lib/onlySettings.ts", "src/components/Onboarding.tsx", "src/lib/pairing.ts"]) assert.equal(file(part), null, part);
});

test("the parts that travel together are among the known ones, and none of them is counted as start", () => {
  const together = Object.entries(STARTUP_EDGES).filter(([, edge]) => edge.file);
  assert.deepEqual([...new Set(together.map(([, edge]) => edge.file))].sort(), ["chat", "connect", "soon"]);
  for (const [part, edge] of together) {
    assert.match(edge.file, /^(?:connect|chat|soon)$/, part);
    assert.deepEqual(edge.modes, [], part);
  }
});
