//! Markdown → styled, pre-wrapped terminal lines.

use pulldown_cmark::{Alignment, CodeBlockKind, Event, HeadingLevel, Options, Parser, Tag, TagEnd};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};

use super::text::{self, Align, span};
use super::theme::Theme;

/// Render Markdown to lines no wider than `width` cells.
pub fn render(md: &str, width: usize, theme: &Theme) -> Vec<Line<'static>> {
    let mut r = Renderer::new(width.max(8), theme);
    for ev in parser(md) {
        r.event(ev);
    }
    r.finish()
}

fn parser(md: &str) -> Parser<'_> {
    #[cfg(test)]
    tests::RENDERED.with(|n| n.set(n.get() + md.len()));
    let opts = Options::ENABLE_TABLES | Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TASKLISTS;
    Parser::new_ext(md, opts)
}

/// As an answer stands in the transcript: two cells in.
pub fn indented(mut l: Line<'static>) -> Line<'static> {
    if !l.spans.is_empty() {
        l.spans.insert(0, Span::raw("  "));
    }
    l
}

/// A text that grows at its end, rendered (and `indented`) as it comes: what
/// can't change any more stays, instead of all of it being rendered again.
///
/// Markdown is read line by line, and the next block closes the one before.
/// So only the last block can still change (a list goes on after a blank
/// line), and each round starts again where that one starts.
#[derive(Default)]
pub struct Growing {
    /// As the renderer left them, blank ones at the end too.
    out: Vec<Line<'static>>,
    /// Without those: what is shown.
    shown: usize,
    /// How much of the text this is, and at which width and in which colours.
    upto: usize,
    look: (usize, u64),
    /// The start of the last block, in the text and in `out`, and whether
    /// a blank line goes above it.
    last: (usize, usize, bool),
    /// A link's address may stand further down (`[name]: address`) and
    /// changes what is above it: such a text is rendered whole.
    addresses: bool,
}

impl Growing {
    pub fn lines(&self) -> &[Line<'static>] {
        &self.out[..self.shown]
    }

    /// `md` is the text of the time before and what came since, up to the end
    /// of a line.
    pub fn go_on(&mut self, md: &str, width: usize, theme: &Theme) {
        let look = (width, theme.cache_key());
        if self.look != look || md.len() < self.upto {
            *self = Self {
                look,
                ..Self::default()
            };
        } else if md.len() == self.upto {
            return;
        }
        self.upto = md.len();
        let mut events = parser(&md[self.last.0..]);
        if self.addresses || events.reference_definitions().iter().next().is_some() {
            self.addresses = true;
            if self.last.0 > 0 {
                self.last = Default::default();
                events = parser(md);
            }
        }
        let (from, above, blank) = self.last;
        let mut r = Renderer::new(width.max(8), theme);
        r.out = std::mem::take(&mut self.out);
        r.out.truncate(above);
        r.pending_blank = blank;
        let mut depth = 0;
        for (ev, at) in events.into_offset_iter() {
            if depth == 0 {
                let line = md[..from + at.start]
                    .rfind(['\n', '\r'])
                    .map_or(0, |n| n + 1);
                self.last = (line, r.out.len(), r.pending_blank);
            }
            match &ev {
                Event::Start(_) => depth += 1,
                Event::End(_) => depth -= 1,
                _ => {}
            }
            r.event(ev);
        }
        r.close();
        self.out = r.out;
        self.shown = shown(&self.out);
        for l in &mut self.out[above..] {
            *l = indented(std::mem::take(l));
        }
    }
}

/// How many lines are left without the blank ones at the end.
fn shown(lines: &[Line<'_>]) -> usize {
    let blank = |l: &Line<'_>| l.spans.iter().all(|s| s.content.trim().is_empty());
    lines.iter().rposition(|l| !blank(l)).map_or(0, |n| n + 1)
}

enum Container {
    Quote,
    Item {
        marker: Vec<Span<'static>>,
        indent: usize,
        first: bool,
    },
}

struct Table {
    aligns: Vec<Alignment>,
    rows: Vec<Vec<Vec<Span<'static>>>>,
    row: Vec<Vec<Span<'static>>>,
    header: bool,
}

struct Renderer<'t> {
    width: usize,
    theme: &'t Theme,
    out: Vec<Line<'static>>,
    inline: Vec<Span<'static>>,
    styles: Vec<Style>,
    containers: Vec<Container>,
    lists: Vec<Option<u64>>,
    pending_blank: bool,
    code: Option<(String, String)>,
    table: Option<Table>,
    links: Vec<(String, usize)>,
    heading: Option<u8>,
}

impl<'t> Renderer<'t> {
    fn new(width: usize, theme: &'t Theme) -> Self {
        Self {
            width,
            theme,
            out: Vec::new(),
            inline: Vec::new(),
            styles: Vec::new(),
            containers: Vec::new(),
            lists: Vec::new(),
            pending_blank: false,
            code: None,
            table: None,
            links: Vec::new(),
            heading: None,
        }
    }

    fn style(&self) -> Style {
        self.styles
            .iter()
            .fold(Style::new(), |acc, s| acc.patch(*s))
    }

    fn push_text(&mut self, t: &str, style: Style) {
        if t.is_empty() {
            return;
        }
        let t = text::sanitize(t);
        match self.inline.last_mut() {
            Some(last) if last.style == style => last.content.to_mut().push_str(&t),
            _ => self.inline.push(span(t.into_owned(), style)),
        }
    }

    /// Prefixes for the next block's first and continuation lines.
    fn prefixes(&mut self) -> (Vec<Span<'static>>, Vec<Span<'static>>) {
        let faint = self.theme.hairline();
        let mut first = Vec::new();
        let mut cont = Vec::new();
        for c in self.containers.iter_mut() {
            match c {
                Container::Quote => {
                    first.push(span("▏ ", faint));
                    cont.push(span("▏ ", faint));
                }
                Container::Item {
                    marker,
                    indent,
                    first: is_first,
                } => {
                    if *is_first {
                        first.extend(marker.iter().cloned());
                        *is_first = false;
                    } else {
                        first.push(Span::raw(" ".repeat(*indent)));
                    }
                    cont.push(Span::raw(" ".repeat(*indent)));
                }
            }
        }
        (first, cont)
    }

    fn blank(&mut self) {
        let faint = self.theme.hairline();
        let bars: Vec<Span<'static>> = self
            .containers
            .iter()
            .filter(|c| matches!(c, Container::Quote))
            .map(|_| span("▏", faint))
            .collect();
        self.out.push(Line::from(bars));
    }

    fn flush_inline(&mut self) {
        if self.inline.iter().all(|s| s.content.trim().is_empty()) {
            self.inline.clear();
            return;
        }
        let spans = std::mem::take(&mut self.inline);
        let (first, cont) = self.prefixes();
        let lines = text::wrap_spans(&spans, self.width, &first, &cont);
        self.out.extend(lines);
    }

    fn begin_block(&mut self) {
        self.flush_inline();
        if self.pending_blank && !self.out.is_empty() {
            self.blank();
        }
        self.pending_blank = false;
    }

    fn event(&mut self, ev: Event<'_>) {
        if let Some((_, buf)) = self.code.as_mut() {
            match ev {
                Event::Text(t) => {
                    buf.push_str(&t);
                    return;
                }
                Event::End(TagEnd::CodeBlock) => {}
                _ => return,
            }
        }
        match ev {
            Event::Start(tag) => self.start(tag),
            Event::End(tag) => self.end(tag),
            Event::Text(t) => {
                let s = self.style();
                self.push_text(&t, s);
            }
            Event::Code(t) => {
                let s = self.style().patch(self.theme.code());
                self.push_text(&t, s);
            }
            Event::InlineMath(t) | Event::DisplayMath(t) => {
                let s = self.style().patch(self.theme.code());
                self.push_text(&t, s);
            }
            Event::Html(t) | Event::InlineHtml(t) => {
                let s = self.style().patch(self.theme.dim());
                self.push_text(t.trim_end_matches('\n'), s);
                if t.ends_with('\n') {
                    self.push_text("\n", s);
                }
            }
            // Models use single newlines as line breaks (lists of values,
            // addresses, verse); keep them rather than reflowing.
            Event::SoftBreak => {
                let s = self.style();
                self.push_text("\n", s);
            }
            Event::HardBreak => {
                let s = self.style();
                self.push_text("\n", s);
            }
            Event::Rule => {
                self.begin_block();
                let (first, _) = self.prefixes();
                let used: usize = first.iter().map(|s| text::width(&s.content)).sum();
                let mut spans = first;
                spans.push(span(
                    "─".repeat(self.width.saturating_sub(used).min(80)),
                    self.theme.hairline(),
                ));
                self.out.push(Line::from(spans));
                self.pending_blank = true;
            }
            Event::FootnoteReference(l) => {
                let s = self.style().patch(self.theme.dim());
                self.push_text(&format!("[^{l}]"), s);
            }
            Event::TaskListMarker(checked) => {
                let (mark, style) = if checked {
                    ("■ ", self.theme.success())
                } else {
                    ("□ ", self.theme.faint())
                };
                let in_bullets = matches!(self.lists.last(), Some(None));
                if let Some(Container::Item { marker, indent, .. }) = self.containers.last_mut() {
                    if in_bullets {
                        *marker = vec![span(mark, style)];
                        *indent = 2;
                    } else {
                        marker.push(span(mark, style));
                        *indent += 2;
                    }
                }
            }
        }
    }

    fn start(&mut self, tag: Tag<'_>) {
        match tag {
            Tag::Paragraph => self.begin_block(),
            Tag::Heading { level, .. } => {
                self.begin_block();
                if !self.out.is_empty()
                    && !self.out.last().is_some_and(|l| {
                        l.spans
                            .iter()
                            .all(|s| s.content.trim().is_empty() || s.content.trim() == "▏")
                    })
                {
                    self.blank();
                }
                let n = match level {
                    HeadingLevel::H1 => 1,
                    HeadingLevel::H2 => 2,
                    HeadingLevel::H3 => 3,
                    HeadingLevel::H4 => 4,
                    HeadingLevel::H5 => 5,
                    HeadingLevel::H6 => 6,
                };
                self.heading = Some(n);
                self.styles.push(self.theme.heading(n));
            }
            Tag::BlockQuote(_) => {
                self.begin_block();
                self.containers.push(Container::Quote);
                self.styles.push(self.theme.muted());
            }
            Tag::CodeBlock(kind) => {
                self.begin_block();
                let lang = match kind {
                    CodeBlockKind::Fenced(l) => {
                        l.split([',', ' ']).next().unwrap_or("").trim().to_string()
                    }
                    CodeBlockKind::Indented => String::new(),
                };
                self.code = Some((lang, String::new()));
            }
            Tag::HtmlBlock => self.begin_block(),
            Tag::List(start) => {
                if self.lists.is_empty() {
                    self.begin_block();
                } else {
                    self.flush_inline();
                }
                self.lists.push(start);
            }
            Tag::Item => {
                self.flush_inline();
                if self.pending_blank && !self.out.is_empty() {
                    self.blank();
                }
                self.pending_blank = false;
                let depth = self.lists.len().saturating_sub(1);
                let (marker, style) = match self.lists.last_mut() {
                    Some(Some(n)) => {
                        let m = format!("{n}. ");
                        *n += 1;
                        (m, self.theme.dim())
                    }
                    _ => {
                        let b = ["•", "◦", "▪", "‣"][depth % 4];
                        (format!("{b} "), self.theme.dim())
                    }
                };
                let indent = text::width(&marker);
                self.containers.push(Container::Item {
                    marker: vec![span(marker, style)],
                    indent,
                    first: true,
                });
            }
            Tag::Table(aligns) => {
                self.begin_block();
                self.table = Some(Table {
                    aligns,
                    rows: Vec::new(),
                    row: Vec::new(),
                    header: false,
                });
            }
            Tag::TableHead => {
                if let Some(t) = self.table.as_mut() {
                    t.row.clear();
                    t.header = true;
                }
            }
            Tag::TableRow => {
                if let Some(t) = self.table.as_mut() {
                    t.row.clear();
                }
            }
            Tag::TableCell => self.inline.clear(),
            Tag::Emphasis => self
                .styles
                .push(Style::new().add_modifier(Modifier::ITALIC)),
            Tag::Strong => self.styles.push(Style::new().add_modifier(Modifier::BOLD)),
            Tag::Strikethrough => self
                .styles
                .push(Style::new().add_modifier(Modifier::CROSSED_OUT)),
            Tag::Link { dest_url, .. } => {
                self.links.push((dest_url.to_string(), self.inline.len()));
                self.styles.push(self.theme.link());
            }
            Tag::Image { dest_url, .. } => {
                let s = self.style().patch(self.theme.dim());
                self.push_text("[image: ", s);
                self.links.push((dest_url.to_string(), usize::MAX));
                self.styles.push(self.theme.dim());
            }
            _ => {}
        }
    }

    fn end(&mut self, tag: TagEnd) {
        match tag {
            TagEnd::Paragraph => {
                self.flush_inline();
                self.pending_blank = true;
            }
            TagEnd::Heading(_) => {
                self.styles.pop();
                if self.heading.take() == Some(1) {
                    // Nothing extra: bold accent already stands out.
                }
                self.flush_inline();
                self.pending_blank = true;
            }
            TagEnd::BlockQuote(_) => {
                self.flush_inline();
                self.styles.pop();
                self.containers.pop();
                self.pending_blank = true;
            }
            TagEnd::CodeBlock => {
                if let Some((lang, body)) = self.code.take() {
                    self.code_block(&lang, &body);
                }
                self.pending_blank = true;
            }
            TagEnd::HtmlBlock => {
                self.flush_inline();
                self.pending_blank = true;
            }
            TagEnd::List(_) => {
                self.flush_inline();
                self.lists.pop();
                if self.lists.is_empty() {
                    self.pending_blank = true;
                }
            }
            TagEnd::Item => {
                self.flush_inline();
                // An item that produced no lines still consumed its marker slot.
                if let Some(Container::Item { first: true, .. }) = self.containers.last() {
                    let (first, _) = self.prefixes();
                    self.out.push(Line::from(first));
                }
                self.containers.pop();
            }
            TagEnd::TableCell => {
                let cell = std::mem::take(&mut self.inline);
                if let Some(t) = self.table.as_mut() {
                    t.row.push(cell);
                }
            }
            TagEnd::TableHead | TagEnd::TableRow => {
                if let Some(t) = self.table.as_mut() {
                    let row = std::mem::take(&mut t.row);
                    t.rows.push(row);
                }
            }
            TagEnd::Table => {
                if let Some(t) = self.table.take() {
                    self.render_table(t);
                }
                self.pending_blank = true;
            }
            TagEnd::Emphasis | TagEnd::Strong | TagEnd::Strikethrough => {
                self.styles.pop();
            }
            TagEnd::Link => {
                self.styles.pop();
                if let Some((url, start)) = self.links.pop() {
                    let label: String = self
                        .inline
                        .get(start.min(self.inline.len())..)
                        .unwrap_or(&[])
                        .iter()
                        .map(|s| s.content.as_ref())
                        .collect();
                    let shown = url.trim_start_matches("mailto:");
                    if !url.is_empty()
                        && !url.starts_with('#')
                        && label.trim() != shown
                        && label.trim() != url
                    {
                        let s = self.theme.dim();
                        self.push_text(&format!(" ({url})"), s);
                    }
                }
            }
            TagEnd::Image => {
                self.styles.pop();
                let s = self.style().patch(self.theme.dim());
                self.links.pop();
                self.push_text("]", s);
            }
            _ => {}
        }
    }

    /// A fenced block: with stone surfaces, a sunken slab with its language
    /// on top (as in the apps); otherwise a hairline frame.
    fn code_block(&mut self, lang: &str, body: &str) {
        let (first, cont) = self.prefixes();
        let body = body.strip_suffix('\n').unwrap_or(body);
        let style = self.theme.code_block();
        if self.theme.surfaces() {
            let used: usize = cont.iter().map(|s| text::width(&s.content)).sum();
            let w = self.width.saturating_sub(used).max(4);
            let slab = self.theme.bg(super::theme::Tok::CodeBg);
            let pad = |mut spans: Vec<Span<'static>>, used: usize| {
                if used < w {
                    spans.push(span(" ".repeat(w - used), slab));
                }
                spans
            };
            // The label row doubles as the slab's top padding.
            let mut top = first;
            let label = if lang.is_empty() {
                String::new()
            } else {
                format!(" {lang}")
            };
            let lw = text::width(&label);
            top.extend(pad(vec![span(label, self.theme.faint().patch(slab))], lw));
            self.out.push(Line::from(top));
            let inner = w.saturating_sub(2).max(2);
            for raw in body.split('\n') {
                let clean = text::sanitize(raw);
                let clean = clean.trim_end_matches('\r');
                for l in text::hard_wrap(clean, style, inner, &[], &[]) {
                    let lw = text::line_width(&l);
                    let mut spans = cont.clone();
                    let mut row = vec![span(" ", slab)];
                    row.extend(l.spans);
                    spans.extend(pad(row, lw + 1));
                    self.out.push(Line::from(spans));
                }
            }
            let mut bottom = cont;
            bottom.extend(pad(Vec::new(), 0));
            self.out.push(Line::from(bottom));
            return;
        }
        let faint = self.theme.hairline();
        let mut top = first;
        top.push(span("╭─", faint));
        if !lang.is_empty() {
            top.push(span(" ", faint));
            top.push(span(lang.to_string(), self.theme.faint()));
        }
        self.out.push(Line::from(top));
        let mut gutter = cont.clone();
        gutter.push(span("│ ", faint));
        for raw in body.split('\n') {
            let clean = text::sanitize(raw);
            let clean = clean.trim_end_matches('\r');
            self.out
                .extend(text::hard_wrap(clean, style, self.width, &gutter, &gutter));
        }
        let mut bottom = cont;
        bottom.push(span("╰─", faint));
        self.out.push(Line::from(bottom));
    }

    fn render_table(&mut self, t: Table) {
        let faint = self.theme.hairline();
        let ncols = t.rows.iter().map(|r| r.len()).max().unwrap_or(0);
        if ncols == 0 {
            return;
        }
        let (first, cont) = self.prefixes();
        let prefix_w: usize = cont.iter().map(|s| text::width(&s.content)).sum();
        let sep_w = 3 * (ncols - 1);
        let avail = self.width.saturating_sub(prefix_w + sep_w).max(ncols);
        let cell_w =
            |c: &Vec<Span<'static>>| c.iter().map(|s| text::width(&s.content)).sum::<usize>();
        let mut widths = vec![1usize; ncols];
        for row in &t.rows {
            for (i, c) in row.iter().enumerate() {
                widths[i] = widths[i].max(cell_w(c));
            }
        }
        // Shrink the widest columns until the table fits.
        while widths.iter().sum::<usize>() > avail {
            let (i, w) = widths
                .iter()
                .enumerate()
                .max_by_key(|(_, w)| **w)
                .map(|(i, w)| (i, *w))
                .unwrap_or((0, 1));
            if w <= 3 {
                break;
            }
            widths[i] = w - 1;
        }
        let align = |i: usize| match t.aligns.get(i) {
            Some(Alignment::Right) => Align::Right,
            Some(Alignment::Center) => Align::Center,
            _ => Align::Left,
        };
        let mut first_line = Some(first);
        let header_rows = usize::from(t.header);
        for (ri, row) in t.rows.iter().enumerate() {
            let is_header = ri < header_rows;
            let cells: Vec<Vec<Line<'static>>> = (0..ncols)
                .map(|i| {
                    let mut spans = row.get(i).cloned().unwrap_or_default();
                    if is_header {
                        // Small caps, quiet: as the apps' table heads.
                        for s in spans.iter_mut() {
                            s.content = s.content.to_uppercase().into();
                            s.style = s.style.patch(self.theme.dim());
                        }
                    }
                    text::wrap_spans(&spans, widths[i], &[], &[])
                })
                .collect();
            let height = cells.iter().map(Vec::len).max().unwrap_or(1);
            for li in 0..height {
                let mut spans = first_line.take().unwrap_or_else(|| cont.clone());
                for (ci, cell) in cells.iter().enumerate() {
                    if ci > 0 {
                        spans.push(span(" │ ", faint));
                    }
                    let line = cell.get(li).cloned().unwrap_or_default();
                    spans.extend(text::pad_line(line, widths[ci], align(ci)).spans);
                }
                self.out.push(Line::from(spans));
            }
            if is_header {
                let mut spans = cont.clone();
                let rule: Vec<String> = widths.iter().map(|w| "─".repeat(*w)).collect();
                spans.push(span(rule.join("─┼─"), faint));
                self.out.push(Line::from(spans));
            }
        }
    }

    fn close(&mut self) {
        if let Some((lang, body)) = self.code.take() {
            // Unterminated fence (e.g. still streaming).
            self.code_block(&lang, &body);
        }
        if let Some(t) = self.table.take() {
            self.render_table(t);
        }
        self.flush_inline();
    }

    fn finish(mut self) -> Vec<Line<'static>> {
        self.close();
        self.out.truncate(shown(&self.out));
        self.out
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::tui::text::{line_text, line_width};
    use crate::tui::theme::{Depth, ThemePref};

    thread_local! {
        /// Bytes of Markdown rendered on this thread.
        pub(crate) static RENDERED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    }

    fn plain(md: &str, width: usize) -> Vec<String> {
        render(md, width, &Theme::test())
            .iter()
            .map(line_text)
            .collect()
    }

    /// Whatever stands in an answer and wherever it stops for a moment: what
    /// was rendered as it came is what the whole text gives.
    #[test]
    fn a_growing_text_looks_like_the_whole_one() {
        const BLOCKS: [&str; 49] = [
            // A line may also end with "\r" alone, or with both.
            "one\r\rtwo",
            "- one\r- two\r\r```\rx\r\r```\rlast",
            "one\r\n\r\n  two\r\n- three",
            "Plain words, `code`, **bold** and a [link](https://example.org).",
            "A longer paragraph that has to be wrapped at most of the widths, with ünï ✓ 漢字 in it.",
            "# Heading",
            "## Two\ntext right below",
            "text\n===",
            "text\n---",
            "- one\n- two\n- three",
            "- one\n\n- two",
            "- a\n\n  b\n\n      c",
            "- a\n  - b\n    - c\n\n      d",
            "* star\n+ plus",
            "1. first\n2. second",
            "1. a\n\n1. b",
            "10. ten\n11. eleven",
            "- [ ] open\n- [x] done",
            "- ```\n  x\n\n  y\n  ```",
            "- a\n\n\n\nb",
            "   - three\n   - four",
            "  - two\n     - five",
            "- a\nlazy",
            "-",
            "#",
            "1.",
            "```rust\nfn a() {}\n\nfn b() {}\n```",
            "````md\n```\ninner\n\n```\n````",
            "~~~\ntext\n\n~~~",
            "```\nnever closed\n\n- not a list",
            "    indented code\n\n    more of it",
            "\ttab",
            "> quote\n> more",
            "> quote\nlazy",
            "> - a\n>\n> - b",
            "> ```\n> x\n\ny",
            "| a | b |\n|---|--:|\n| 1 | 22 |\n| 333 | |",
            "a | b\n--|--",
            "---",
            "***\ntext",
            "<div>\nhtml\n</div>",
            "<!-- a\n\nb -->",
            "<pre>\nx\n\ny\n</pre>",
            "<b>x</b> inline &amp; more  \nbreak",
            "![picture](x.png)",
            "see [name] and [other][name]",
            "[name]: https://example.org/a",
            "- [name]: https://example.org/b",
            "\\\n\\",
        ];
        const BETWEEN: [&str; 4] = ["\n\n", "\n\n", "\n", "\n\n\n"];
        let themes = [
            Theme::test(),
            Theme::new(Depth::None, ThemePref::Dark, None),
        ];
        let mut seed = 7u64;
        let mut pick = |n: usize| {
            seed = seed
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            (seed >> 33) as usize % n
        };
        for round in 0..3000 {
            // Addresses change what is above them; most answers have none.
            let kinds = if round % 4 == 0 { 49 } else { 45 };
            let mut md = String::new();
            for _ in 0..1 + pick(9) {
                md += BLOCKS[pick(kinds)];
                md += BETWEEN[pick(4)];
            }
            let (width, theme) = (10 + pick(70), &themes[pick(2)]);
            let mut text = Growing::default();
            for (end, _) in md.match_indices('\n') {
                if pick(3) == 0 {
                    continue;
                }
                let so_far = &md[..end + 1];
                text.go_on(so_far, width, theme);
                let whole: Vec<_> = render(so_far, width, theme)
                    .into_iter()
                    .map(indented)
                    .collect();
                assert_eq!(text.lines(), whole, "width {width}: {so_far:?}");
            }
        }
    }

    /// A fence that comes in pieces takes the last paragraph back; another
    /// width or other colours are another picture.
    #[test]
    fn a_growing_text_starts_over_when_it_has_to() {
        let (theme, other) = (
            Theme::test(),
            Theme::new(Depth::None, ThemePref::Dark, None),
        );
        let mut text = Growing::default();
        for (md, width, theme) in [
            ("- a\n\n- b\n\nwords `c`\n\n", 30, &theme),
            ("- a\n\n- b\n\n", 30, &theme),
            ("- a\n\n- b\n\n- c\n\n", 30, &theme),
            ("- a\n\n- b\n\n- c\n\n", 12, &theme),
            ("- a\n\n- b\n\n- c\n\n`d`\n\n", 12, &other),
        ] {
            text.go_on(md, width, theme);
            let whole = render(md, width, theme).into_iter().map(indented);
            assert_eq!(text.lines(), whole.collect::<Vec<_>>(), "{md:?}");
        }
    }

    #[test]
    fn paragraphs_wrap_and_separate() {
        let l = plain("Hello world, this is a paragraph.\n\nSecond one.", 16);
        assert_eq!(
            l,
            vec!["Hello world,", "this is a", "paragraph.", "", "Second one."]
        );
    }

    #[test]
    fn soft_breaks_are_kept() {
        assert_eq!(plain("1\n2\n3", 20), vec!["1", "2", "3"]);
        assert_eq!(plain("- a\n  still a", 20), vec!["• a", "  still a"]);
    }

    #[test]
    fn inline_styles() {
        let lines = render("a **bold** and *it* and `code`", 80, &Theme::test());
        assert_eq!(lines.len(), 1);
        let spans = &lines[0].spans;
        assert!(
            spans
                .iter()
                .any(|s| s.content == "bold" && s.style.add_modifier.contains(Modifier::BOLD))
        );
        assert!(
            spans
                .iter()
                .any(|s| s.content == "it" && s.style.add_modifier.contains(Modifier::ITALIC))
        );
        assert!(
            spans
                .iter()
                .any(|s| s.content == "code" && s.style == Theme::test().code())
        );
    }

    #[test]
    fn code_block_hard_wraps_and_labels() {
        let md = "```rust\nfn main() { println!(\"a very long line that must wrap\"); }\n\tindented\n```";
        // Stone surfaces: a slab with the language on top, padded to width.
        let l = plain(md, 24);
        assert_eq!(l[0].trim_end(), " rust");
        assert!(l[1].starts_with(" fn main()"), "{l:?}");
        assert!(l.iter().any(|x| x.trim_end() == "     indented"), "{l:?}");
        for line in render(md, 24, &Theme::test()) {
            assert_eq!(line_width(&line), 24);
        }
        // Without surfaces: a hairline frame.
        let t = Theme::new(Depth::True, ThemePref::Auto, None);
        let l: Vec<String> = render(md, 24, &t).iter().map(line_text).collect();
        assert_eq!(l[0], "╭─ rust");
        assert!(l[1].starts_with("│ fn main()"));
        assert!(l.iter().any(|x| x == "│     indented"), "{l:?}");
        assert_eq!(l.last().unwrap(), "╰─");
        for line in render(md, 24, &t) {
            assert!(line_width(&line) <= 24);
        }
    }

    #[test]
    fn lists_indent_properly() {
        let md = "- one\n- two is a longer item that wraps\n  - nested\n1. first\n2. second";
        let l = plain(md, 20);
        assert_eq!(l[0], "• one");
        assert_eq!(l[1], "• two is a longer");
        assert_eq!(l[2], "  item that wraps");
        assert_eq!(l[3], "  ◦ nested");
        assert!(l.contains(&"1. first".to_string()), "{l:?}");
        assert!(l.contains(&"2. second".to_string()), "{l:?}");
    }

    #[test]
    fn ordered_list_start_and_tasks() {
        let l = plain("3. c\n4. d", 20);
        assert_eq!(l, vec!["3. c", "4. d"]);
        let l = plain("- [x] done\n- [ ] todo", 20);
        assert_eq!(l, vec!["■ done", "□ todo"]);
    }

    #[test]
    fn quotes_and_headings() {
        let l = plain("# Title\n\ntext\n\n> quoted words here", 40);
        assert_eq!(l, vec!["Title", "", "text", "", "▏ quoted words here"]);
    }

    #[test]
    fn links_show_url() {
        let l = plain("see [docs](https://x.dev/d) and <https://y.dev>", 80);
        assert_eq!(l, vec!["see docs (https://x.dev/d) and https://y.dev"]);
    }

    #[test]
    fn tables_align() {
        let md = "| name | n |\n|---|--:|\n| alpha | 1 |\n| b | 22 |";
        let l = plain(md, 40);
        assert_eq!(l[0], "NAME  │  N");
        assert_eq!(l[1], "──────┼───");
        assert_eq!(l[2], "alpha │  1");
        assert_eq!(l[3], "b     │ 22");
    }

    #[test]
    fn wide_table_shrinks() {
        let md = "| a | b |\n|---|---|\n| aaaaaaaaaaaaaaaaaaaa | bbbbbbbbbbbbbbbbbbbbbbbb |";
        for line in render(md, 20, &Theme::test()) {
            assert!(line_width(&line) <= 20, "{:?}", line_text(&line));
        }
    }

    #[test]
    fn cjk_paragraph_fits() {
        for line in render(
            "这是一个很长的中文段落，用来测试换行是否正确处理宽字符。",
            12,
            &Theme::test(),
        ) {
            assert!(line_width(&line) <= 12);
        }
    }

    #[test]
    fn unterminated_fence_and_rule() {
        let t = Theme::new(Depth::True, ThemePref::Auto, None);
        let l: Vec<String> = render("```\ncode", 20, &t).iter().map(line_text).collect();
        assert_eq!(l, vec!["╭─", "│ code", "╰─"]);
        let l = plain("a\n\n---\n\nb", 10);
        assert_eq!(l, vec!["a", "", "──────────", "", "b"]);
    }

    #[test]
    fn odd_input_does_not_panic() {
        for md in [
            "",
            "\n\n",
            "* ",
            "> ",
            "|",
            "```",
            "- [ ]",
            "#",
            "1.",
            "<div>x</div>",
            "![img](x.png)",
            "\t\tx",
            "a\u{0}b",
        ] {
            for w in [0, 1, 5, 80] {
                let _ = render(md, w, &Theme::test());
            }
        }
    }
}
