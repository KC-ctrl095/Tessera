// talk-live.mjs never takes a model from somebody: what it asks of a router in each state, before and after its chats.
// (The server it starts here ends at once, so there are no chats.)
import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MODEL, OTHER, router } from "./router.mjs";

const script = fileURLToPath(new URL("./talk-live.mjs", import.meta.url));
async function against(state, set = () => {}) {
  const r = await router(0, state), dir = mkdtempSync(join(tmpdir(), "talk-live-"));
  set(r.status);
  try {
    const env = { PATH: process.env.PATH, TESSERA_BIN: "false", E2E_OUT: dir, PORT: String(r.port + 1) };
    const [code, said] = await new Promise((done) => execFile(process.execPath, [script, `http://127.0.0.1:${r.port}/v1`, MODEL], { env }, (e, out, err) => done([e?.code ?? 0, out + err])));
    // (Looking at the list as often as it likes.)
    return { code, said, asked: r.asked.filter((a) => a !== "GET /v1/models"), status: Object.fromEntries(r.status) };
  } finally {
    r.close();
    rmSync(dir, { recursive: true });
  }
}

for (const value of ["loaded", "loading", "sleeping"]) test(`another model is ${value}: nothing is sent`, async () => {
  const { code, said, asked, status } = await against("unloaded", (s) => s.set(OTHER, value));
  assert.deepEqual([code, asked, status], [2, [], { [MODEL]: "unloaded", [OTHER]: value }]);
  assert.match(said, new RegExp(`has another model: ${OTHER} \\(${value}\\)`));
});

test("the model isn't offered: nothing is sent", async () => {
  const { code, said, asked } = await against("gone");
  assert.deepEqual([code, asked], [2, []]);
  assert.match(said, new RegExp(`doesn't offer ${MODEL}`));
});

test("nothing is loaded: it is loaded for this, and unloaded again", async () => {
  const { said, asked, status } = await against("unloaded");
  assert.deepEqual([asked, status[MODEL]], [[`POST /models/load ${MODEL}`, `POST /models/unload ${MODEL}`], "unloaded"]);
  assert.match(said, /Loaded for this in \d/);
});

test("it is loaded already: it stays", async () => {
  const { asked, status } = await against("loaded");
  assert.deepEqual([asked, status[MODEL]], [[], "loaded"]);
});
