//! grep / glob — built in (no ripgrep dependency), gitignore-aware, parallel.

mod lines;

use std::sync::Arc;
use std::{collections::BTreeMap, path::PathBuf};

use futures::future::BoxFuture;
use parking_lot::Mutex;
use serde_json::{Value, json};

use self::lines::Lines;
use super::file_object::Opened;
use super::files::{file_tag, text_of};
use super::{Tool, ToolCtx, ToolKind, ToolOutput, arg_str, opt_bool, opt_str, opt_u64};

/// `root` must be canonical: the protected-location checks compare paths, and
/// a root like `work/../../.local/share` would otherwise slip past them.
fn walker(
    root: &std::path::Path,
    glob: Option<&str>,
    protected: super::Protected,
) -> Result<ignore::WalkParallel, String> {
    let protected = protected.canonical().within(root);
    let mut b = ignore::WalkBuilder::new(root);
    b.hidden(false)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .ignore(true)
        .parents(true)
        .follow_links(false);
    b.filter_entry(move |e| {
        let n = e.file_name();
        n != ".git"
            && n != "node_modules"
            && n != ".hg"
            && n != ".svn"
            && !(protected.skips(e.path())
                || (e.file_type().is_some_and(|t| !t.is_dir())
                    && (protected.covers(e.path()) || super::credential_file(e.path()))))
    });
    if let Some(g) = glob {
        let mut ob = ignore::overrides::OverrideBuilder::new(root);
        for pat in g.split(',').map(str::trim).filter(|p| !p.is_empty()) {
            ob.add(pat).map_err(|e| format!("bad glob `{pat}`: {e}"))?;
        }
        b.overrides(ob.build().map_err(|e| e.to_string())?);
    }
    Ok(b.threads(
        std::thread::available_parallelism()
            .map(|n| n.get().min(8))
            .unwrap_or(4),
    )
    .build_parallel())
}

/// How well a path (relative, `/` between its parts) fits what was typed, both in small letters, the best is 0: the
/// file's name begins with it, a word of the name does, the name holds it, the path does, its letters stand in the
/// name in this order.
fn path_fit(path: &str, query: &str) -> Option<u8> {
    let name = path.rsplit('/').next().unwrap_or(path);
    if name.starts_with(query) || (query.contains('/') && path.starts_with(query)) {
        return Some(0);
    }
    if name.contains(query) {
        let word = |(i, _): (usize, &str)| !name[..i].ends_with(char::is_alphanumeric);
        return Some(if name.match_indices(query).any(word) {
            1
        } else {
            2
        });
    }
    if path.contains(query) {
        return Some(3);
    }
    let mut left = name.chars();
    (query.len() > 2 && query.chars().all(|c| left.any(|n| n == c))).then_some(4)
}

/// The files below `root` (canonical), as paths relative to it. What a project leaves out of git is left out, folders
/// that are hidden (caches; `.github` is none) and what agents never get.
fn files_below(root: &std::path::Path, protected: super::Protected) -> Vec<String> {
    // A home folder can hold a million: enough is enough.
    const MOST: usize = 60_000;
    let end = std::time::Instant::now() + std::time::Duration::from_millis(1500);
    let found: Mutex<Vec<String>> = Mutex::default();
    let Ok(walk) = walker(root, None, protected) else {
        return vec![];
    };
    walk.run(|| {
        Box::new(|e| {
            use ignore::WalkState::{Continue, Quit, Skip};
            let Ok(e) = e else { return Continue };
            if e.file_type().is_some_and(|t| t.is_dir()) {
                let name = e.file_name().to_string_lossy();
                let hidden = e.depth() > 0 && name.starts_with('.') && name != ".github";
                return if hidden { Skip } else { Continue };
            }
            if let Ok(rel) = e.path().strip_prefix(root) {
                let mut all = found.lock();
                all.push(rel.to_string_lossy().replace('\\', "/"));
                if all.len() >= MOST || std::time::Instant::now() > end {
                    return Quit;
                }
            }
            Continue
        })
    });
    found.into_inner()
}

/// The folder looked through last, for the next letter that is typed.
static LISTED: Mutex<Option<(PathBuf, std::time::Instant, Vec<String>)>> = Mutex::new(None);
const LISTED_FOR: std::time::Duration = std::time::Duration::from_secs(10);

/// Forgets that folder, unless it was looked through again since.
pub(crate) async fn forget_listed() {
    tokio::time::sleep(LISTED_FOR).await;
    LISTED.lock().take_if(|l| l.1.elapsed() >= LISTED_FOR);
}

