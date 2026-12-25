import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

const js = ts.transpileModule(readFileSync(new URL('../src/lib/calcExpr.ts', import.meta.url), 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
const exports = {};
runInNewContext(js, { exports });
const { identifier, parseExpr } = exports;
const calc = src => parseExpr(src, new Set())(new Map());

test('precedence, left association and decimal literals', () => {
  assert.equal(calc('14 - 4 * 3 + 5 % 3'), 4);
  assert.equal(calc('(14 - 4) / 2 / 5'), 1);
  assert.equal(calc('-.25 * 2e2 + 1.'), -49);
  assert.equal(calc('2.5E-3'), .0025);
});
test('power associates to the right and binds tighter than unary minus', () => {
  assert.equal(calc('2^3^2'), 512);
  assert.equal(calc('-2^2'), -4);
  assert.equal(calc('(-2)^2'), 4);
  assert.equal(calc('2^-2'), .25);
});
test('numeric comparisons and short-circuit logic', () => {
  assert.equal(calc('!0 && 2 < 3 && 2 <= 2 && 3 >= 2 && 2 > 1'), 1);
  assert.equal(calc('2 + 3 == 5 && 4 != 4'), 0);
  assert.equal(calc('2 || 0 && 0'), 1);
  assert.equal(calc('0 && 1/0'), 0);
  assert.equal(calc('1 || 1/0'), 1);
});
test('ternaries nest, short-circuit and use the latest input', () => {
  const run = parseExpr('x > 0 ? x == 1 ? 4 : 10/x : x < 0 ? -x : 9', new Set(['x']));
  assert.deepEqual([1, 5, -3, 0].map(x => run(new Map([['x', x]]))), [4, 2, 3, 9]);
});
test('functions including variadic min and max', () => {
  assert.equal(calc('min(-1, -5, -2) + max(3, 6)'), 1);
  assert.equal(calc('round(1.7) + floor(1.9) + ceil(3.2)'), 7);
  assert.equal(calc('abs(-3) + sqrt(25) + pow(2,3)'), 16);
  assert.equal(calc('log(100) + ln(exp(2))'), 4);
  assert.equal(calc('clamp(-2,0,4) + clamp(7,0,4) + clamp(1,0,4)'), 5);
});
test('pmt returns a positive installment, including zero and tiny rates', () => {
  assert.equal(calc('pmt(.06/12,360,300000)').toFixed(2), '1798.65');
  assert.equal(calc('pmt(0,12,1200)'), 100);
  assert.ok(Math.abs(calc('pmt(1e-16,12,1200)') - 100) < 1e-10);
});
test('arithmetic errors are nonfinite, not parse failures or true comparisons', () => {
  for (const src of ['1 / 0', '0/0', '5 % 0', 'sqrt(-1)', 'pmt(0,0,1)', 'exp(999)', '1/0 > 1', '!(0/0)', '1/0 ? 1 : 0']) {
    assert.ok(!Number.isFinite(calc(src)), src);
  }
});
test('incorrect arity, syntax, types and trailing tokens fail', () => {
  for (const src of [null, 10, [], '', ' ', '2+', '()', '(1', '1)', '2 3', '3(4)', '1.2.3', '0x10', '1e999',
    '1,2', '1=1', '2**3', '+3', '2 ? 3', '1 ? : 2', 'sin(1)', 'min()', 'abs(1,2)', 'pow(1)', 'pmt(2,3)', 'clamp(1,2,3,)']) {
    assert.throws(() => calc(src), /Invalid calc/, String(src));
  }
});
test('only declared numeric ids, even in unreachable branches', () => {
  assert.ok(identifier('a12345678901234_'));
  for (const name of ['constructor', '__proto__', 'toString', '_a', 'a'.repeat(17), 'a.b', 'x[0]']) {
    assert.equal(identifier(name), false);
    assert.throws(() => parseExpr(name, new Set([name])));
    assert.throws(() => calc(`${name}(1)`));
  }
  for (const src of ['x', '1 ? 1 : future', '0 && other', 'Math.abs(2)']) assert.throws(() => calc(src));
});
test('bounds length and nesting, including left-deep operator chains', () => {
  assert.equal(calc('1'.padEnd(200)), 1);
  assert.throws(() => calc('1'.padEnd(201)));
  assert.equal(calc('('.repeat(32) + '1' + ')'.repeat(32)), 1);
  for (const src of ['('.repeat(33) + '1' + ')'.repeat(33), '!'.repeat(33) + '0', '1+'.repeat(33) + '1', '1^'.repeat(33) + '1']) {
    assert.throws(() => calc(src));
  }
});
