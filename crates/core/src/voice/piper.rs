//! One Piper model at a time. Only this task owns the child and its pipes.
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::{ChildStdin, ChildStdout};
use tokio::sync::{mpsc, oneshot, watch};
use tokio::time::{Instant, sleep_until, timeout_at};

use super::{Failure, Scratch, process, read_audio, space};

pub(super) const IDLE: Duration = Duration::from_secs(120);
// On other hosts the one-shot path is still available, but we don't keep a
// model running without an OS guarantee that it dies with Tessera.
const WARM: bool = cfg!(any(target_os = "linux", windows));

#[derive(Default)]
pub(super) struct Speaker {
    queue: OnceLock<mpsc::Sender<Work>>,
    generation: watch::Sender<u64>,
}

pub(super) struct Speech {
    pub bin: PathBuf,
    pub model: PathBuf,
    pub text: String,
    pub generation: u64,
    pub check: bool,
}

enum Work {
    Speak(Request),
    Warm {
        bin: PathBuf,
        model: PathBuf,
        generation: u64,
    },
}

struct Request {
    speech: Speech,
    limit: Duration,
    deadline: Instant,
    reply: oneshot::Sender<Result<Vec<u8>, Failure>>,
}

fn late() -> Failure {
    Failure::Failed("Piper took too long to make speech.".into())
}

fn changed() -> Failure {
    Failure::Failed("The voice settings changed. Try again.".into())
}

fn stopped() -> Failure {
    Failure::Failed("The server's voice stopped.".into())
}

impl Speaker {
    pub fn generation(&self) -> u64 {
        *self.generation.borrow()
    }

    pub fn reset(&self) {
        self.generation.send_modify(|n| *n = n.wrapping_add(1));
    }

    fn queue(&self, scratch: &Path) -> &mpsc::Sender<Work> {
        self.queue.get_or_init(|| {
            let (tx, rx) = mpsc::channel(16);
            tokio::spawn(serve(rx, self.generation.subscribe(), scratch.to_owned()));
            tx
        })
    }

    pub(super) fn warm(&self, scratch: &Path, bin: PathBuf, model: PathBuf, generation: u64) {
        if WARM {
            // Never queue more work ahead of waiting speech.
            let queue = self.queue(scratch);
            if queue.capacity() == queue.max_capacity() {
                let _ = queue.try_send(Work::Warm {
                    bin,
                    model,
                    generation,
                });
            }
        }
    }

    pub async fn speak(
        &self,
        scratch: &Path,
        speech: Speech,
        limit: Duration,
    ) -> Result<Vec<u8>, Failure> {
        let queue = self.queue(scratch);
        let (reply, result) = oneshot::channel();
        let deadline = Instant::now() + limit;
        // Waiting for a slot would let callers pile up outside the queue.
        queue
            .try_send(Work::Speak(Request {
                speech,
                limit,
                deadline,
                reply,
            }))
            .map_err(|e| match e {
                mpsc::error::TrySendError::Full(_) => Failure::Busy,
                mpsc::error::TrySendError::Closed(_) => stopped(),
            })?;
        timeout_at(deadline, result)
            .await
            .map_err(|_| late())?
            .map_err(|_| stopped())?
    }
}

async fn retire(worker: &mut Option<Worker>) {
    if let Some(worker) = worker.take() {
        worker.child.stop().await;
    }
}

async fn serve(
    mut queue: mpsc::Receiver<Work>,
    mut generation: watch::Receiver<u64>,
    scratch: PathBuf,
) {
    let mut worker: Option<Worker> = None;
    let mut idle = Instant::now();
    let mut current = *generation.borrow_and_update();
    loop {
        let next = tokio::select! {
            biased;
            _ = generation.changed() => {
                retire(&mut worker).await;
                if generation.has_changed().is_err() { break; }
                current = *generation.borrow_and_update();
                continue;
            }
            _ = sleep_until(idle), if worker.is_some() => {
                retire(&mut worker).await;
                continue;
            }
            // Between requests the pinned worker writes nothing. Exit/EOF or
            // unexpected stdout means we must not reuse its input or output.
            _ = async { worker.as_mut().unwrap().output.read_u8().await }, if worker.is_some() => {
                retire(&mut worker).await;
                continue;
            }
            next = queue.recv() => next,
        };
        let Request {
            speech,
            limit,
            deadline,
            mut reply,
        } = match next {
            Some(Work::Speak(request)) => request,
            Some(Work::Warm {
                bin,
                model,
                generation,
            }) => {
                if worker.is_none() && generation == current {
                    worker = Worker::start(&scratch, &bin, &model).await.ok();
                    idle = Instant::now() + IDLE;
                }
                continue;
            }
            None => break,
        };
        if reply.is_closed() || Instant::now() >= deadline {
            continue;
        }
        let chosen = *generation.borrow_and_update();
        if chosen != current {
            retire(&mut worker).await;
            current = chosen;
        }
        if speech.generation != current {
            let _ = reply.send(Err(changed()));
            continue;
        }
        let result = tokio::select! {
            biased;
            _ = reply.closed() => None,
            _ = generation.changed() => Some(Err(changed())),
            _ = sleep_until(deadline) => Some(Err(late())),
            result = render(&mut worker, &scratch, &speech, limit, deadline) => {
                idle = Instant::now() + IDLE;
                let _ = reply.send(result);
                continue;
            }
        };
        // A partial write or an unread completion can't be handed to the
        // next caller. Reap first, even though the caller need not wait.
        if let Some(result) = result {
            let _ = reply.send(result);
        }
        retire(&mut worker).await;
    }
    retire(&mut worker).await;
}

