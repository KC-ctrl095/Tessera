//! `whiteboard show` with a `path`: any file the way the chat can show it. A
//! picture, a page, formatted text or a 3D model is drawn in the chat;
//! everything else (video, audio, documents, archives) is shared there.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use base64::Engine as _;
use serde_json::Value;
use tessera_proto::{BoardContent, SharedFile};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

use super::{ToolCtx, share};

/// Larger pictures and pages are shared as files.
const MAX_PICTURE: u64 = 10 << 20;
const MAX_PAGE: u64 = 8 << 20;
/// Larger text is shared as a file; of the rest this much is shown.
const MAX_TEXT: u64 = 20 << 20;
const TEXT_LINES: usize = 400;
const TEXT_BYTES: usize = 60_000;
const MARKDOWN_BYTES: usize = 400_000;
const TABLE_ROWS: usize = 200;
const TABLE_COLUMNS: usize = 20;
const CELL_CHARS: usize = 200;
/// Pages of a PDF drawn as pictures, how wide, and how long that may take.
const PDF_PAGES: usize = 3;
const PDF_WIDTH: u32 = 1000;
const PDF_TIMEOUT: Duration = Duration::from_secs(8);
const MAX_PDF: u64 = 50 << 20;

/// What to show for the files a call named.
pub(super) struct Shown {
    /// Drawn in the chat.
    pub content: Option<BoardContent>,
    /// Shared in the chat.
    pub file: Option<SharedFile>,
    /// What the agent should know about it.
    pub note: Option<String>,
}

impl Shown {
    fn drawn(content: BoardContent, note: Option<String>) -> Self {
        Shown {
            content: Some(content),
            file: None,
            note,
        }
    }
}

/// The files `path` names: one, or a list.
pub(super) fn paths(args: &Value, ctx: &ToolCtx) -> Vec<PathBuf> {
    let given = args.get("path").filter(|v| !v.is_null());
    let given = given.or_else(|| args.get("image_path"));
    let one = |v: &Value| {
        v.as_str()
            .map(str::trim)
            .filter(|p| !p.is_empty())
            .map(|p| ctx.resolve(p))
    };
    match given {
        Some(Value::Array(list)) => list.iter().filter_map(one).collect(),
        Some(v) => one(v).into_iter().collect(),
        None => Vec::new(),
    }
}

fn ending(path: &Path) -> String {
    path.extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default()
}

pub(super) async fn show(paths: &[PathBuf], args: &Value, ctx: &ToolCtx) -> Result<Shown, String> {
    let Some(path) = paths.first() else {
        return Err("`path` is empty.".into());
    };
    if paths.iter().all(|p| super::board_model::is_model(p)) {
        let (content, summary) = super::board_model::content(paths, args, ctx).await?;
        return Ok(Shown::drawn(content, Some(format!("{summary}."))));
    }
    if paths.len() > 1 {
        return Err(
            "Several paths are only for the 3D models of one view; show other files one at a time."
                .into(),
        );
    }
    let size = std::fs::metadata(path).map_or(0, |m| m.len());
    let ext = ending(path);
    if matches!(
        ext.as_str(),
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "svg"
    ) && size <= MAX_PICTURE
    {
        let (mime, bytes) = if ext == "svg" {
            // Text, so checked as a page is.
            let Some(svg) = text(path, MAX_PICTURE, ctx).await? else {
                return not_utf8(path, args, ctx).await;
            };
            ("image/svg+xml", svg.into_bytes())
        } else {
            let bytes = bytes(path, MAX_PICTURE, ctx).await?;
            let patterns = ctx.host.share_patterns();
            let (mime, bytes) = tokio::task::spawn_blocking(move || {
                // By what it is: a HEIC photo named .jpg would show as a broken picture.
                let mime =
                    picture_type(&bytes).filter(|_| share::holds(&bytes, &patterns).is_none());
                (mime, bytes)
            })
            .await
            .map_err(|e| e.to_string())?;
            let Some(mime) = mime else {
                // Sharing refuses what a picture may not hold, or asks the user.
                return shared(path, args, ctx).await;
            };
            (mime, bytes)
        };
        return Ok(Shown::drawn(
            BoardContent::Image {
                mime: mime.into(),
                data: base64::engine::general_purpose::STANDARD.encode(bytes),
            },
            None,
        ));
    }
    if matches!(ext.as_str(), "html" | "htm") && size <= MAX_PAGE {
        let Some(html) = text(path, MAX_PAGE, ctx).await? else {
            return not_utf8(path, args, ctx).await;
        };
        if html.trim().is_empty() {
            return Err(format!("{} is empty.", path.display()));
        }
        return Ok(Shown::drawn(BoardContent::Html { html }, None));
    }
    if ext == "pdf" {
        return pdf(path, args, ctx).await;
    }
    // A type known not to be text is shared without reading it first.
    let mime = crate::engine::mime_of(&format!("x.{ext}"));
    let maybe_text = mime.starts_with("text/")
        || matches!(
            mime,
            "application/json" | "application/xml" | "application/octet-stream"
        );
    if maybe_text
        && size <= MAX_TEXT
        && let Some(text) = text(path, MAX_TEXT, ctx).await?
    {
        let (markdown, cut) = match ext.as_str() {
            "md" | "markdown" => capped_markdown(&text),
            "csv" => table(&text, ','),
            "tsv" => table(&text, '\t'),
            _ => fenced(&text, &ext),
        };
        if markdown.trim().is_empty() {
            return Err(format!("{} is empty.", path.display()));
        }
        let note = cut.map(|c| format!("Shown: {c}; `share_file` gives the user all of it."));
        return Ok(Shown::drawn(BoardContent::Markdown { markdown }, note));
    }
    shared(path, args, ctx).await
}

