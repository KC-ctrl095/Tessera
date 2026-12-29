// How tiles stand by themselves (src/lib/arrange.ts, placing.ts), on the real functions: only workspace.ts is cut down to the
// three tree functions it takes from there.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

const scratch = mkdtempSync(new URL('../.arrange-test-', import.meta.url));
after(() => rmSync(scratch, { recursive: true, force: true }));
const js = (source) => ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const source = read('../src/lib/workspace.ts');
const ast = ts.createSourceFile('workspace.ts', source, ts.ScriptTarget.Latest, true);
const declared = (name) => ast.statements.find((n) => n.name?.text === name || n.declarationList?.declarations.some((d) => d.name.text === name)).getText(ast);
writeFileSync(join(scratch, 'util.mjs'), 'let n = 0; export const uid = (p) => p + ++n;');
writeFileSync(join(scratch, 'workspace.mjs'), js(`import { uid } from "./util.mjs";\n${['leaves', 'mapTree', 'removeLeaf', 'insertAt'].map(declared).join('\n')}\nexport { removeLeaf };`));
for (const name of ['arrange', 'placing']) writeFileSync(join(scratch, `${name}.mjs`), js(read(`../src/lib/${name}.ts`)).replace(/"\.\/(workspace|util|arrange)"/g, '"./$1.mjs"'));
const A = await import(pathToFileURL(join(scratch, 'arrange.mjs')));
const P = await import(pathToFileURL(join(scratch, 'placing.mjs')));
const W = await import(pathToFileURL(join(scratch, 'workspace.mjs')));

/** What is left for the tiles of a window beside the list and under the top bar. */
const LAPTOP = { w: 1160, h: 850 }, DESK = { w: 2280, h: 1390 }, WIDE = { w: 4840, h: 1360 };
const px = (tree, area) => Object.fromEntries([...A.treeGeometry(tree, area).panes].map(([id, r]) => [id, [r.x * area.w, r.y * area.h, r.w * area.w, r.h * area.h].map(Math.round)]));
/** Opened one after the other, each time from the one that was opened last. */
const opened = (n, area) => {
  let root = null, last = null;
  for (const id of 'abcdefghi'.slice(0, n)) [root, last] = [A.added(A.forScreen(root, area), id, last, area), id];
  return root;
};
const leaf = (pane) => ({ t: 'leaf', pane });
const split = (dir, ratio, a, b, auto) => ({ t: 'split', id: `x${dir}${ratio}${JSON.stringify(a).length}`, dir, ratio, a, b, ...(auto ? { auto } : {}) });

test('six chats on a very wide screen are six columns', () => {
  for (const [, , w, h] of Object.values(px(opened(6, WIDE), WIDE))) assert.ok(w > 780 && w < 1000 && h === WIDE.h, `${w} x ${h}`);
});
test('three on a large screen are three columns', () => {
  assert.deepEqual(Object.values(px(opened(3, DESK), DESK)).map(([, , w, h]) => [w, h]), [[760, 1390], [760, 1390], [760, 1390]]);
});
test('on a laptop the second stands beside the first, the third under it, and four are two by two', () => {
  assert.deepEqual(px(opened(2, LAPTOP), LAPTOP), { a: [0, 0, 580, 850], b: [580, 0, 580, 850] });
  assert.deepEqual(px(opened(3, LAPTOP), LAPTOP), { a: [0, 0, 580, 850], b: [580, 0, 580, 425], c: [580, 425, 580, 425] });
  assert.deepEqual(px(opened(4, LAPTOP), LAPTOP), { a: [0, 0, 580, 425], d: [0, 425, 580, 425], b: [580, 0, 580, 425], c: [580, 425, 580, 425] });
});
test('every number of tiles can be used on every screen', () => {
  for (const area of [{ w: 840, h: 640 }, { w: 1036, h: 770 }, LAPTOP, { w: 1640, h: 1030 }, DESK, WIDE])
    for (let n = 1; n < 10; n++) assert.ok(A.fits(A.treeGeometry(A.forScreen(opened(n, area), area), area), area), `${n} on ${area.w} x ${area.h}`);
});
test('opened on a laptop and shown on the wide screen they are laid out for the wide one, and the other way round', () => {
  const wide = Object.values(px(A.forScreen(opened(6, LAPTOP), WIDE), WIDE));
  assert.ok(wide.every(([, , w, h]) => w < 1000 && h === WIDE.h), JSON.stringify(wide));
  const small = Object.values(px(A.forScreen(opened(6, WIDE), LAPTOP), LAPTOP));
  assert.ok(small.every(([, , w, h]) => w > 380 && h === 425), JSON.stringify(small));
});
test('what somebody arranged stays as it is on another screen', () => {
  const mine = split('v', 0.3, leaf('a'), split('h', 0.7, leaf('b'), leaf('c'), true));
  assert.equal(A.forScreen(mine, WIDE), mine);
  assert.deepEqual(px(mine, WIDE).a, [0, 0, 4840, 408]);
});
test('a divider never leaves a tile too narrow for its header, or too low for its message box', () => {
  assert.equal(px(split('h', 0.05, leaf('a'), leaf('b')), LAPTOP).a[2], 240);
  assert.equal(px(split('v', 0.98, leaf('a'), leaf('b')), LAPTOP).b[3], 150);
});
test('what a chat opens shares a side with that chat on every screen, however many tiles stand there, and the others stay where they are if they can', () => {
  const share = ([ax, ay, aw, ah], [bx, by, bw, bh]) => {
    const over = (p, pl, q, ql) => Math.min(p + pl, q + ql) - Math.max(p, q) > 9;
    return ((Math.abs(ax + aw - bx) < 3 || Math.abs(bx + bw - ax) < 3) && over(ay, ah, by, bh)) || ((Math.abs(ay + ah - by) < 3 || Math.abs(by + bh - ay) < 3) && over(ax, aw, bx, bw));
  };
  for (const area of [{ w: 1036, h: 770 }, LAPTOP, { w: 1640, h: 1030 }, DESK, WIDE])
    for (let n = 1; n < 8; n++)
      for (const chat of 'abcdefg'.slice(0, n)) {
        const root = A.forScreen(opened(n, area), area);
        const now = px(A.forScreen(P.beside(root, 'table', chat, area), area), area);
        assert.ok(share(now.table, now[chat]), `${n} on ${area.w} x ${area.h}, beside ${chat}: ${JSON.stringify(now)}`);
      }
  const before = px(opened(3, LAPTOP), LAPTOP), after = px(A.forScreen(P.beside(opened(3, LAPTOP), 'table', 'b', LAPTOP), LAPTOP), LAPTOP);
  assert.ok(['a', 'b', 'c'].filter((id) => before[id][0] === after[id][0] && before[id][1] === after[id][1]).length >= 2, JSON.stringify({ before, after }));
});
test('a tile of this device goes back to where it stood when the others come from the server', () => {
  // Two by two, a file at the top right and a terminal at the bottom left.
  const was = split('h', 0.5, split('v', 0.4, leaf('a'), leaf('terminal')), split('v', 0.6, leaf('file'), leaf('b')));
  let root = ['terminal', 'file'].reduce(W.removeLeaf, was);
  for (const id of ['terminal', 'file']) root = P.putBack(root, was, id);
  assert.deepEqual(px(root, LAPTOP), px(was, LAPTOP));
});
