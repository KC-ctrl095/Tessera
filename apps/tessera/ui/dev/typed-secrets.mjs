// The passwords the apps find in a sentence (src/lib/typedSecrets.ts), for the mock server and the tests in Node.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import ts from 'typescript';

const require = createRequire(import.meta.url);
const source = readFileSync(new URL('../src/lib/typedSecrets.ts', import.meta.url), 'utf8');
const options = { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true };
const built = { exports: {} };
new Function('module', 'exports', 'require', ts.transpileModule(source, { compilerOptions: options }).outputText)(
  built, built.exports, () => require('../src/lib/typed-secrets.json'),
);
export const { findTyped, findSecrets } = built.exports;
