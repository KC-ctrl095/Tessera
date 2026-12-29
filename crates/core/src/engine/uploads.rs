//! Stage uploads before queue admission. Only committed files are offered to clients.
use super::*;

#[derive(Debug, Default)]
pub(super) struct UploadBatch {
    staging: Option<tempfile::TempDir>,
    destinations: Vec<PathBuf>,
    /// What the person calls each of them: on disk a second one of the same name has a number,
    /// and a sign that can't stand in a file's name is another one.
    names: Vec<String>,
    linked: usize,
    created_session_dir: bool,
    created_root: bool,
}

impl UploadBatch {
    fn stage(&mut self, dir: &Path, name: &str, bytes: &[u8]) -> Result<PathBuf, ApiError> {
        let staging = match &self.staging {
            Some(staging) => staging,
            None => {
                let root = dir.parent().ok_or_else(|| bad("Invalid upload folder"))?;
                // On the same filesystem as the destination, without creating a
                // chat's upload folder before its edit has passed validation.
                let near = if root.is_dir() {
                    root
                } else {
                    root.parent().unwrap_or(root)
                };
                std::fs::create_dir_all(near).map_err(internal)?;
                self.staging
                    .insert(tempfile::tempdir_in(near).map_err(internal)?)
            }
        };
        let disk = super::notify::disk_name(name);
        let mut path = dir.join(&disk);
        let mut n = 1;
        let (stem, ext) = disk
            .rsplit_once('.')
            .map_or((disk.as_str(), String::new()), |(s, e)| {
                (s, format!(".{e}"))
            });
        while path.symlink_metadata().is_ok() || self.destinations.contains(&path) {
            path = dir.join(format!("{stem} ({n}){ext}"));
            n += 1;
        }
        crate::config::write_atomic(
            &staging.path().join(self.destinations.len().to_string()),
            bytes,
            true,
        )
        .map_err(internal)?;
        self.destinations.push(path.clone());
        self.names.push(name.to_string());
        Ok(path)
    }

    pub(super) fn publish(&mut self) -> Result<(), ApiError> {
        let Some(staging) = &self.staging else {
            return Ok(());
        };
        let dir = self.destinations[0].parent().expect("staged upload folder");
        self.created_root = create_upload_dir(dir.parent().expect("upload root"))?;
        self.created_session_dir = create_upload_dir(dir)?;
        for (i, path) in self.destinations.iter().enumerate() {
            // Never overwrite a file uploaded while this edit was being prepared.
            std::fs::hard_link(staging.path().join(i.to_string()), path).map_err(internal)?;
            self.linked += 1;
        }
        Ok(())
    }

    pub(super) fn commit(mut self, inner: &Inner, session_id: &str) {
        self.linked = 0;
        self.created_session_dir = false;
        self.created_root = false;
        for (path, name) in self.destinations.iter().zip(&self.names) {
            inner.offer_file(path, Some(name), Some(session_id), None, "upload");
        }
    }
}

fn create_upload_dir(dir: &Path) -> Result<bool, ApiError> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    match builder.create(dir) {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists && dir.is_dir() => Ok(false),
        Err(e) => Err(internal(e)),
    }
}

impl Drop for UploadBatch {
    fn drop(&mut self) {
        for path in &self.destinations[..self.linked] {
            let _ = std::fs::remove_file(path);
        }
        if let Some(dir) = self.destinations.first().and_then(|p| p.parent()) {
            if self.created_session_dir {
                let _ = std::fs::remove_dir(dir);
            }
            if self.created_root
                && let Some(root) = dir.parent()
            {
                let _ = std::fs::remove_dir(root);
            }
        }
    }
}