async fn render(
    worker: &mut Option<Worker>,
    scratch: &Path,
    speech: &Speech,
    limit: Duration,
    deadline: Instant,
) -> Result<Vec<u8>, Failure> {
    if worker
        .as_ref()
        .is_some_and(|w| w.model != speech.model || w.bin != speech.bin)
    {
        retire(worker).await;
    }
    if WARM && !speech.check {
        // Give a hung worker and its replacement a share of the remaining
        // time. Leave at least half for the ordinary one-shot fallback.
        let attempt = deadline.saturating_duration_since(Instant::now()) / 4;
        for _ in 0..2 {
            let until = Instant::now() + attempt;
            let result = timeout_at(until, async {
                if worker.is_none() {
                    *worker = Some(Worker::start(scratch, &speech.bin, &speech.model).await?);
                }
                worker.as_mut().unwrap().speak(&speech.text, limit).await
            })
            .await;
            if let Ok(Ok(wav)) = result {
                return Ok(wav);
            }
            retire(worker).await;
        }
    }
    retire(worker).await;
    one_shot(
        scratch,
        speech,
        deadline.saturating_duration_since(Instant::now()),
    )
    .await
}

/// Where Piper, running in `here`, finds its files. On Windows it also has
/// to be told of the pronunciations beside it: it asks for its own folder's
/// name, and ends where the system's letters can't write that.
fn files(here: &Path, bin: &Path, model: &Path) -> Vec<String> {
    let mut args = vec!["--model".into(), process::told(here, model)];
    if cfg!(windows) {
        let sounds = bin.with_file_name("espeak-ng-data");
        args.extend(["--espeak_data".into(), process::told(here, &sounds)]);
    }
    args
}

pub(super) async fn one_shot(
    scratch: &Path,
    speech: &Speech,
    limit: Duration,
) -> Result<Vec<u8>, Failure> {
    let tmp = Scratch::new(scratch).map_err(Failure::Failed)?;
    let out = tmp.dir.join("out.wav");
    let mut args = files(&tmp.dir, &speech.bin, &speech.model);
    args.extend(["--output_file".into(), process::told(&tmp.dir, &out)]);
    super::run(
        &speech.bin,
        &args,
        Some(format!("{}\n", speech.text)),
        &tmp.dir,
        limit,
    )
    .await?;
    read_audio(&out).await
}

struct Worker {
    child: process::Child,
    input: ChildStdin,
    output: ChildStdout,
    active: Option<Scratch>,
    scratch: Scratch,
    bin: PathBuf,
    model: PathBuf,
}

impl Worker {
    async fn start(scratch: &Path, bin: &Path, model: &Path) -> Result<Self, Failure> {
        let scratch = Scratch::new(scratch).map_err(Failure::Failed)?;
        let mut args = files(&scratch.dir, bin, model);
        args.extend(["--json-input", "--output_dir", ".", "--quiet"].map(String::from));
        // RLIMIT_CPU counts across the life of the worker, not one request.
        // Recycle on exhaustion; each request still gets a wall-clock limit.
        let limits = process::Limits::engine(Duration::from_secs(300));
        space::admit(
            space::available(&scratch.dir).map_err(Failure::Failed)?,
            limits.files,
        )
        .map_err(Failure::Failed)?;
        let mut child = process::spawn(bin, &args, &scratch.dir, limits, true, true).await?;
        let input = child.process.stdin.take().expect("piped stdin");
        let output = child.process.stdout.take().expect("piped stdout");
        Ok(Self {
            child,
            input,
            output,
            active: None,
            scratch,
            bin: bin.to_owned(),
            model: model.to_owned(),
        })
    }

    async fn speak(&mut self, text: &str, limit: Duration) -> Result<Vec<u8>, Failure> {
        // Keep the request's folder until after the child is reaped on failure.
        self.active = Some(Scratch::new(&self.scratch.dir).map_err(Failure::Failed)?);
        let tmp = &self.active.as_ref().unwrap().dir;
        let name = format!("{}/out.wav", tmp.file_name().unwrap().to_string_lossy());
        let mut json = serde_json::json!({"text": text, "output_file": name}).to_string();
        json.push('\n');
        let limits = process::Limits::engine(limit);
        let check = |used| {
            space::admit(
                space::available(&self.scratch.dir)?,
                limits.files.saturating_sub(used),
            )
        };
        let out = tmp.join("out.wav");
        let work = async {
            self.input
                .write_all(json.as_bytes())
                .await
                .map_err(|_| stopped())?;
            // Piper 2023.11.14-2's output-dir mode closes the WAV, then
            // flushes its path and a newline to stdout, including in quiet mode.
            // Read exactly this marker, never an arbitrary line or diagnostics.
            let mut marker = vec![0; name.len()];
            self.output
                .read_exact(&mut marker)
                .await
                .map_err(|_| stopped())?;
            if marker != name.as_bytes() {
                return Err(stopped());
            }
            let mut end = self.output.read_u8().await.map_err(|_| stopped())?;
            if end == b'\r' {
                end = self.output.read_u8().await.map_err(|_| stopped())?;
            }
            if end != b'\n' {
                return Err(stopped());
            }
            process::check_files(&self.scratch.dir, limits, &check)
                .map_err(|e| Failure::Failed(e.to_string()))?;
            read_audio(&out).await
        };
        let result = tokio::select! {
            result = work => result,
            err = process::watch_files(&self.scratch.dir, limits, &check) => Err(Failure::Failed(err.to_string())),
        };
        if result.is_ok() {
            self.active.take();
        }
        result
    }
}