async fn shared(path: &Path, args: &Value, ctx: &ToolCtx) -> Result<Shown, String> {
    let file = share::share(path, "", "whiteboard", args, ctx).await?;
    Ok(Shown {
        content: None,
        file: Some(file),
        note: None,
    })
}

/// A page or drawing whose characters can't be read for sure.
async fn not_utf8(path: &Path, args: &Value, ctx: &ToolCtx) -> Result<Shown, String> {
    let mut shown = shared(path, args, ctx).await?;
    shown.note = Some(
        "It isn't UTF-8 text, so it is a file there, not drawn; `show` a UTF-8 copy to have it drawn."
            .into(),
    );
    Ok(shown)
}

/// The file's bytes, if what is really there (links resolved) may be shown.
async fn bytes(path: &Path, max: u64, ctx: &ToolCtx) -> Result<Vec<u8>, String> {
    let (path, ctx) = (path.to_path_buf(), ctx.clone());
    tokio::task::spawn_blocking(move || {
        let opened = super::file_object::Opened::open(&path).map_err(|e| e.to_string())?;
        match share::never_shared(&opened.path) {
            Some(reason) => Err(reason),
            None => super::files::authorized_opened_bytes(&opened, &ctx, max),
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// A text file's text, checked like a shared file's; `None` when it isn't text.
async fn text(path: &Path, max: u64, ctx: &ToolCtx) -> Result<Option<String>, String> {
    let bytes = bytes(path, max, ctx).await?;
    let patterns = ctx.host.share_patterns();
    let (text, holds) = tokio::task::spawn_blocking(move || {
        if bytes[..bytes.len().min(8000)].contains(&0) {
            return (None, None);
        }
        let text = String::from_utf8(bytes).ok();
        let holds = text
            .as_deref()
            .and_then(|t| share::holds(t.as_bytes(), &patterns));
        (text, holds)
    })
    .await
    .map_err(|e| e.to_string())?;
    match holds {
        Some(what) => Err(format!(
            "Not shown: {} contains {what}. Show a copy without it.",
            path.display()
        )),
        None => Ok(text),
    }
}

/// The type of a picture every app draws, from its first bytes.
fn picture_type(b: &[u8]) -> Option<&'static str> {
    if b.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if b.starts_with(b"\xFF\xD8\xFF") {
        Some("image/jpeg")
    } else if b.starts_with(b"GIF8") {
        Some("image/gif")
    } else if b.starts_with(b"RIFF") && b.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else {
        None
    }
}

/// The text, and what part of it that is when it was cut.
type Capped = (String, Option<String>);

fn capped_markdown(text: &str) -> Capped {
    if text.len() <= MARKDOWN_BYTES {
        return (text.to_string(), None);
    }
    let end = crate::util::floor_char(text, MARKDOWN_BYTES);
    let cut = "the start of it".to_string();
    (
        format!("{}\n\n*Cut here: the file goes on.*", &text[..end]),
        Some(cut),
    )
}

fn fenced(text: &str, ext: &str) -> Capped {
    let total = text.lines().count();
    let mut end = text
        .split_inclusive('\n')
        .take(TEXT_LINES)
        .map(str::len)
        .sum::<usize>();
    end = crate::util::floor_char(text, end.min(TEXT_BYTES));
    let shown = &text[..end];
    // Longer than any run of backticks inside, or the text would end it.
    let run = shown
        .split(|c| c != '`')
        .map(str::len)
        .max()
        .unwrap_or(0)
        .max(2);
    let fence = "`".repeat(run + 1);
    let lang = if ext.chars().all(|c| c.is_ascii_alphanumeric()) {
        ext
    } else {
        ""
    };
    let body = shown.trim_end_matches('\n');
    if body.trim().is_empty() {
        return (String::new(), None);
    }
    let mut out = format!("{fence}{lang}\n{body}\n{fence}");
    if end == text.len() {
        return (out, None);
    }
    let cut = format!("the first {} of {total} lines", shown.lines().count());
    out.push_str(&format!("\n\n*Shown: {cut}.*"));
    (out, Some(cut))
}

/// CSV or TSV as a Markdown table: the first row is its header.
fn table(text: &str, separator: char) -> Capped {
    let rows = records(text.trim_start_matches('\u{feff}'), separator);
    let columns = rows.iter().map(Vec::len).max().unwrap_or(0);
    if columns == 0 {
        return (String::new(), None);
    }
    let wide = columns.min(TABLE_COLUMNS);
    let line = |row: &Vec<String>| {
        let cells: Vec<String> = (0..wide)
            .map(|i| row.get(i).map_or(String::new(), |c| cell(c)))
            .collect();
        format!("| {} |\n", cells.join(" | "))
    };
    let mut out = line(&rows[0]);
    out.push_str(&format!("|{}\n", " --- |".repeat(wide)));
    let body = &rows[1..];
    for row in body.iter().take(TABLE_ROWS) {
        out.push_str(&line(row));
    }
    let mut cut = Vec::new();
    if body.len() > TABLE_ROWS {
        cut.push(format!("{TABLE_ROWS} of {} rows", body.len()));
    }
    if columns > wide {
        cut.push(format!("{wide} of {columns} columns"));
    }
    if cut.is_empty() {
        return (out, None);
    }
    let cut = format!("the first {}", cut.join(" and "));
    out.push_str(&format!("\n*Shown: {cut}.*"));
    (out, Some(cut))
}

/// One cell, as the text it is: nothing in it is Markdown.
fn cell(text: &str) -> String {
    let mut out = String::new();
    for c in crate::util::truncate(text.trim(), CELL_CHARS).chars() {
        match c {
            '\n' | '\r' | '\t' => out.push(' '),
            '|' | '\\' | '`' | '*' | '_' | '[' | ']' | '<' | '~' | '$' | '!' | '#' => {
                out.push('\\');
                out.push(c);
            }
            c => out.push(c),
        }
    }
    out
}

/// The rows of a CSV text; quoted cells may hold separators and line breaks.
fn records(text: &str, separator: char) -> Vec<Vec<String>> {
    let mut rows = Vec::new();
    let mut row = Vec::new();
    let mut cell = String::new();
    let mut quoted = false;
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '"' if quoted && chars.peek() == Some(&'"') => {
                chars.next();
                cell.push('"');
            }
            '"' if quoted => quoted = false,
            '"' if cell.is_empty() => quoted = true,
            '\n' if !quoted => {
                row.push(std::mem::take(&mut cell));
                rows.push(std::mem::take(&mut row));
            }
            '\r' if !quoted => {}
            c if c == separator && !quoted => row.push(std::mem::take(&mut cell)),
            c => cell.push(c),
        }
    }
    if !cell.is_empty() || !row.is_empty() {
        row.push(cell);
        rows.push(row);
    }
    rows.retain(|r| r.iter().any(|c| !c.trim().is_empty()));
    rows
}

/// A PDF is shared; where this computer can draw it, its first pages are
/// drawn in the chat too.
async fn pdf(path: &Path, args: &Value, ctx: &ToolCtx) -> Result<Shown, String> {
    let mut shown = shared(path, args, ctx).await?;
    let pages = match bytes(path, MAX_PDF, ctx).await {
        Ok(bytes) => tokio::time::timeout(PDF_TIMEOUT, pdf_pages(bytes.into(), ctx))
            .await
            .unwrap_or_default(),
        Err(_) => Vec::new(),
    };
    if pages.is_empty() {
        return Ok(shown);
    }
    let mut html = String::from(
        "<style>img{display:block;width:100%;height:auto;margin:0 0 12px;background:#fff}</style>",
    );
    for (i, page) in pages.iter().enumerate() {
        html.push_str(&format!(
            r#"<img alt="Page {}" src="data:image/jpeg;base64,{}">"#,
            i + 1,
            base64::engine::general_purpose::STANDARD.encode(page)
        ));
    }
    if html.len() as u64 > MAX_PAGE {
        return Ok(shown);
    }
    shown.note = Some(match pages.len() {
        1 => "Its first page is drawn as a picture.".into(),
        n if n < PDF_PAGES => format!("Its {n} pages are drawn as pictures."),
        n => format!("Its first {n} pages are drawn as pictures."),
    });
    shown.content = Some(BoardContent::Html { html });
    Ok(shown)
}

/// The first pages as JPEGs, by the `pdftoppm` this computer may have. It
/// runs like the agent's own commands (confined where they are, below the
/// server's priority, without secrets); the file goes in on stdin.
async fn pdf_pages(pdf: std::sync::Arc<[u8]>, ctx: &ToolCtx) -> Vec<Vec<u8>> {
    let mut pages = Vec::new();
    // Commands that need the user's yes one by one: not for a nicety.
    if ctx.host.unconfined_commands_ask() {
        return pages;
    }
    while pages.len() < PDF_PAGES {
        let Some(page) = pdf_page(&pdf, pages.len() + 1, ctx).await else {
            break;
        };
        pages.push(page);
    }
    pages
}

async fn pdf_page(pdf: &std::sync::Arc<[u8]>, page: usize, ctx: &ToolCtx) -> Option<Vec<u8>> {
    let program = crate::lsp::servers::which("pdftoppm")?;
    let args: Vec<OsString> = [
        "-jpeg",
        "-scale-to-x",
        &PDF_WIDTH.to_string(),
        "-scale-to-y",
        "-1",
        "-f",
        &page.to_string(),
        "-l",
        &page.to_string(),
        "-",
    ]
    .into_iter()
    .map(Into::into)
    .collect();
    let cwd = ctx.host.process_directory(&ctx.session_id, &ctx.cwd).ok()?;
    let sandbox = cwd
        .prepare(ctx.host.session_sandbox(&ctx.session_id).as_ref())
        .ok()?;
    let (program, args) = cwd.argv(sandbox.as_ref(), program.into_os_string(), args);
    let mut cmd = tokio::process::Command::new(program);
    cmd.args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    super::bash::withhold_env(&mut cmd);
    #[cfg(unix)]
    unsafe {
        cmd.pre_exec(move || {
            super::bash::yield_to_server();
            Ok(())
        });
    }
    let held = cwd.apply(&mut cmd, sandbox);
    let mut child = ctx.admission.run(|| cmd.spawn()).ok()?;
    let _held = held.after_spawn();
    let mut stdin = child.stdin.take()?;
    let input = pdf.clone();
    let feed = tokio::spawn(async move {
        let _ = stdin.write_all(&input).await;
        let _ = stdin.shutdown().await;
    });
    // Leaving here ends the program, whatever it still had to say.
    let out = at_most(child.stdout.take()?, MAX_PAGE).await;
    feed.abort();
    out.filter(|b| picture_type(b) == Some("image/jpeg"))
}

/// All a program prints, or nothing once that is more than `max` bytes.
async fn at_most(from: impl tokio::io::AsyncRead + Unpin, max: u64) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    from.take(max + 1).read_to_end(&mut out).await.ok()?;
    (out.len() as u64 <= max).then_some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn endless_output_is_not_kept() {
        assert_eq!(at_most(tokio::io::repeat(b'x'), 1000).await, None);
        assert_eq!(at_most(&b"page"[..], 4).await, Some(b"page".to_vec()));
    }

    #[test]
    fn a_csv_is_a_table_of_plain_text() {
        let (t, cut) = table(
            "name,note\r\nA,\"one, \"\"two\"\"\nthree\"\r\n*B*|x\r\n\r\n",
            ',',
        );
        assert_eq!(
            t,
            "| name | note |\n| --- | --- |\n| A | one, \"two\" three |\n| \\*B\\*\\|x |  |\n"
        );
        assert_eq!(cut, None);
        let long: String = (0..501).map(|i| format!("{i}\tx\n")).collect();
        let (t, cut) = table(&long, '\t');
        assert_eq!(cut.as_deref(), Some("the first 200 of 500 rows"));
        assert!(t.ends_with("*Shown: the first 200 of 500 rows.*"), "{t}");
        assert_eq!(table("", ','), (String::new(), None));
    }

    #[test]
    fn code_stays_inside_its_fence_and_long_files_say_where_they_were_cut() {
        assert_eq!(fenced("a\n", "rs"), ("```rs\na\n```".into(), None));
        let (t, _) = fenced("x\n````\ny\n", "txt");
        assert!(t.starts_with("`````txt\n") && t.ends_with("\n`````"), "{t}");
        let long: String = (0..1000).map(|i| format!("line {i}\n")).collect();
        let (t, cut) = fenced(&long, "log");
        assert_eq!(cut.as_deref(), Some("the first 400 of 1000 lines"));
        assert!(t.contains("line 399\n```") && !t.contains("line 400"));
        // One endless line is cut too.
        let (t, cut) = fenced(&"é".repeat(100_000), "json");
        assert!(cut.is_some() && t.len() < TEXT_BYTES + 100);
    }
}
