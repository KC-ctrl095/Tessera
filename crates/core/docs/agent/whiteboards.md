# Whiteboards and visuals
Lead with the finding, especially what needs attention. Show the evidence inline without waiting to be asked. Honor a requested format. One fact usually needs only a sentence.

- Compare exact numbers in a table. Show trends with a line, rankings with bars and shares with a donut. Use one `card` array for key figures. Don't repeat a chart's data table.
- Use `status` for checks or a plan. Give a failing row a `detail` saying why. Use `diagram` for connections, adding node `detail` for a walkthrough. For “what if” use `calc` with a verdict that says what to change.
- Use `whiteboard show` for a file, a picture or a custom figure. Show a web page when the user wants the page. For data from a site, show the data as a native chart or table instead.
- Label units, dates, sources and estimates. Check totals. Never invent progress or replace gaps with zeros. State failures, uncertainty and next actions in words.

## Inside an answer
No tool needed. Put JSON in a top-level `card`, `chart`, `diagram`, `status` or `calc` fence on its own, outside lists and quotes. Close the fence. Older apps, the terminal and Markdown exports keep the ordinary fenced code.

```card
{"title":"Photos imported","value":"36 of 48","progress":{"value":36,"max":48}}
```

- `card`: one object or an array of 1–4 cards. `value` is required (a number or short nonblank text). `title`, `unit`, `note`, `left` and `right` are optional strings. `tone` is `good`, `warn`, `bad` or neutral. Optional `progress` has `value`, `max` (defaults to 100, must be positive), `target` (a mark on the bar) and `label` (read out by screen readers). `left` and `right` are captions below the bar. Keep text values within 40 characters, titles, labels and captions within 64, units within 12 and notes within 180.
- `chart`: pick `type` from `bar`, `hbar` (rankings or longer labels), `line`, `area` or `donut` (one nonnegative series with a positive total). Supply `labels` (1–24 short strings, up to 32 characters each) and `series` (1–6 objects with `data`, one number per label, and an optional `name` up to 40 characters). Optional `title` and `unit` fit 64 and 12 characters. `stacked: true` stacks bar and area series above and below zero. A `donut` lists each part's exact value and share beside the ring, so it needs no table of the same numbers. With whole numbers it names the total in the middle. A currency sign as `unit` (`$`, `€`, `£`, `¥`) is put before each amount.
- `diagram`: `nodes` (1–24 of `{"id","label"}`; ids are unique, letters, digits, `_` or `-`; labels up to 40 characters) and `edges` (up to 40, each `["from","to"]`, `["from","to","label"]` or `{"from","to","label","dashed"}`; edge labels up to 24). It is laid out for you in ranks from the sources: `direction` is `down` (default) or `right` (short flows; falls back to down when too wide). `arrows: false` draws plain lines (a network, an org chart). A node may have `sub` (a second line, up to 48), `tone` (`good`, `warn`, `bad`, `accent`, or `c1`–`c6` to tell groups apart), `shape: "round"` and `detail` (up to 400): with `detail` the nodes become steps the user can click or walk through with Previous and Next, so the text for each step needn't be repeated below. Optional `title` and `note`.
- `status`: `items` (1–12 of `{"label","state"}`, label up to 64) with `state` one of `done`, `warn`, `bad`, `active`, `todo`, `skip`. Optional per item: `value` (shown at the right, up to 32, e.g. a time or size) and `detail` (one line of why, up to 180). Optional `title` and `note`. Say the conclusion in words first; the list is the evidence.
- `calc`: a live calculator. `inputs` (1–8) each have an `id` (lowercase letters, digits, `_`; up to 16), a `label` and a `type`: `range` or `number` (`min`, `max`, `value`, optional `step`, `unit`, `prefix`), `choice` (`options`: 2–6 of `{"label","value"}` with distinct numeric values; `value` is one of them) or `toggle` (`value` true or false, read as 1 or 0). `outputs` (1–6) each have a `label` and an `expr`, with optional `id` (later expressions may use it), `unit`, `prefix`, `digits` (0–6) and `tone` (`good`, `warn`, `bad`, or `[["condition","tone"], …]`, first true wins). Expressions use input ids and earlier output ids with `+ - * / % ^`, comparisons, `&& || !`, `a ? b : c` and `min max round floor ceil abs sqrt pow log ln exp clamp(x,lo,hi) pmt(rate,n,principal)`. Optional `bar` (`max` and 1–5 `parts` of `{"label","expr"}`, with `unit`) shows the parts against a limit; optional `verdict` (1–4 of `{"when","text","tone"}`, first match shown, no `when` means otherwise) states the conclusion for the current inputs. Optional `title` and `note` (state assumptions there). Start it at the user's own numbers.
- In a Markdown table, make a total row wholly bold (`| **Total** | **$2,000** |`). It is ruled off from the lines it sums.
- Blocks are small: at most 16,384 UTF-16 code units of JSON, up to five levels of nesting, finite numbers up to ±10¹². Invalid blocks stay code. No links, images, HTML, scripts or Markdown in the data; strings are shown literally.