/// The files below a folder that fit what was typed ("@" in the message box), the closest first, then the ones less
/// deep down, then the shorter ones. Nothing typed: what lies in the folder itself.
pub(crate) fn find_files(
    dir: &std::path::Path,
    query: &str,
    most: usize,
    protected: super::Protected,
) -> Vec<String> {
    let root = super::canonical(dir);
    let query = query.trim().replace('\\', "/").to_lowercase();
    // (Whoever types on while the folder is looked through waits for that, and doesn't start it again.)
    let mut listed = LISTED.lock();
    let all = match &mut *listed {
        Some(l) if l.0 == root && l.1.elapsed() < LISTED_FOR => &l.2,
        other => {
            let all = files_below(&root, protected);
            &other.insert((root, std::time::Instant::now(), all)).2
        }
    };
    let mut hits: Vec<_> = all
        .iter()
        .filter_map(|p| {
            let deep = p.matches('/').count();
            let fit = if query.is_empty() {
                (deep == 0).then_some(0)
            } else {
                path_fit(&p.to_lowercase(), &query)
            };
            Some((fit?, deep, p.len(), p))
        })
        .collect();
    hits.sort_unstable();
    hits.truncate(most);
    hits.into_iter().map(|h| h.3.clone()).collect()
}

/// Larger files are not searched, and not even opened: a virus scanner would
/// look through all of it first.
const MOST_BYTES: u64 = 8 * 1024 * 1024;

/// What a search looks for, and what it has found.
struct Search {
    ctx: ToolCtx,
    lines: Lines,
    context: usize,
    files_only: bool,
    max: usize,
    hits: Mutex<SearchHits>,
}

impl Search {
    /// What is to be told about a file.
    fn look(&self, lines: &Lines, path: &std::path::Path, bytes: &[u8]) -> FileHits {
        if !super::file_object::is_text(bytes) {
            return FileHits::default();
        }
        let text = text_of(bytes);
        let (count, matched) = matching(lines, &text, self.max);
        let mut hit = FileHits {
            count,
            ..Default::default()
        };
        if count > 0 && !self.files_only && self.hits.lock().wants(path, self.max) {
            hit.tag = file_tag(&text);
            let values = std::cell::OnceCell::new();
            hit.lines = snippets(&text, &matched, self.context, |line| {
                if line.len() <= 400 {
                    return line.into();
                }
                let values = values.get_or_init(|| self.ctx.host.secrets());
                format!("{}…", &line[..cut_at(line, 400, values)])
            });
        }
        hit
    }
}

/// What one thread of a search reads: each file is opened, judged and read at
/// once. What must not be read is looked up for sixteen files at a time, before
/// them and again after them, and only then does count what is in them: no
/// answer rests on rules that are older than the opening of the file.
struct Reading<'a> {
    search: &'a Search,
    lines: Lines,
    rules: Option<super::OpenedRules>,
    /// Where the file before this one lies: most lie beside it.
    #[cfg(target_os = "linux")]
    folder: Option<Opened>,
    /// Where each file was opened, where the walk met it, what is in it.
    held: Vec<(PathBuf, PathBuf, FileHits)>,
}

impl<'a> Reading<'a> {
    const TOGETHER: usize = 16;

    fn new(search: &'a Search) -> Self {
        Self {
            search,
            lines: search.lines.clone(),
            rules: None,
            #[cfg(target_os = "linux")]
            folder: None,
            held: Vec::new(),
        }
    }

    fn file(&mut self, path: PathBuf) {
        let Some(file) = self.open(&path) else {
            return;
        };
        if !self.allows(&file.path) {
            self.settle(); // The rules of now: perhaps it may be read by them.
            if !self.allows(&file.path) {
                return;
            }
        }
        let ctx = &self.search.ctx;
        let Ok(bytes) = super::files::allowed_bytes(&file, ctx, MOST_BYTES, true) else {
            return;
        };
        let Opened { file, path: at } = file;
        drop(file);
        let hit = self.search.look(&self.lines, &path, &bytes);
        // (Long lists don't wait for each other in memory.)
        let long = hit.lines.len() > 64;
        self.held.push((at, path, hit));
        if long || self.held.len() == Self::TOGETHER {
            self.settle();
        }
    }

    fn allows(&mut self, path: &std::path::Path) -> bool {
        let ctx = &self.search.ctx;
        let rules = self
            .rules
            .get_or_insert_with(|| super::OpenedRules::now(ctx));
        rules.risk(path, ctx) == super::Risk::None
    }

    fn open(&mut self, path: &std::path::Path) -> Option<Opened> {
        #[cfg(target_os = "linux")]
        if let Some(parent) = path.parent() {
            if self.folder.as_ref().is_none_or(|f| f.path != parent) {
                self.folder = Opened::open(parent).ok().filter(|f| f.path == parent);
            }
            let beside = |f: &Opened| f.beside(path.to_path_buf());
            if let Some(file) = self.folder.as_ref().and_then(beside) {
                return Some(file);
            }
        }
        Opened::open(path).ok()
    }

