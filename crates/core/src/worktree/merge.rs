//! A helper's parent commit is the exact snapshot it saw, not necessarily
//! HEAD. Cherry-pick onto a copy of the lead's files in a disposable index.
//! Only the last ordinary (unstaged) patch touches the lead's working tree.

use std::collections::BTreeMap;

use super::*;
use crate::tools::file_object::{Destination, DirectoryScope};

fn result_ref(artifact: &str) -> String {
    // Never a branch or tag. No porcelain commit, checkout of a branch,
    // hook, remote operation or update of the lead's HEAD is involved.
    format!("refs/tessera/results/{artifact}")
}

async fn commit(top: &Path, tree: &str, parent: &str, sb: Sandbox<'_>) -> Result<String, String> {
    git_line(
        top,
        &["commit-tree", tree, "-p", parent, "-m", "Helper snapshot"],
        sb,
    )
    .await
}

fn destination(wt: &WorktreeState) -> Result<Destination, String> {
    let path = wt.patch_path().ok_or("Missing patch path")?;
    Destination::prepare_scoped(
        &path,
        |actual| {
            if actual != path {
                return Err("The patch destination was redirected.".into());
            }
            Ok(())
        },
        admission(),
        wt.common_scope.clone(),
    )
}

/// Save both forms before allowing the checkout to go away. The artifact
/// stays available for recall and continuation even after the ref is gone.
pub async fn save_result(
    store: &crate::store::Store,
    id: &str,
    name: &str,
    wt: &mut WorktreeState,
    d: Diff,
    sb: Sandbox<'_>,
) -> Result<(), String> {
    let previous = wt.clone();
    wt.brought_in.clear();
    wt.conflicts.clear();
    wt.files = d.files;
    wt.added = d.added;
    wt.removed = d.removed;
    if wt.files.is_empty() {
        wt.patch = None;
        wt.result = None;
        wt.status = WorktreeStatus::Empty;
    } else {
        let art = store
            .put_artifact(Some(id), &format!("patch {name}"), &d.patch)
            .map_err(|e| e.to_string())?;
        wt.patch = Some(art.clone());
        wt.status = WorktreeStatus::Pending;
        if wt.common_scope.is_some() && !store.is_private(id) {
            // Run ref plumbing inside the bound Git directory, not via a
            // .git file the helper could have redirected in the meantime.
            let top = verify(wt)?.to_owned();
            let base = commit(&top, &wt.base, &wt.head, sb).await?;
            let result = commit(&top, &d.tree, &base, sb).await?;
            wt.result = Some(result.clone());
            let file = destination(wt)?;
            file.write_bytes(None, &d.patch)
                .map_err(|e| e.to_string())?;
            // Register before update-ref, even if the helper hasn't yet
            // persisted its worktree state when the startup sweep lists it.
            if let Some(fresh) = store.new_results.lock().upgrade() {
                fresh.lock().insert(result_ref(&art));
            }
            if let Err(e) = git(
                &top,
                &["update-ref", "--no-deref", &result_ref(&art), &result, ""],
                None,
                sb,
            )
            .await
            {
                let _ = file.delete(&d.patch);
                return Err(e);
            }
        }
    }
    forget_result(store, &previous, sb).await;
    Ok(())
}

fn verify(wt: &WorktreeState) -> Result<&Path, String> {
    for scope in [&wt.repo_scope, &wt.git_scope] {
        scope
            .as_ref()
            .ok_or("Missing repository identity")?
            .verify()?;
    }
    let common = wt.common_scope.as_ref().ok_or("Missing Git directory")?;
    common.verify()?;
    Ok(common.path())
}

/// Sweep a snapshot when no helpers are publishing results.
pub async fn prune_results(states: &[WorktreeState], sb: Sandbox<'_>) {
    prune_results_at_start(states.to_vec(), &Default::default(), sb).await;
}

/// A crash after update-ref but before saving the helper can leave a ref
/// with no owner. Give each repository one deadline, not one per orphan.
pub(crate) async fn prune_results_at_start(
    states: Vec<WorktreeState>,
    fresh: &crate::store::ResultRefs,
    sb: Sandbox<'_>,
) {
    let mut repos = BTreeMap::new();
    for wt in states {
        if let Some(scope) = &wt.common_scope {
            repos
                .entry(scope.path().to_owned())
                .or_insert_with(Vec::new)
                .push(wt);
        }
    }
    for states in repos.into_values() {
        let sweep = prune_repo(states, fresh, sb);
        if tokio::time::timeout(std::time::Duration::from_secs(10), sweep)
            .await
            .is_err()
        {
            tracing::warn!("Helper ref cleanup timed out. Will try again at next start.");
        }
    }
}

