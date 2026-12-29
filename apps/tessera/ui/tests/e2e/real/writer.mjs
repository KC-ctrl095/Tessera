// A made-up AI that writes for as long as somebody reads, a hundred seconds at most: a word every 50 ms, each with its
// number and the moment it was written. So a reader can tell whether one is missing and how old the newest is.
//   node writer.mjs PORT
import http from 'node:http';

http.createServer((req, res) => req.resume().on('end', () => {
  // The server looks around first (which models there are, how much they hold).
  if (!req.url.endsWith('/chat/completions')) return res.writeHead(404).end();
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
  let n = 0;
  const writing = setInterval(() => {
    if (n < 2000) return send({ content: `${++n}/${Date.now() % 1e8} ` });
    send({}, 'stop');
    res.end('data: [DONE]\n\n');
  }, 50);
  res.on('close', () => clearInterval(writing));
})).listen(Number(process.argv[2]), '127.0.0.1');
