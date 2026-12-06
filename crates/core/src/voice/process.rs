//! Bound private speech subprocesses, including their pipes and descendants.
use std::path::Path;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};

use super::Failure;

pub(super) const AUDIO_BYTES: u64 = 16 * 1024 * 1024;
pub(super) const AUDIO_SECONDS: f64 = 120.0;
pub(super) const UNPACK_BYTES: u64 = 512 * 1024 * 1024;

#[derive(Clone, Copy)]
pub(super) struct Limits {
    pub time: Duration,
    pub output: usize,
    pub memory: u64,
    pub files: u64,
}
impl Limits {
    pub fn engine(time: Duration) -> Self {
        Self {
            time,
            output: 256 * 1024,
            memory: 2 * 1024 * 1024 * 1024,
            files: AUDIO_BYTES * 2,
        }
    }
}

struct Tree {
    #[cfg(unix)]
    pid: u32,
    #[cfg(windows)]
    job: crate::platform::windows::TreeJob,
}
impl Drop for Tree {
    fn drop(&mut self) {
        #[cfg(unix)]
        // SAFETY: our own child's dedicated process group, never another job.
        unsafe {
            libc::kill(-(self.pid as i32), libc::SIGKILL);
        }
        #[cfg(windows)]
        self.job.end();
    }
}

async fn bounded(mut pipe: impl AsyncRead + Unpin, cap: usize) -> std::io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    let mut buf = [0; 8192];
    loop {
        let n = pipe.read(&mut buf).await?;
        if n == 0 {
            return Ok(bytes);
        }
        if bytes.len().saturating_add(n) > cap {
            return Err(std::io::Error::other(
                "speech engine output is larger than allowed",
            ));
        }
        bytes.extend_from_slice(&buf[..n]);
    }
}

pub(super) fn check_files(
    tmp: &Path,
    limits: Limits,
    check: &(dyn Fn(u64) -> Result<(), String> + Sync),
) -> std::io::Result<()> {
    let used = folder_bytes(tmp, &mut 4096)?;
    check(used).map_err(std::io::Error::other)?;
    if used > limits.files {
        return Err(std::io::Error::other(
            "speech engine files are larger than allowed",
        ));
    }
    Ok(())
}

pub(super) async fn watch_files(
    tmp: &Path,
    limits: Limits,
    check: &(dyn Fn(u64) -> Result<(), String> + Sync),
) -> std::io::Error {
    let mut interval = tokio::time::interval(Duration::from_millis(50));
    loop {
        interval.tick().await;
        if let Err(error) = check_files(tmp, limits, check) {
            return error;
        }
    }
}

pub(super) struct Child {
    tree: Option<Tree>,
    pub process: tokio::process::Child,
}

impl Child {
    pub async fn stop(&mut self) {
        self.tree.take();
        let _ = self.process.kill().await;
    }
}
fn folder_bytes(path: &Path, remaining: &mut usize) -> std::io::Result<u64> {
    let mut size = 0u64;
    for entry in std::fs::read_dir(path)? {
        if *remaining == 0 {
            return Err(std::io::Error::other("too many speech engine files"));
        }
        *remaining -= 1;
        let entry = entry?;
        let meta = entry.path().symlink_metadata()?;
        size = size.saturating_add(if meta.is_dir() {
            folder_bytes(&entry.path(), remaining)?
        } else {
            meta.len()
        });
    }
    Ok(size)
}

pub(super) async fn run(
    bin: &Path,
    args: &[String],
    stdin: Option<String>,
    tmp: &Path,
    limits: Limits,
) -> Result<Vec<u8>, Failure> {
    run_checked(bin, args, stdin, tmp, limits, &|used| {
        super::space::admit(
            super::space::available(tmp)?,
            limits.files.saturating_sub(used),
        )
    })
    .await
}