async fn prune_repo(states: Vec<WorktreeState>, fresh: &crate::store::ResultRefs, sb: Sandbox<'_>) {
    let keep: std::collections::HashSet<_> = states
        .iter()
        .filter(|wt| wt.result.is_some())
        .filter_map(|wt| wt.patch.as_deref().map(result_ref))
        .collect();
    // Even checking a directory on a sleeping network mount may block.
    let Ok(Some(common)) = tokio::task::spawn_blocking(move || {
        states
            .iter()
            .find_map(|wt| verify(wt).ok().map(Path::to_owned))
    })
    .await
    else {
        return;
    };
    let Ok(refs) = git_line(
        &common,
        &[
            "for-each-ref",
            "--format=%(objectname) %(refname)",
            "refs/tessera/results/",
        ],
        sb,
    )
    .await
    else {
        return;
    };
    for line in refs.lines() {
        if let Some((tip, name)) = line.split_once(' ')
            && name.starts_with("refs/tessera/results/")
            && !keep.contains(name)
            && !fresh.lock().contains(name)
            && let Err(e) = git(
                &common,
                &["update-ref", "--no-deref", "-d", name, tip],
                None,
                sb,
            )
            .await
        {
            tracing::warn!("Could not prune helper ref: {e}");
        }
    }
}

pub async fn forget_result(store: &crate::store::Store, wt: &WorktreeState, sb: Sandbox<'_>) {
    if let Some(art) = &wt.patch
        && wt.result.is_some()
    {
        let patch = store.artifact(art).ok().flatten().map(|(_, p)| p);
        remove_result(wt, patch, sb).await;
    }
}

pub async fn remove_result(wt: &WorktreeState, patch: Option<Vec<u8>>, sb: Sandbox<'_>) {
    let (Some(art), Some(commit), Ok(common)) = (&wt.patch, &wt.result, verify(wt)) else {
        return;
    };
    if let Err(e) = git(
        common,
        &["update-ref", "--no-deref", "-d", &result_ref(art), commit],
        None,
        sb,
    )
    .await
    {
        tracing::warn!("Could not remove helper ref: {e}");
    }
    if let Some(bytes) = patch
        && let Ok(file) = destination(wt)
    {
        let _ = file.delete(&bytes);
    }
}

pub struct Merge {
    pub patch: Vec<u8>,
    pub conflicts: Vec<String>,
    pub markers: Vec<String>,
    pub receipts: BTreeMap<String, String>,
}

fn paths(bytes: &[u8]) -> Result<Vec<String>, String> {
    Ok(std::str::from_utf8(bytes)
        .map_err(|_| "A file name is not UTF-8")?
        .split_terminator('\0')
        .map(str::to_owned)
        .collect())
}

/// The raw record includes both modes and both full object IDs. Only the
/// exact unstaged output of a previous apply in this chat may bypass the
/// old patch check. Editing it again (or changing its HEAD blob) invalidates it.
async fn dirty(
    top: &Path,
    tree: &str,
    files: &[String],
    sb: Sandbox<'_>,
) -> Result<BTreeMap<String, String>, String> {
    let mut args = vec![
        "diff",
        "--raw",
        "--no-abbrev",
        "--no-renames",
        "--no-ext-diff",
        "--no-textconv",
        "-z",
        "HEAD",
        tree,
        "--",
    ];
    args.extend(files.iter().map(String::as_str));
    let raw = paths(&git(top, &args, None, sb).await?)?;
    let (pairs, extra) = raw.as_chunks::<2>();
    if !extra.is_empty() {
        return Err("Git returned an incomplete file record.".into());
    }
    Ok(pairs
        .iter()
        .map(|[record, file]| (file.clone(), record.clone()))
        .collect())
}

pub async fn merge(
    wt: &WorktreeState,
    files: &[String],
    receipts: &BTreeMap<String, String>,
    sb: Sandbox<'_>,
) -> Result<Merge, String> {
    verify(wt)?;
    let top = Path::new(&wt.repo);
    let tip = wt.result.as_deref().ok_or("Missing helper result")?;
    let base = git_line(
        top,
        &[
            "rev-parse",
            "--verify",
            &format!("{tip}^{{commit}}^1^{{commit}}"),
        ],
        sb,
    )
    .await
    .map_err(|_| "The helper commit or its base is missing. Use the patch by hand.")?;
    let path = Path::new(&wt.path).with_file_name(format!("merge-{}", crate::util::new_id()));
    if crate::tools::canonical(&path) != path {
        return Err("The merge folder was redirected.".into());
    }
    git(
        top,
        &[
            "worktree",
            "add",
            "--detach",
            "--no-checkout",
            "--quiet",
            &path.to_string_lossy(),
            &base,
        ],
        None,
        sb,
    )
    .await?;
    let result = merge_in(&path, wt, &base, tip, files, receipts, sb).await;
    cleanup(remove(top, &path, sb)).await;
    result
}

