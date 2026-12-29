// An OpenAI-compatible fixture. Nothing from the request is saved or printed.
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';

const answer = 'The moon keeps the same face toward us because it rotates once each time it completes an orbit around the Earth. Its far side gets just as much sunlight as the side we can see.';
const shortAnswer = 'It spins. Same side.';
/** The spoken reply's words (four letters or more, so not "the"): none of them belongs in a message the person sent by talking over it. */
export const replyWords = [...new Set(answer.toLowerCase().match(/[a-z']{4,}/g))];
let mode;
export function setModelScenario(scenario) { mode = scenario; }
export const model = http.createServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return res.writeHead(404).end();
  try {
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 1_000_000) return res.writeHead(413).end();
    }
    const { messages, tools, stream, tool_choice } = JSON.parse(body);
    const user = messages.filter(m => m.role === 'user').at(-1);
    const title = !tools?.length && !messages.some(m => m.role === 'tool');
    if (!stream) return res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: 'A look at the moon' }, finish_reason: 'stop' }] }));
    const names = tools?.map(t => t.function?.name ?? t.name) ?? [];
    const tool = ['bash', 'write', 'web_fetch'].find(name => names.includes(name));
    const ask = mode === 'approval' && user && tool && tool_choice !== 'none' && messages.at(-1)?.role !== 'tool';
    if (mode === 'approval') console.log('approval fixture request', JSON.stringify({ toolNames: names, ask: !!ask }));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    send({ role: 'assistant' });
    const saturn = /\bsaturn\b/i.test(JSON.stringify(user?.content));
    const text = ask ? 'Let me check that for you' : title ? 'A look at the moon' : mode === 'clear' ? shortAnswer
      : saturn ? 'Saturn has bright rings made mostly of ice.' : answer;
    for (const [i, piece] of (text.match(/\S+\s*/g) ?? []).entries()) {
      await sleep(30 + (i * 13) % 31);
      if (res.destroyed) return;
      send({ content: piece });
    }
    if (ask) {
      await sleep(350);
      if (res.destroyed) return;
      // Deny in the UI. If accidentally approved, the command prints a
      // line, the write stays in fixture HOME, and the reserved site cannot resolve.
      const input = tool === 'bash' ? { command: 'printf "fixture check\\n"' } : tool === 'write' ? { path: `${process.env.ROOT}/fixture-check`, content: 'fixture check\n' } : { url: 'https://example.invalid/fixture-check' };
      send({ tool_calls: [{ index: 0, id: 'fixture_check', type: 'function', function: { name: tool, arguments: JSON.stringify(input) } }] });
    }
    send({}, ask ? 'tool_calls' : 'stop');
    res.end('data: [DONE]\n\n');
  } catch { if (!res.headersSent) res.writeHead(400); res.end(); }
});