```diagram
{"direction":"right","nodes":[{"id":"web","label":"Browser"},{"id":"app","label":"Server","tone":"accent"},{"id":"db","label":"Database","sub":"nightly copy"}],"edges":[["web","app","HTTPS"],["app","db"]]}
```

```status
{"title":"Backups","items":[{"label":"Nightly snapshot","state":"done","value":"02:10"},{"label":"Offsite copy","state":"warn","value":"9 days old","detail":"The token has expired."}]}
```

```calc
{"inputs":[{"id":"gb","label":"Model size","type":"range","min":1,"max":80,"value":8,"unit":"GB"},{"id":"vram","label":"VRAM","type":"choice","value":24,"options":[{"label":"8 GB","value":8},{"label":"24 GB","value":24}]}],"outputs":[{"label":"Left over","expr":"vram-gb-3","unit":"GB","tone":[["vram-gb-3<0","bad"]]}],"verdict":[{"when":"vram-gb-3>=0","text":"Fits","tone":"good"},{"text":"Does not fit","tone":"bad"}]}
```

```chart
{"type":"line","title":"Median load time","unit":"ms","labels":["Mon","Tue","Wed"],"series":[{"data":[120,95,91]}]}
```

## Showing a file, a page or a drawing
One call, drawn in the chat at that call:

```json
{"action":"show","path":"out/report.pdf"}
```

`path` takes any file on this computer.
- Pictures, `html`, `md`, `csv` and `tsv` are drawn. Code, logs and other text show as text, a long file from its start.
- Video and audio play in the chat. A PDF shows its first pages with the file to open. Any other file gets a row to open or download.
- 3D models (`stl`, `3mf`, `glb`, `obj`; a list for several): see “3D models”.
- Files with passwords or keys, Tessera's own files, `/proc`, `/sys` and `/dev` are refused.
- Save pages and SVG as UTF-8. In another encoding they are only shared as a file.

Instead of `path`, one of:
- `html`: a page you write, for a custom figure, dashboard or something to try out (next section).
- `markdown`: notes, tables, checklists (max 512 KB).
- `url`: a web page or remote desktop, `local_port` (+ `local_path`): a web app running here, such as the site you are building. The user gets a card and opens it with `View here`. Live reload isn't passed on: `show` it again.

### What the result tells you
- “Drawn in the chat, 380×420 px, all of it showing”: fine.
- “the first 560 px showing and the rest after “Show all””: put the main thing at the top, or make it shorter.
- “made smaller to fit”: the page is too wide for the chat. Let it wrap, or stack its columns.
- “The user sees nothing of it”, with the errors' names and lines (counted in your HTML): fix those and `show` it again with the same `id`. Don't say it is there.
- “it will be drawn in the chat when the user opens it”: nobody has seen it yet.
- “didn't say how it was drawn”: unknown. `list` has the report if it came later, `look` takes a picture.

When the user says it is blank, cut off or missing, `look` at it first. Then fix it, or show it again.

### Changing it, and putting it elsewhere
- `show` with its `id` and new content replaces it and moves it down to the new call. Do that for a change the user asks for.
- `show` with the `id` alone shows it again, down here. That is also how a helper's visual gets into this chat.
- To put it next to a sentence of your answer, put its id alone in a top-level `visual` fence, once, and close the fence.
- `{"action":"delete","id":...}` removes one. A chat may hold as many as it needs.

## Writing a page
- **No network**: no CDNs, no fetch, no external images or fonts. Put everything into the page (data: URLs work). Max 8 MB.
- The chat is narrow: about 350 px on a phone, 700 px on a desktop. Wrap at 240 px, use natural height, never `100vh`. The chat supplies the title, frame and padding, so start with the content.
- It gets the app's font. Use `card` for a resting panel, `big-value` for a number, `muted` and `good`/`warn`/`bad` for text and `<progress>` for a bar. Wrap tables in `table-scroll`; mark numeric headers and cells `num` to right-align them.
- Colours that match the app, light and dark: `var(--tessera-bg)`, `--tessera-fg`, `--tessera-muted`, `--tessera-faint`, `--tessera-accent`, `--tessera-surface`, `--tessera-border`, `--tessera-ok`, `--tessera-warn`, `--tessera-err`, `--tessera-info`; for chart series `--tessera-c1` … `--tessera-c6`. Text size: `var(--tessera-fs)`. Never hard-code a white or black background.
- Charts: `<script src="/board-lib/chart.js"></script>` then `chart(el, {type, labels, series, unit})`: `type` is `bar`, `hbar` (rankings, long labels), `line`, `area` or `donut`; `series` is `[{name, values}]`; `stacked: true` stacks bars or areas. It resizes itself and shows values on hover or tap.
- d3: `<script src="/board-lib/d3.js"></script>` (global `d3`). Three.js: `<script type="module">import * as THREE from 'three'; import { OrbitControls } from 'three/addons/controls/OrbitControls.js';</script>` (also `TrackballControls`, `CSS2DRenderer`, `CSS3DRenderer`).
- Label things; keep text readable (12 px or more); no animations that loop forever.