    /// Looks up the rules again. If they are others by now, the files read
    /// since the last time are judged once more; what stays is counted.
    fn settle(&mut self) {
        let Search {
            ctx,
            max,
            files_only,
            hits,
            ..
        } = self.search;
        let now = super::OpenedRules::now(ctx);
        if self.rules.as_ref() != Some(&now) {
            self.held
                .retain(|(at, ..)| now.risk(at, ctx) == super::Risk::None);
        }
        self.rules = Some(now);
        let mut hits = hits.lock();
        for (_, path, hit) in self.held.drain(..) {
            hits.read += 1;
            if hit.count == 0 {
                continue;
            }
            if hits.wants(&path, *max) {
                hits.add(path, hit, *max, *files_only);
            } else {
                hits.count(hit.count);
            }
        }
    }
}

/// The walk is over.
impl Drop for Reading<'_> {
    fn drop(&mut self) {
        if !self.held.is_empty() {
            self.settle();
        }
    }
}

pub struct Grep;

#[derive(Default)]
struct FileHits {
    tag: String,
    lines: Vec<(usize, bool, String)>,
    count: usize,
}

#[derive(Default)]
struct SearchHits {
    /// How many files were looked through.
    read: usize,
    files: usize,
    total: usize,
    retained: usize,
    first: BTreeMap<PathBuf, FileHits>,
}

impl SearchHits {
    /// A file with hits that would still be shown: it is before the last one
    /// of those, or there is room for more.
    fn wants(&self, path: &std::path::Path, max: usize) -> bool {
        self.retained < max || self.first.last_key_value().is_none_or(|(p, _)| path < p)
    }

    /// A file of which only the number of hits is told.
    fn count(&mut self, count: usize) {
        self.files += 1;
        self.total += count;
    }

    fn add(&mut self, path: PathBuf, hit: FileHits, max: usize, files_only: bool) {
        let weight = |h: &FileHits| if files_only { 1 } else { h.count.min(max) };
        self.count(hit.count);
        self.retained += weight(&hit);
        self.first.insert(path, hit);
        // Keep only the files needed to show the first `max` hits in path
        // order. A file that falls after that prefix can never enter it later.
        while let Some((_, last)) = self.first.last_key_value() {
            let last = weight(last);
            if self.retained - last < max {
                break;
            }
            self.first.pop_last();
            self.retained -= last;
        }
    }
}

/// How many lines match, and the first `max` of them.
fn matching(lines: &Lines, text: &str, max: usize) -> (usize, Vec<usize>) {
    let (mut count, mut matched) = (0, Vec::new());
    lines.each(text, |i| {
        count += 1;
        if matched.len() < max {
            matched.push(i);
        }
    });
    (count, matched)
}

/// Where a line that is too long to be shown is cut: after `most` bytes, but
/// before a stored value that stands there. A whole one is hidden later, its
/// beginning would be told.
fn cut_at(line: &str, most: usize, values: &[String]) -> usize {
    let mut cut = crate::util::floor_char(line, most);
    let over_it = |value: &String, cut: usize| {
        let from = (cut + 1).saturating_sub(value.len());
        let to = line.len().min(cut + value.len() - 1);
        let value = value.as_bytes();
        let mut near = line.as_bytes()[from..to].windows(value.len());
        Some(from + near.position(|part| part[0] == value[0] && part == value)?)
    };
    let values = || values.iter().filter(|v| !v.is_empty());
    while let Some(before) = values().filter_map(|v| over_it(v, cut)).min() {
        cut = before;
    }
    cut
}

/// These lines with the ones around them: number, whether it matched, text.
fn snippets(
    text: &str,
    matched: &[usize],
    context: usize,
    show: impl Fn(&str) -> String,
) -> Vec<(usize, bool, String)> {
    let mut shown = Vec::new();
    let mut lines = text.lines().enumerate();
    let mut last_end = 0;
    for &m in matched {
        let from = m.saturating_sub(context).max(last_end);
        let to = m + context + 1;
        for (i, line) in lines
            .by_ref()
            .skip(from - last_end)
            .take(to.saturating_sub(from))
        {
            shown.push((i + 1, matched.binary_search(&i).is_ok(), show(line)));
        }
        last_end = last_end.max(to);
    }
    shown
}

