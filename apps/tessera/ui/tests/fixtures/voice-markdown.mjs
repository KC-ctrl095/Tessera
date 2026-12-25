import fs from 'node:fs';
import ts from 'typescript';
// Use the same block lexer as chat, without installing a DOM or rendering markup.
const source = fs.readFileSync(new URL('../../src/lib/markdown.ts', import.meta.url), 'utf8');
const importMarked = `import { Marked } from ${JSON.stringify(import.meta.resolve('marked'))};`;
const options = source.slice(source.indexOf('const marked ='), source.indexOf('// Model output'));
const blocks = source.slice(source.indexOf('export function lexBlocks'), source.indexOf('/** Inline tokens'));
const code = ts.transpileModule(`${importMarked}\n${options}\n${blocks}`, { compilerOptions: { module: ts.ModuleKind.ESNext } }).outputText;
export const { lexBlocks } = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
