// Run the actual transcript and classification code without a browser or server.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import ts from 'typescript';

const require = createRequire(import.meta.url);
function load(name, deps = {}) {
  const source = fs.readFileSync(new URL(`../../src/lib/${name}.ts`, import.meta.url), 'utf8');
  const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText;
  const exports = {};
  new Function('exports', 'require', js)(exports, id => deps[id] ?? require(id));
  return exports;
}
export const tools = load('tools', {
  './util': {}, './machines': {},
  './tool-presentation.json': require('../../src/lib/tool-presentation.json'),
});
const rules = { './answer-rules.json': require('../../src/lib/answer-rules.json') };
export const completion = load('completion', rules);
const isBoardTool = name => /^(whiteboard|board|show_board)$/i.test(name);
export const transcript = load('transcript', {
  ...rules, './completion': completion, './tools': tools,
  './boards': { isBoardTool, isQuestion: (name, args) => name === 'AskUserQuestion' || (isBoardTool(name) && tools.argsObject(args)?.action === 'ask') },
});
export const turnAnswers = require('./turn-answers.json');
export const trail = load('planTrail', { './tools': tools, './transcript': transcript });
export const goal = load('goal', { './images': load('images'), './tools': tools, './transcript': transcript, './util': { plural: (n, one, many) => `${n} ${n === 1 ? one : many}` } });
export const page = load('workPage', { './images': load('images'), './goal': goal, './planTrail': trail, './tools': tools, './transcript': transcript });
const util = load('util');
export const live = load('liveToolLabel', {
  './tools': tools, './transcript': transcript, './util': util, './tool-presentation.json': require('../../src/lib/tool-presentation.json'),
});
export const woke = load('woke');
export const when = load('when', { './sharedClock': { clock: () => 0 } });
/** Where a chat stands, in words. A chat called `question` has one open; what one needs the person for comes from `now.needs`, as in lib/needs.ts. */
export const said = load('chatState', { './sharedClock': { clock: () => 0, second: () => 0 }, './inboxState': {}, './store': {}, './util': util, './when': when, './workspace': {} });
export const state = load('turnState', {
  './chatState': said, './claude-limit': load('claude-limit'), './needs': { needsYouFor: s => s.info.now?.needs ? said.stateWords(said.stateOf(s.info, {}, 0)) : 'Needs you' }, './onDemand': { onDemand: () => ({ get: () => live, load: async () => live }) }, './tools': tools, './util': util,
  './store': { isBusy: info => /^(running|awaiting_approval|compacting)$/.test(info.status), pendingAsks: id => id === 'question' ? [{}] : [], botById: id => id && { handle: id } },
});
export const words = load('stepWords', { './liveToolLabel': live, './tools': tools, './util': { truncate: (s, n) => s.length > n ? `${s.slice(0, n - 1)}…` : s } });
/** Why a step didn't work out. A bot called `ledger` is here, on a server whose home folder is Ann's. */
export const why = load('stepWhy', { './tools': tools, './store': {
  state: { server: { home: '/home/ann' } }, botById: id => id === 'ledger' ? { name: 'Ledger' } : undefined, plainText: content => content.map(p => p.text ?? '').join('') } });
export const activity = load('activity', { './transcript': transcript });
// What a call that waits for the person says of itself on its card.
const machines = load('machines', { './backend': {}, './util': util });
const server = { state: { jobs: [{ id: 'job_1', name: 'Frost check' }], server: { home: '/home/ann' } } };
export const schedule = load('schedule');
export const ask = load('askWords', { './liveToolLabel': live, './machines': machines, './schedule': schedule, './stepWords': words, './store': server, './tools': tools, './util': util });