impl Tool for Grep {
    fn name(&self) -> &'static str {
        "grep"
    }
    fn description(&self) -> String {
        "Search file contents with a regex (Rust syntax), respecting .gitignore. Matches are grouped per file as \
         `[path#TAG]` with `N:` match and `N-` context lines, usable directly by `edit`. `glob` filters files \
         (\"*.rs,!*_test.rs\"); `files_only` lists matching files with counts."
            .into()
    }
    fn schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "pattern": {"type": "string"},
                "path": {"type": "string"},
                "glob": {"type": "string"},
                "ignore_case": {"type": "boolean"},
                "context": {"type": "integer", "description": "Lines around (max 10)."},
                "files_only": {"type": "boolean"},
                "max": {"type": "integer", "description": "Default 200."}
            },
            "required": ["pattern"]
        })
    }
    fn kind(&self) -> ToolKind {
        ToolKind::Read
    }
    fn assess(&self, args: &Value, ctx: &ToolCtx) -> super::Risk {
        let root = opt_str(args, "path")
            .map(|p| ctx.resolve(p))
            .unwrap_or_else(|| ctx.cwd.clone());
        search_root_risk(&root, ctx)
    }
    fn summary(&self, args: &Value) -> String {
        let p = args.get("pattern").and_then(Value::as_str).unwrap_or("");
        match opt_str(args, "path") {
            Some(path) => format!("{p} in {path}"),
            None => p.to_string(),
        }
    }
    fn run<'a>(&'a self, args: Value, ctx: &'a ToolCtx) -> BoxFuture<'a, ToolOutput> {
        Box::pin(async move {
            let pattern = match arg_str(&args, "pattern") {
                Ok(p) => p.to_string(),
                Err(e) => return e,
            };
            let ignore_case = opt_bool(&args, "ignore_case").unwrap_or(false);
            let lines = match Lines::new(&pattern, ignore_case) {
                Ok(lines) => lines,
                Err(e) => return ToolOutput::error(format!("Invalid regex: {e}")),
            };
            let root = super::canonical(
                &opt_str(&args, "path")
                    .map(|p| ctx.resolve(p))
                    .unwrap_or_else(|| ctx.cwd.clone()),
            );
            let glob = opt_str(&args, "glob").map(str::to_string);
            let context = opt_u64(&args, "context").unwrap_or(0).min(10) as usize;
            let files_only = opt_bool(&args, "files_only").unwrap_or(false);
            let max = opt_u64(&args, "max").unwrap_or(200).clamp(1, 2000) as usize;
            let protected = ctx.host.protected_paths();
            let search = Search {
                ctx: ctx.clone(),
                lines,
                context,
                files_only,
                max,
                hits: Mutex::default(),
            };

            let result = tokio::task::spawn_blocking(move || {
                let walk = walker(&root, glob.as_deref(), protected)?;
                walk.run(|| {
                    let mut reading = Reading::new(&search);
                    Box::new(move |entry| {
                        if reading.search.ctx.cancel.is_cancelled() {
                            return ignore::WalkState::Quit;
                        }
                        if let Ok(entry) = entry
                            && entry.file_type().is_some_and(|t| t.is_file())
                            && entry.metadata().is_ok_and(|m| m.len() <= MOST_BYTES)
                        {
                            reading.file(entry.into_path());
                        }
                        ignore::WalkState::Continue
                    })
                });
                Ok::<_, String>(search.hits.into_inner())
            })
            .await;

            let hits = match result {
                Ok(Ok(hits)) => hits,
                Ok(Err(e)) => return ToolOutput::error(e),
                Err(e) => return ToolOutput::error(format!("search failed: {e}")),
            };
            if hits.files == 0 {
                return ToolOutput::text(format!(
                    "No matches for /{pattern}/ ({} files searched).",
                    hits.read
                ));
            }
            let SearchHits {
                files,
                total,
                first,
                ..
            } = hits;
            let mut out = String::new();
            if files_only {
                out.push_str(&format!("{total} matches in {files} files:\n"));
                for (path, h) in &first {
                    out.push_str(&format!("{} ({})\n", ctx.display(path), h.count));
                }
                return ToolOutput::text(out);
            }
            let mut budget = max;
            let mut omitted_files = files - first.len();
            let cache = ctx.host.file_cache();
            for (path, h) in &first {
                if budget == 0 {
                    omitted_files += 1;
                    continue;
                }
                out.push_str(&format!("[{}#{}]\n", ctx.display(path), h.tag));
                let mut prev = 0;
                let mut shown = Vec::new();
                for (n, is_match, line) in &h.lines {
                    if budget == 0 {
                        out.push_str("…\n");
                        break;
                    }
                    if prev != 0 && *n > prev + 1 {
                        out.push_str("…\n");
                    }
                    out.push_str(&format!("{n}{}{line}\n", if *is_match { ':' } else { '-' }));
                    shown.push((*n, *n));
                    if *is_match {
                        budget -= 1;
                    }
                    prev = *n;
                }
                // Lines grep showed (matches and context) may be edited by number.
                if let Some(cache) = cache {
                    cache.saw(&ctx.session_id, path, &h.tag, None, shown);
                }
            }
            let mut header = format!("{total} matches in {files} files");
            if omitted_files > 0 || total > max {
                header.push_str(&format!(" (showing first {max}; {omitted_files} more files — narrow with path/glob or use files_only)"));
            }
            let (text, _) = super::fit_output(&format!("{header}\n{out}"), ctx, "grep output");
            let mut out = ToolOutput::text(text);
            super::attach_late_diagnostics(ctx, &mut out);
            out
        })
    }
}

