import { readFileSync } from "node:fs";
import vm from "node:vm";
import { test } from "node:test";
import assert from "node:assert/strict";
import ts from "../node_modules/typescript/lib/typescript.js";

const js = ts.transpileModule(readFileSync(new URL("../src/lib/browserPicture.ts", import.meta.url), "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

function fixture() {
  const decoders = [], pictures = [], closed = [];
  class Decoder {
    static async isConfigSupported() { return { supported: true }; }
    state = "unconfigured";
    inputs = [];
    constructor(hooks) { this.hooks = hooks; decoders.push(this); }
    configure() { this.state = "configured"; }
    close() { this.state = "closed"; }
    decode(chunk) { this.inputs.push(chunk); }
    output(n) {
      const timestamp = this.inputs[n].timestamp;
      this.hooks.output({ timestamp, displayWidth: 64, displayHeight: 48, close: () => closed.push(timestamp) });
    }
  }
  const exports = {};
  vm.runInNewContext(js, { exports, VideoDecoder: Decoder, EncodedVideoChunk: class { constructor(info) { Object.assign(this, info); } },
    createImageBitmap: async () => ({ width: 64, height: 48, close() {} }),
    isSecureContext: true, atob, Blob, setTimeout, clearTimeout });
  return { ...exports, decoders, pictures, closed,
    stream: exports.pictureStream((pic, f) => { pictures.push(f.frame); pic.close(); }) };
}

const f = (frame, key, mime = "video/vp8") => ({ frame, key, mime, data: "AA==", width: 64, height: 48 });

test("web view decodes deltas in order and a still does not reset the decoder", async () => {
  const { stream, decoders, pictures, closed } = fixture();
  await stream.push(f(1, false));
  assert.equal(decoders.length, 0);
  const p = [stream.push(f(2, true)), stream.push(f(3, false))];
  assert.deepEqual(decoders[0].inputs.map(c => c.type), ["key", "delta"]);
  decoders[0].output(0);
  decoders[0].output(1);
  await Promise.all(p);
  await stream.push(f(4, false, "image/webp"));
  const delta = stream.push(f(5, false));
  decoders[0].output(2);
  await delta;
  assert.deepEqual(pictures, [2, 3, 4, 5]);
  assert.deepEqual(closed, [2, 3, 5]);
  stream.close();
});

test("a new key waits for prior deltas and a decoder error releases credit", async () => {
  const { stream, decoders, pictures, takesVideo, onVideoFailure } = fixture();
  let failures = 0;
  onVideoFailure(() => failures++);
  assert.equal(await takesVideo(), true);
  const first = stream.push(f(1, true));
  const second = stream.push(f(2, true));
  const delta = stream.push(f(3, false));
  assert.equal(decoders.length, 1);
  decoders[0].output(0);
  await first;
  assert.equal(decoders[0].state, "closed");
  assert.equal(decoders.length, 2);
  decoders[1].hooks.error(new Error("bad frame"));
  await Promise.all([second, delta]);
  assert.equal(failures, 1);
  assert.equal(await takesVideo(), false);
  await stream.push(f(4, false, "image/jpeg"));
  assert.deepEqual(pictures, [1, 4]);
  stream.close();
});