pub(super) fn spawn(
    bin: &Path,
    args: &[String],
    tmp: &Path,
    limits: Limits,
    input: bool,
    warm: bool,
) -> Result<Child, Failure> {
    use std::process::Stdio;
    let mut cmd = tokio::process::Command::new(bin);
    cmd.args(args)
        .current_dir(tmp)
        .env_clear()
        .env("TMPDIR", tmp)
        .env("TMP", tmp)
        .env("TEMP", tmp)
        .stdin(if input { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        // Never propagate engine diagnostics; they can contain private words.
        .stderr(if warm { Stdio::null() } else { Stdio::piped() })
        .kill_on_drop(true);
    #[cfg(unix)]
    {
        cmd.process_group(0);
        #[cfg(target_os = "linux")]
        let parent = std::process::id() as libc::pid_t;
        // SAFETY: async-signal-safe calls only between fork and exec.
        unsafe {
            cmd.pre_exec(move || {
                #[cfg(target_os = "linux")]
                if warm {
                    if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL, 0, 0, 0) != 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                    // Close the race if the server died between fork and prctl.
                    if libc::getppid() != parent {
                        return Err(std::io::Error::from_raw_os_error(libc::ESRCH));
                    }
                }
                crate::tools::bash::yield_to_server();
                for (resource, value) in [
                    (libc::RLIMIT_AS, limits.memory),
                    (libc::RLIMIT_FSIZE, limits.files),
                    (libc::RLIMIT_CPU, limits.time.as_secs().max(1)),
                    (libc::RLIMIT_CORE, 0),
                ] {
                    let limit = libc::rlimit {
                        rlim_cur: value as _,
                        rlim_max: value as _,
                    };
                    if libc::setrlimit(resource, &limit) != 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                }
                Ok(())
            });
        }
    }
    #[cfg(windows)]
    for k in ["SystemRoot", "windir"] {
        if let Some(v) = std::env::var_os(k) {
            cmd.env(k, v);
        }
    }
    let name = bin.file_name().unwrap_or_default().to_string_lossy();
    #[cfg(windows)]
    let child = crate::platform::windows::spawn_in_job(
        &mut cmd,
        crate::platform::windows::CREATE_NO_WINDOW
            | crate::platform::windows::BELOW_NORMAL_PRIORITY_CLASS,
        crate::platform::windows::Job::Voice {
            memory: limits.memory as usize,
        },
    );
    #[cfg(not(windows))]
    let child = cmd.spawn();
    let child = child.map_err(|e| Failure::Failed(format!("{name} didn't start: {e}")))?;
    let pid = child
        .id()
        .ok_or_else(|| Failure::Failed("speech engine has no process id".into()))?;
    let tree = Tree {
        #[cfg(unix)]
        pid,
        #[cfg(windows)]
        job: crate::platform::windows::take_job(pid)
            .ok_or_else(|| Failure::Failed("speech engine has no Windows job".into()))?,
    };
    Ok(Child {
        tree: Some(tree),
        process: child,
    })
}

pub(super) async fn run_checked(
    bin: &Path,
    args: &[String],
    stdin: Option<String>,
    tmp: &Path,
    limits: Limits,
    check: &(dyn Fn(u64) -> Result<(), String> + Sync),
) -> Result<Vec<u8>, Failure> {
    check(0).map_err(Failure::Failed)?;
    let started = tokio::time::Instant::now();
    let mut child = spawn(bin, args, tmp, limits, stdin.is_some(), false)?;
    let mut input = child.process.stdin.take();
    let stdout = child.process.stdout.take().expect("piped stdout");
    let stderr = child.process.stderr.take().expect("piped stderr");

    let work = async {
        tokio::try_join!(
            async {
                if let (Some(text), Some(input)) = (stdin, input.as_mut()) {
                    input.write_all(text.as_bytes()).await?;
                }
                drop(input);
                Ok::<_, std::io::Error>(())
            },
            bounded(stdout, limits.output),
            async {
                bounded(stderr, limits.output.min(64 * 1024))
                    .await
                    .map(drop)
            },
            child.process.wait(),
        )
    };
    // One absolute deadline covers stdin, stdout drainage and exit.
    let result = tokio::time::timeout_at(started + limits.time, async {
        tokio::select! { out = work => out, bad = watch_files(tmp, limits, check) => Err(bad) }
    })
    .await;
    child.tree.take(); // also stops descendants after an otherwise successful exit
    if !matches!(&result, Ok(Ok(_))) {
        child.stop().await;
    }
    let name = bin.file_name().unwrap_or_default().to_string_lossy();
    let (_, out, (), status) = result
        .map_err(|_| {
            Failure::Failed(format!(
                "{name} took longer than {} ms",
                limits.time.as_millis()
            ))
        })?
        .map_err(|e| Failure::Failed(format!("{name} failed: {e}")))?;
    check_files(tmp, limits, check)
        .map_err(|e| Failure::Failed(format!("can't check speech engine files: {e}")))?;
    if !status.success() {
        #[cfg(unix)]
        {
            use std::os::unix::process::ExitStatusExt as _;
            if status.signal() == Some(libc::SIGILL) {
                // A build can require CPU features this machine lacks. Use the
                // OS signal, not the engine's potentially sensitive stderr.
                return Err(Failure::Failed(format!(
                    "{name} stopped: Illegal instruction (this build may require CPU features unavailable here)"
                )));
            }
        }
        return Err(Failure::Failed(format!("{name} stopped ({status})")));
    }
    Ok(out)
}