/// Searching the credential store is refused; searching a tree that *contains*
/// it (e.g. `$HOME`) skips it instead (see `walker`).
fn search_root_risk(root: &std::path::Path, ctx: &ToolCtx) -> super::Risk {
    match super::path_risk(root, ctx) {
        r @ super::Risk::Block { .. } => r,
        _ => super::Risk::None,
    }
}

pub struct Glob;

impl Tool for Glob {
    fn name(&self) -> &'static str {
        "glob"
    }
    fn description(&self) -> String {
        "Find files by glob (\"**/*.rs\", \"src/**/test_*.py\"), respecting .gitignore; most recently modified first."
            .into()
    }
    fn schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "pattern": {"type": "string"},
                "path": {"type": "string"},
                "limit": {"type": "integer", "description": "Default 200."}
            },
            "required": ["pattern"]
        })
    }
    fn kind(&self) -> ToolKind {
        ToolKind::Read
    }
    fn assess(&self, args: &Value, ctx: &ToolCtx) -> super::Risk {
        let root = opt_str(args, "path")
            .map(|p| ctx.resolve(p))
            .unwrap_or_else(|| ctx.cwd.clone());
        search_root_risk(&root, ctx)
    }
    fn run<'a>(&'a self, args: Value, ctx: &'a ToolCtx) -> BoxFuture<'a, ToolOutput> {
        Box::pin(async move {
            let pattern = match arg_str(&args, "pattern") {
                Ok(p) => p.to_string(),
                Err(e) => return e,
            };
            let root = super::canonical(
                &opt_str(&args, "path")
                    .map(|p| ctx.resolve(p))
                    .unwrap_or_else(|| ctx.cwd.clone()),
            );
            let limit = opt_u64(&args, "limit").unwrap_or(200).clamp(1, 5000) as usize;
            let matcher = match globset::GlobBuilder::new(&pattern)
                .literal_separator(false)
                .build()
            {
                Ok(g) => g.compile_matcher(),
                Err(e) => return ToolOutput::error(format!("Invalid glob: {e}")),
            };
            // A bare name like "*.rs" should match at any depth.
            let deep = if pattern.contains('/') {
                None
            } else {
                globset::Glob::new(&format!("**/{pattern}"))
                    .ok()
                    .map(|g| g.compile_matcher())
            };
            let root2 = root.clone();
            let protected = ctx.host.protected_paths();
            let found = tokio::task::spawn_blocking(move || {
                let found: Arc<Mutex<Vec<(std::time::SystemTime, PathBuf)>>> = Arc::default();
                let Ok(walk) = walker(&root2, None, protected) else {
                    return Vec::new();
                };
                walk.run(|| {
                    let found = found.clone();
                    let matcher = matcher.clone();
                    let deep = deep.clone();
                    let root = root2.clone();
                    Box::new(move |entry| {
                        let Ok(entry) = entry else {
                            return ignore::WalkState::Continue;
                        };
                        let rel = entry.path().strip_prefix(&root).unwrap_or(entry.path());
                        if rel.as_os_str().is_empty() {
                            return ignore::WalkState::Continue;
                        }
                        if matcher.is_match(rel) || deep.as_ref().is_some_and(|d| d.is_match(rel)) {
                            let mtime = entry
                                .metadata()
                                .ok()
                                .and_then(|m| m.modified().ok())
                                .unwrap_or(std::time::UNIX_EPOCH);
                            found.lock().push((mtime, entry.path().to_path_buf()));
                        }
                        ignore::WalkState::Continue
                    })
                });
                let mut v = std::mem::take(&mut *found.lock());
                v.sort_by_key(|x| std::cmp::Reverse(x.0));
                v.into_iter().map(|(_, p)| p).collect::<Vec<_>>()
            })
            .await
            .unwrap_or_default();
            if found.is_empty() {
                return ToolOutput::text(format!(
                    "No files match `{pattern}` under {}.",
                    ctx.display(&root)
                ));
            }
            let mut out = format!("{} files match `{pattern}`", found.len());
            if found.len() > limit {
                out.push_str(&format!(" (showing {limit} most recently modified)"));
            }
            out.push('\n');
            for p in found.iter().take(limit) {
                out.push_str(&ctx.display(p));
                out.push('\n');
            }
            ToolOutput::text(out)
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn grep_counts_all_hits_but_bounds_retained_snippets() {
        let text = "match\nnearby\nmore nearby\n".repeat(100);
        let (count, matched) = matching(&Lines::new("match", false).unwrap(), &text, 2);
        assert_eq!((count, &matched[..]), (100, &[0, 3][..]));
        let lines = snippets(&text, &matched, 1, str::to_string);
        assert_eq!(lines.iter().filter(|(_, m, _)| *m).count(), 2);
        assert_eq!(
            lines.iter().map(|(i, _, _)| *i).collect::<Vec<_>>(),
            [1, 2, 3, 4, 5]
        );
    }

    /// Stored values are hidden in what a search tells, but only whole ones:
    /// where a long line was cut, the beginning of one could be read.
    #[tokio::test]
    async fn a_long_line_is_not_cut_within_a_stored_value() {
        let value = "violet-marble-anchor-42";
        let (mut ctx, _data) = crate::engine::test_support::read_ctx(Some(value), true).await;
        let dir = tempfile::tempdir().unwrap();
        ctx.cwd = super::super::canonical(dir.path());
        let line = |n: usize| format!("{}{value} and more, at {n}\n", "é".repeat(n / 2));
        let text: String = (360..420).map(line).collect();
        std::fs::write(ctx.cwd.join("a.txt"), text).unwrap();
        let out = Grep.run(json!({"pattern": "and more"}), &ctx).await;
        let out = tessera_proto::plain_text(&out.content);
        assert!(out.starts_with("60 matches in 1 files"), "{out}");
        assert!(!out.contains("vio"), "{out}");
    }

    #[test]
    fn a_line_is_cut_before_every_value_that_stands_there() {
        let values = ["", "bcd", "defgh", "gh", "xyz"].map(String::from);
        let line = "abcdefghij";
        let cuts: Vec<_> = (0..=10).map(|n| cut_at(line, n, &values)).collect();
        assert_eq!(cuts, [0, 1, 1, 1, 1, 1, 1, 1, 8, 9, 10]);
        assert_eq!(cut_at("ééxyz", 3, &values), 2);
        assert_eq!(cut_at("ééxyz", 5, &values), 4);
    }

    /// Files come in any order; one that will not be shown is only counted.
    #[test]
    fn a_file_that_would_not_be_shown_changes_nothing_but_the_count() {
        let mut x = 11u64;
        let mut dice = |n: u64| {
            x = x.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
            (x >> 33) % n
        };
        let mut left_out = 0;
        for _ in 0..200 {
            let max = 1 + dice(30) as usize;
            let mut files: Vec<_> = (0..dice(60))
                .map(|n| (PathBuf::from(format!("f{n:02}")), 1 + dice(9) as usize))
                .collect();
            for i in (1..files.len()).rev() {
                files.swap(i, dice(i as u64 + 1) as usize);
            }
            let (mut all, mut some) = (SearchHits::default(), SearchHits::default());
            for (path, count) in files {
                let hit = || FileHits {
                    count,
                    ..Default::default()
                };
                all.add(path.clone(), hit(), max, false);
                if some.wants(&path, max) {
                    some.add(path, hit(), max, false);
                } else {
                    some.count(count);
                    left_out += 1;
                }
            }
            let what = |h: &SearchHits| {
                let shown: Vec<_> = h.first.iter().map(|(p, h)| (p.clone(), h.count)).collect();
                (h.files, h.total, h.retained, shown)
            };
            assert_eq!(what(&all), what(&some));
        }
        assert!(left_out > 1000, "{left_out}");
    }

    #[cfg(unix)]
    async fn searching(words: &str) -> (Search, tempfile::TempDir, tempfile::TempDir) {
        let (mut ctx, data) = crate::engine::test_support::read_ctx(None, true).await;
        let dir = tempfile::tempdir().unwrap();
        ctx.cwd = std::fs::canonicalize(dir.path()).unwrap();
        let search = Search {
            ctx,
            lines: Lines::new(words, false).unwrap(),
            context: 0,
            files_only: false,
            max: 200,
            hits: Mutex::default(),
        };
        (search, dir, data)
    }

    /// `edit`, `write`, git and many editors save by putting a new file in the
    /// place of the old one. A search held files open until it had sixteen or
    /// the walk was over, and left out such a one.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_file_that_is_saved_during_a_search_is_found() {
        let (search, _dir, _data) = searching("words").await;
        let (path, new) = (search.ctx.cwd.join("a.txt"), search.ctx.cwd.join("a.new"));
        std::fs::write(&path, "its words").unwrap();
        std::fs::write(&new, "its words, and more").unwrap();
        let mut reading = Reading::new(&search);
        reading.file(path.clone());
        std::fs::rename(&new, &path).unwrap();
        drop(reading);
        let hits = search.hits.into_inner();
        assert_eq!((hits.read, hits.total), (1, 1));
    }

    /// What a file holds is told of only by rules that were looked up after it
    /// was opened. Here the folder with the files attached to chats becomes a
    /// link to the project: its files are other chats' then.
    #[cfg(unix)]
    #[tokio::test]
    async fn nothing_is_told_by_rules_older_than_the_opening_of_the_file() {
        let (search, _dir, _data) = searching("words").await;
        let path = search.ctx.cwd.join("a");
        std::fs::write(&path, "words").unwrap();
        let mut reading = Reading::new(&search);
        reading.file(path);
        std::os::unix::fs::symlink(&search.ctx.cwd, search.ctx.host.uploads_dir()).unwrap();
        assert_eq!(reading.held.len(), 1);
        drop(reading);
        assert_eq!(search.hits.into_inner().read, 0);
    }

    /// And only by such it is refused: here that link is gone again.
    #[cfg(unix)]
    #[tokio::test]
    async fn nothing_is_refused_by_rules_older_than_the_opening_of_the_file() {
        let (search, _dir, _data) = searching("words").await;
        let (cwd, link) = (&search.ctx.cwd, search.ctx.host.uploads_dir());
        let (a, b) = (cwd.join("a"), cwd.join("b"));
        std::fs::write(&a, "words").unwrap();
        std::fs::write(&b, "words").unwrap();
        std::os::unix::fs::symlink(cwd, &link).unwrap();
        let mut reading = Reading::new(&search);
        reading.file(a);
        assert_eq!(reading.held.len(), 0);
        std::fs::remove_file(&link).unwrap();
        reading.file(b.clone());
        drop(reading);
        let hits = search.hits.into_inner();
        assert_eq!(hits.first.into_keys().collect::<Vec<_>>(), [b]);
    }

    #[tokio::test]
    async fn a_file_too_large_to_be_searched_is_not_opened() {
        let (mut ctx, _data) = crate::engine::test_support::read_ctx(None, true).await;
        let dir = tempfile::tempdir().unwrap();
        ctx.cwd = super::super::canonical(dir.path());
        let (large, small) = (ctx.cwd.join("large"), ctx.cwd.join("small"));
        let file = std::fs::File::create(&large).unwrap();
        file.set_len(MOST_BYTES + 1).unwrap();
        std::fs::write(&small, "words").unwrap();
        let opened = |path: &PathBuf| crate::platform::counted::since("opened", path);
        assert_eq!((opened(&large), opened(&small)), (0, 0));
        let out = Grep.run(json!({"pattern": "words"}), &ctx).await;
        let out = tessera_proto::plain_text(&out.content);
        assert!(out.starts_with("1 matches in 1 files"), "{out}");
        assert_eq!((opened(&large), opened(&small)), (0, 1));
    }

    /// Many lines aren't held back sixteen times.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_file_with_many_hits_does_not_wait_for_others() {
        let (search, _dir, _data) = searching("words").await;
        let (few, many) = (search.ctx.cwd.join("few"), search.ctx.cwd.join("many"));
        std::fs::write(&few, "words\n").unwrap();
        std::fs::write(&many, "words\n".repeat(65)).unwrap();
        let mut reading = Reading::new(&search);
        reading.file(few);
        assert_eq!(reading.held.len(), 1);
        reading.file(many);
        assert_eq!(reading.held.len(), 0);
        assert_eq!(search.hits.lock().total, 66);
    }

    /// `settings.toml` holds the word at every moment, and is written anew
    /// every 20 ms while searches with a `glob` go through 10,000 folders.
    #[ignore = "by hand: it takes a while, and counts on time"]
    #[tokio::test(flavor = "multi_thread")]
    async fn a_file_written_anew_during_a_search_is_found() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use std::time::{Duration, Instant};
        // As other programs do it: Rust's own `rename` asks Windows for a
        // gentler way that many don't use.
        let put = |new: &std::path::Path, place: &std::path::Path| {
            if cfg!(windows) {
                let mut moving = std::process::Command::new("cmd");
                moving.args(["/d", "/c", "move", "/y"]).args([new, place]);
                return moving.output().is_ok_and(|out| out.status.success());
            }
            std::fs::rename(new, place).is_ok()
        };
        let (mut ctx, _data) = crate::engine::test_support::read_ctx(None, true).await;
        let dir = tempfile::tempdir().unwrap();
        let root = super::super::canonical(dir.path());
        ctx.cwd = root.clone();
        for n in 0..10_000 {
            let folder = root.join(format!("{}/part {}/folder {n}", n % 2, n % 80));
            std::fs::create_dir_all(&folder).unwrap();
            std::fs::write(folder.join("other.txt"), "text\n").unwrap();
        }
        let (place, new) = (root.join("settings.toml"), root.join("settings.new"));
        std::fs::write(&place, "needle\n").unwrap();
        let done = AtomicBool::new(false);
        let (moved, refused) = (AtomicUsize::new(0), AtomicUsize::new(0));
        let (mut found, began) = (0, Instant::now());
        std::thread::scope(|s| {
            s.spawn(|| {
                while !done.load(Ordering::Relaxed) {
                    if std::fs::write(&new, "needle\n").is_ok() {
                        let count = if put(&new, &place) { &moved } else { &refused };
                        count.fetch_add(1, Ordering::Relaxed);
                    }
                    std::thread::sleep(Duration::from_millis(20));
                }
            });
            for _ in 0..50 {
                let args = json!({"pattern": "needle", "glob": "*.toml"});
                let out = tokio::task::block_in_place(|| {
                    tokio::runtime::Handle::current().block_on(Grep.run(args, &ctx))
                });
                let out = tessera_proto::plain_text(&out.content);
                found += usize::from(!out.starts_with("No matches"));
            }
            done.store(true, Ordering::Relaxed);
        });
        let (moved, refused) = (moved.into_inner(), refused.into_inner());
        let each = began.elapsed() / 50;
        println!("found in {found} of 50, {each:?} each; {moved} moves, {refused} refused");
        // (It can be met in the moment it is read.)
        assert!(found >= 40 && refused <= 2);
    }

    fn walk(root: &std::path::Path, protected: super::super::Protected) -> Vec<PathBuf> {
        let found: Arc<Mutex<Vec<PathBuf>>> = Arc::default();
        walker(&super::super::canonical(root), None, protected)
            .unwrap()
            .run(|| {
                let found = found.clone();
                Box::new(move |e| {
                    if let Ok(e) = e {
                        found.lock().push(e.path().to_path_buf());
                    }
                    ignore::WalkState::Continue
                })
            });
        std::mem::take(&mut *found.lock())
    }

    #[test]
    fn files_are_found_by_what_was_typed_the_closest_first() {
        let dir = tempfile::tempdir().unwrap();
        let put = |p: &str| {
            let p = dir.path().join(p);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, "x").unwrap();
        };
        for p in [
            "README.md",
            "src/schedule.js",
            "src/lib/reschedule.js",
            "src/schedule/index.js",
            "test/my-schedule.js",
            "store/schedule.db",
            "node_modules/schedule/index.js",
            ".cache/schedule.txt",
            ".github/schedule.yml",
            "out/schedule.js",
        ] {
            put(p);
        }
        std::fs::create_dir(dir.path().join(".git")).unwrap();
        std::fs::write(dir.path().join(".gitignore"), "out/\n").unwrap();
        let find = |q: &str, most| {
            let protected = super::super::Protected {
                roots: vec![dir.path().join("store")],
                except: vec![],
            };
            find_files(dir.path(), q, most, protected)
        };
        assert_eq!(
            find("sched", 9),
            [
                "src/schedule.js",
                ".github/schedule.yml",
                "test/my-schedule.js",
                "src/lib/reschedule.js",
                "src/schedule/index.js"
            ]
        );
        assert_eq!(find("Sched", 1), ["src/schedule.js"]);
        assert_eq!(
            find("src/sch", 2),
            ["src/schedule.js", "src/schedule/index.js"]
        );
        // Its letters in this order, when nothing is closer.
        assert_eq!(find("rdme", 9), ["README.md"]);
        assert_eq!(find("", 9), ["README.md", ".gitignore"]);
        assert!(find("nothing like it", 9).is_empty());
    }

    #[test]
    fn walks_skip_protected_trees_however_the_root_is_spelled() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("home");
        std::fs::create_dir_all(home.join("work")).unwrap();
        std::fs::create_dir_all(home.join("store")).unwrap();
        std::fs::write(home.join("store/auth.json"), "x").unwrap();
        std::fs::write(home.join("work/a.txt"), "x").unwrap();
        let protected = super::super::Protected {
            roots: vec![home.join("store")],
            except: vec![],
        };
        // `work/..` names the parent without starting with it component-wise.
        let found = walk(&home.join("work/.."), protected);
        assert!(found.iter().any(|p| p.ends_with("work/a.txt")), "{found:?}");
        assert!(!found.iter().any(|p| p.ends_with("auth.json")), "{found:?}");
    }
}
