// Unit checks for renderMarkdown with Chromium's DOM. The strings are never inserted into the page.
import { APP, check, device, finish, run } from "./cdp.mjs";

const cases = [
  ["markdown and safe links survive", '**Ready**. [Guide](https://example.test/guide "Read me")', '<p><strong>Ready</strong>. <a href="https://example.test/guide" title="Read me" target="_blank" rel="noopener noreferrer">Guide</a></p>\n'],
  ["script tags and event attributes are removed", '<script>void 0</script>\n\n<strong onclick="void 0">Ready</strong>', '<p><strong>Ready</strong></p>\n'],
  ["only allowed link schemes survive", '[Script](javascript:void%200) [Data](data:text/plain,hello) <a href="javascript:void 0">HTML</a> [Jump](#next)', '<p><a target="_blank" rel="noopener noreferrer">Script</a> <a target="_blank" rel="noopener noreferrer">Data</a> <a target="_blank" rel="noopener noreferrer">HTML</a> <a href="#next" target="_blank" rel="noopener noreferrer">Jump</a></p>\n'],
  ["forbidden tags are removed", '<style>p { color: red }</style>\n<form><input><button>Go</button><textarea></textarea><select></select></form>\n<map><area></map><iframe></iframe><svg></svg><math></math>', 'Go\n'],
  ["only allowed attributes and renderer classes survive", '<span style="color:red" id="sample" name="sample" usemap="#map" data-test="yes" aria-label="label" class="card language-js hljs-keyword">Text</span>', '<p><span class="language-js hljs-keyword">Text</span></p>\n'],
  ["remote and non-image sources are replaced with alt text", '![Map](https://example.test/map.png) <img src="data:text/plain,hello" alt=" Note "> <img src="https://example.test/no-alt.png">', '<p>[Map] [Note] </p>\n'],
  ["inline raster images still have a source", '<img alt="Dot" src="data:image/png;base64,iVBORw0KGgo=">', '<img alt="Dot" src="data:image/png;base64,iVBORw0KGgo=">'],
];

run(async () => {
  const p = await device(APP + 'index.html');
  const outputs = await p.eval(`__mod('lib/markdown.ts').then(({ renderMarkdown }) => ${JSON.stringify(cases.map(([, input]) => input))}.map(renderMarkdown))`);
  console.log('Sanitized HTML:', JSON.stringify(outputs));
  cases.forEach(([name, , expected], i) => check(outputs[i] === expected, name, { actual: outputs[i], expected }));
  const long = await p.eval(`__mod('lib/markdown.ts').then(({ enhance, renderMarkdown }) => {
    const box = document.createElement('div'), t0 = performance.now();
    box.innerHTML = renderMarkdown('| Name | Size | Price |\\n| --- | --- | --- |\\n| One | +' + ' '.repeat(300) + '1x | 12.50 |\\n| Two | 3 | 4 |\\n');
    enhance(box, false, true);
    return { ms: Math.round(performance.now() - t0), right: [...box.querySelectorAll('th')].map((c) => c.classList.contains('num')).join() };
  })`);
  check(long.ms < 500 && long.right === 'false,false,true', 'a table with a long cell of spaces is drawn at once', long);
  await p.close();
  finish();
});
