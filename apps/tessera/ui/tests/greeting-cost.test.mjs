// The encrypted greeting of a browser (lib/e2e.ts), which every start at /web/ waits for: what it works out, and that
// this is right.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import ts from "typescript";

// The curves as the module sees them, with a count of what is dear: a table of thousands of points for a public key, and
// a point unpacked from its bytes.
const dear = { table: 0, point: 0 };
globalThis.counted = {
  x25519: { ...x25519, getPublicKey: (...a) => { dear.table++; return x25519.getPublicKey(...a); } },
  ed25519: { ...ed25519, Point: new Proxy({}, { get: (_, name) => (name === "fromBytes" ? (...a) => { dear.point++; return ed25519.Point.fromBytes(...a); } : ed25519.Point[name]) }) },
};
const js = ts.transpileModule(readFileSync(new URL("../src/lib/e2e.ts", import.meta.url), "utf8"), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText
  .replace(/import \{ ed25519, x25519 \} from [^;]+;/, "const { ed25519, x25519 } = globalThis.counted;")
  .replace(/from "(@noble\/[^"]+)"/g, (_, name) => `from ${JSON.stringify(import.meta.resolve(name))}`);
const file = join(mkdtempSync(join(tmpdir(), "greeting-")), "e2e.mjs");
writeFileSync(file, js);
const { handshake, pairStart } = await import(pathToFileURL(file).href).finally(() => rmSync(dirname(file), { recursive: true }));

const bytes = (hex) => Uint8Array.from(hex.match(/../g), (b) => parseInt(b, 16)), hex = (b) => Buffer.from(b).toString("hex");
/** The first message of a greeting whose own key is `key`. */
function greet(key, server) {
  const real = crypto.getRandomValues;
  crypto.getRandomValues = (into) => { into.set(key.subarray(0, into.length)); return into; };
  try { return handshake(server).message; } finally { crypto.getRandomValues = real; }
}

// RFC 7748, 6.1: Bob's key with its public half, and Alice's public half as the server's.
const BOB = bytes("5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb"), SERVER = bytes("8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a");

test("the greeting works out nothing it doesn't need: no table for its one key, nothing of the pairing", () => {
  assert.equal(handshake(SERVER).message.length, 48);
  assert.deepEqual(dear, { table: 0, point: 0 });
});

test("its key is the right one", () => {
  assert.equal(hex(greet(BOB, SERVER).subarray(0, 32)), "de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f");
  for (let i = 0; i < 20; i++) {
    const key = crypto.getRandomValues(new Uint8Array(32));
    assert.equal(hex(greet(key, SERVER).subarray(0, 32)), hex(x25519.getPublicKey(key)), hex(key));
  }
});

test("pairing still has its points", () => {
  const { message } = pairStart("1234-5678");
  assert.deepEqual([message.length, message[0]], [33, 0x41]);
  assert.doesNotThrow(() => ed25519.Point.fromBytes(message.subarray(1)));
});