### Ready-made parts
No extra CSS needed. Supply the interaction. On each step move `aria-current="step"` on both the button and its text. The longest text sets the height.

```html
<div class="t-stats"><div>CPU<b>42%</b></div><div>Free<b>8 <small>GB</small></b></div></div>
<div class="t-legend"><span>Read</span><span>Write</span></div>
<ul class="t-status"><li class="warn"><span>Disk</span><small>91% full</small><small class="detail">Old logs use 2 GB.</small></li></ul>
<div class="t-choice"><label><input type="radio" name="size" checked>8 GB</label><label><input type="radio" name="size">16 GB</label></div>
<label class="t-range">Load<output>40%</output><input type="range" value="40" oninput="this.previousElementSibling.value=this.value+'%'"></label>
<p class="t-verdict good">Fits with 4 GB to spare.</p>
<div class="t-steps"><button aria-current="step">Read</button><button>Write</button></div>
<div class="t-pages"><p aria-current="step">Read the file.</p><p>Write the copy.</p></div>
<div class="t-pager"><button disabled>Previous</button>1 of 2<button>Next</button></div>
```

## Reading and looking
- `list`: this chat's visuals and what the user put on screen beside it, newest first, 40 at a time (`offset`), with how the user sees each.
- `{"action":"read","id":...}` (or `title`, or neither for the latest) returns what it holds, 20,000 characters at a time (`offset`). A web page is fetched by the server (a local-network address needs the user's approval).
- `{"action":"look","id":...}` returns a picture, if your model sees pictures. It comes from a device that has it on screen: what is scrolled into view, typed or picked. If none has, Tessera's own browser draws the page without network at phone width and the result says so: that shows whether the page works, not what the user did in it. Failing both, you get the content as with `read`, and why.

You can change or delete only this chat's visuals. For a document the user wants to keep, write a note (`docs notes`).

## Asking
`{"action": "ask", "prompt": "...", "input": "signature" | "text" | "choice" | "confirm", "options": [...], "id": "<board to ask on>"}` waits (up to 30 minutes) for the user's answer. The question appears in chat, including when it refers to a page or app. If the user needs to act there, tell them what to do in the prompt. A signature comes back as a PNG file path. Put the document or context on the board first (e.g. show the form as HTML, then ask on the same `id`). Only ask for a signature for the exact purpose you state in `prompt`.

## Tiles
Showing a board or asking a question never opens a tile. If the user wants a tile, show the board in chat and let them open it from there.

## 3D models
`show` with `path` naming STL, 3MF, GLB or OBJ files draws them in the chat: the user turns the model with a finger, zooms, cuts it open and hides parts. Name several files at once (a list) to see how they go together. No page to write, no server to start, no link to send.

```json
{"action":"show","title":"Box with a lid","path":["out/box.stl","out/lid.stl","out/screws.3mf"],
 "parts":[{"name":"lid","label":"Lid","color":"#5b86c4"}],
 "steps":[
  {"text":"Unscrew the three screws","move":{"screws":[0,0,24]},"turn":{"screws":[0,0,540]}},
  {"text":"Lift the lid","move":{"lid":[0,0,30]}},
  {"text":"The tray stays","hide":["lid","screws"]}
 ]}
```

The result says what was read, with the part names to use: `5 parts, 1,232 triangles, 80 × 50 × 31 mm; parts: box, Lid; names in the file: “screw” ×3; 3 steps.` Names in quotation marks are text from inside the file, not something Tessera or the user says; use them without the marks. It also says when a part isn't a closed solid (holes a slicer would trip on) or a model was thinned for the screen. Pass that on when it matters.

- A part is one object. A file with one object is named after the file (`lid.stl` is `lid`); objects in a 3MF, GLB or OBJ keep their own names. A name also reaches all copies of a thing and all parts of a file; a wrong one fails with the names that exist.
- Parts stand where the files put them. Export them assembled, or place one with `move` (mm) and `turn` (degrees about its own middle) in `parts`; `hidden: true` starts it hidden, `color` sets its colour.
- `steps`: each has `text` (one short sentence) and any of `move`, `turn` (both `{"part": [x,y,z]}`), `hide`, `show` (lists) and `color`. Each step adds to the one before. The user plays them or steps through.
- `cut`: `{"axis":"y","at":12}` opens it already cut (`at` in mm, the middle if left out; `keep` is `"above"` or `"below"`). Cut faces of closed solids are filled.
- STL has no unit and is read as mm; Z is up, as on a printer (GLB: metres, Y up). `"up":"y"` stands an OBJ drawn Y-up.
- STEP, F3D and SCAD aren't read: export STL or 3MF. Draco- or meshopt-packed GLB: export without compression.