async fn merge_in(
    path: &Path,
    wt: &WorktreeState,
    base: &str,
    tip: &str,
    files: &[String],
    receipts: &BTreeMap<String, String>,
    sb: Sandbox<'_>,
) -> Result<Merge, String> {
    let top = Path::new(&wt.repo);
    let mut names = files.join("\0").into_bytes();
    names.push(0);
    git(path, &["read-tree", base], None, sb).await?;
    let selected;
    let theirs = if files.len() == wt.files.len() {
        tip
    } else {
        git(
            path,
            &[
                "restore",
                "--staged",
                "--source",
                tip,
                "--pathspec-from-file=-",
                "--pathspec-file-nul",
            ],
            Some(&names),
            sb,
        )
        .await?;
        let tree = git_line(path, &["write-tree"], sb).await?;
        selected = commit(path, &tree, base, sb).await?;
        git(path, &["read-tree", base], None, sb).await?;
        &selected
    };
    // Read only selected working files, including additions and deletions,
    // into the disposable checkout's index. Never refresh the real index.
    let meta = PathBuf::from(git_line(path, &["rev-parse", "--absolute-git-dir"], sb).await?);
    let common = wt.common_scope.as_ref().ok_or("Missing Git directory")?;
    if meta.parent() != Some(common.path().join("worktrees").as_path())
        || crate::tools::canonical(&meta) != meta
    {
        return Err("The merge index was redirected.".into());
    }
    let update = ["update-index", "--add", "--remove", "-z", "--stdin"];
    let cwd = wt.repo_scope.as_ref().ok_or("Missing repository")?.open()?;
    git_command(cwd, &update, Some(&names), sb, Some(&meta.join("index"))).await?;
    let ours = git_line(path, &["write-tree"], sb).await?;
    let mut check_paths = Vec::new();
    for (file, record) in dirty(top, &ours, files, sb).await? {
        if receipts.get(&file) != Some(&record) {
            check_paths.push(file);
        }
    }
    if !check_paths.is_empty() {
        let mut args = vec!["diff", base, tip];
        args.extend(PLAIN_DIFF);
        args.push("--");
        args.extend(check_paths.iter().map(String::as_str));
        let patch = git(top, &args, None, sb).await?;
        check(top, &patch, sb)
            .await
            .map_err(|e| format!("Uncommitted changes conflict ({e})"))?;
    }
    let mut args = vec!["ls-files", "-z", "--"];
    args.extend(files.iter().map(String::as_str));
    let present = git(path, &args, None, sb).await?;
    git(
        path,
        &["checkout-index", "-z", "--stdin"],
        Some(&present),
        sb,
    )
    .await?;
    let (_, clean) = git_command(
        DirectoryScope::capture(path)?.open()?,
        &["cherry-pick", "--no-commit", theirs],
        None,
        sb,
        None,
    )
    .await?;
    let mut conflicts = Vec::new();
    if !clean {
        let unmerged = git(
            path,
            &[
                "diff",
                "--name-only",
                "--diff-filter=U",
                "--no-ext-diff",
                "-z",
            ],
            None,
            sb,
        )
        .await?;
        conflicts = paths(&unmerged)?;
        if conflicts.is_empty() || conflicts.iter().any(|f| !files.contains(f)) {
            return Err("Git could not merge the selected files.".into());
        }
        // Include Git's markers in the final unstaged diff. For a binary
        // conflict Git keeps our copy and the full patch carries theirs.
        git(path, &update, Some(&unmerged), sb).await?;
    }
    let tree = git_line(path, &["write-tree"], sb).await?;
    let changed = paths(
        &git(
            path,
            &["diff", "--no-renames", "--name-only", "-z", &ours, &tree],
            None,
            sb,
        )
        .await?,
    )?;
    if changed.iter().any(|f| !files.contains(f)) {
        return Err("Git merged paths outside the selection.".into());
    }
    let mut args = vec!["diff", &ours, &tree];
    args.extend(PLAIN_DIFF);
    let patch = git(path, &args, None, sb).await?;
    let mut receipts = dirty(top, &tree, files, sb).await?;
    receipts.retain(|f, _| changed.contains(f) && !conflicts.contains(f));
    // A binary or delete/modify conflict need not leave any text markers.
    let markers = if conflicts.is_empty() {
        Vec::new()
    } else {
        let mut args = vec![
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "--name-only",
            "-z",
            "-G^<<<<<<<",
            &ours,
            &tree,
            "--",
        ];
        args.extend(conflicts.iter().map(String::as_str));
        paths(&git(path, &args, None, sb).await?)?
    };
    Ok(Merge {
        patch,
        conflicts,
        markers,
        receipts,
    })
}