impl Inner {
    /// Turn attached files into something the agent can use: images stay
    /// images, other files are saved where tools can read them (text files
    /// are inlined too). Private chats keep everything in memory: text and
    /// images only.
    pub(super) fn stage_attachments(
        &self,
        session_id: &str,
        content: &mut Vec<ContentPart>,
        files: Vec<tessera_proto::Attachment>,
        (kept_count, mut total): (usize, usize),
    ) -> Result<UploadBatch, ApiError> {
        use base64::Engine as _;
        const MAX_FILE: usize = tessera_proto::MAX_FILE_ATTACHMENT_BYTES;
        const MAX_INLINE: usize = 64 << 10;
        if kept_count.saturating_add(files.len()) > 10 {
            return Err(bad("attach at most 10 files at a time"));
        }
        let private = self.rt(session_id)?.st.lock().info.private;
        let dir = self.paths.uploads_dir().join(session_id);
        let mut uploads = UploadBatch::default();
        let mut prepared = Vec::with_capacity(files.len());
        for f in files {
            let name: String = f
                .name
                .rsplit(['/', '\\'])
                .next()
                .unwrap_or("")
                .chars()
                .filter(|c| !c.is_control())
                .take(120)
                .collect();
            let name = if name.trim().is_empty() || name == "." || name == ".." {
                "file".to_string()
            } else {
                name.trim().to_string()
            };
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(f.data.trim())
                .map_err(|_| bad(format!("{name}: not valid base64")))?;
            total = total.saturating_add(bytes.len());
            if bytes.len() > MAX_FILE || total > tessera_proto::MAX_MESSAGE_ATTACHMENT_BYTES {
                return Err(bad(format!(
                    "{name} is too large (25 MB per file, 50 MB per message)"
                )));
            }
            let mime = f
                .mime
                .split(';')
                .next()
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            let image = matches!(
                mime.as_str(),
                "image/png" | "image/jpeg" | "image/gif" | "image/webp"
            );
            // A picture no provider takes stays a file (it would break
            // every request of the chat after it).
            let unfit = image.then(|| crate::tools::images::unfit(&bytes)).flatten();
            if let (Some(why), true) = (&unfit, private) {
                return Err(bad(format!("{name} can't be shown to the model: {why}")));
            }
            let inline_text = std::str::from_utf8(&bytes)
                .ok()
                .filter(|t| !t.contains('\0'));
            if private && !image && !inline_text.is_some_and(|t| t.len() <= 4 * MAX_INLINE) {
                return Err(bad(format!(
                    "{name}: private chats can take text files and images only, because nothing from them is written to disk"
                )));
            }
            prepared.push((name, mime, f.data, bytes, image, unfit));
        }
        for (name, mime, data, bytes, image, unfit) in prepared {
            if image && unfit.is_none() {
                content.push(ContentPart::Image {
                    mime,
                    data: data.into(),
                });
                if private {
                    continue;
                }
            }
            let text = std::str::from_utf8(&bytes)
                .ok()
                .filter(|t| !t.contains('\0'));
            let size = crate::util::human_bytes(bytes.len() as u64);
            if private {
                let t = text.expect("private attachments were checked before storing");
                content.push(ContentPart::text(format!(
                    "[Attached file: {name} · {size}]\n```\n{t}\n```"
                )));
                continue;
            }
            let path = uploads.stage(&dir, &name, &bytes)?;
            if image {
                // Also on disk, for models without vision and for tools.
                let mut note = format!(
                    "[Attached image: {name} · {size} · saved at {}]",
                    path.display()
                );
                if let Some(why) = unfit {
                    note.push_str(&format!(
                        "\n(Not shown to the model: {why}. {})",
                        crate::tools::images::SHRINK_HINT
                    ));
                }
                content.push(ContentPart::text(note));
                continue;
            }
            let mut note = format!(
                "[Attached file: {name} · {size} · saved at {}]",
                path.display()
            );
            match text {
                Some(t) if t.len() <= MAX_INLINE => note.push_str(&format!("\n```\n{t}\n```")),
                Some(_) => note.push_str("\n(Large text file: read it with the `read` tool.)"),
                None => note.push_str(
                    "\n(Binary file: use tools that understand it, e.g. `pdftotext` for PDFs.)",
                ),
            }
            content.push(ContentPart::text(note));
        }
        Ok(uploads)
    }
}
