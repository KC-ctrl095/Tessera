//! Direct ConPTY (Windows 10 1809+) with non-inherited pipes and a mandatory Job.
//! Pipe IO and ClosePseudoConsole never block a Tokio worker. ConPTY can block
//! during close until its output is drained, so the reader stays alive in discard
//! mode until that call returns. Every error path uses the same cleanup.
use super::{choose_shell, clamp_size, command_line, environment_from, shell_start};
use parking_lot::Mutex;
use std::{
    ffi::OsString,
    io,
    mem::size_of,
    os::windows::ffi::OsStrExt,
    os::windows::io::AsRawHandle,
    path::PathBuf,
    ptr,
    sync::{
        Arc, Weak,
        atomic::{AtomicU8, Ordering},
        mpsc,
    },
    thread,
    time::Duration,
};
use tokio::sync::{Mutex as AsyncMutex, mpsc as async_mpsc, oneshot};
use windows_sys::Win32::{
    Foundation::{CloseHandle, ERROR_OPERATION_ABORTED, GetLastError, HANDLE, WAIT_OBJECT_0},
    Storage::FileSystem::{ReadFile, WriteFile},
    System::{
        Console::{COORD, ClosePseudoConsole, CreatePseudoConsole, HPCON, ResizePseudoConsole},
        IO::CancelSynchronousIo,
        JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectExtendedLimitInformation,
            SetInformationJobObject, TerminateJobObject,
        },
        Pipes::CreatePipe,
        Threading::{
            CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, CreateProcessW,
            DeleteProcThreadAttributeList, EXTENDED_STARTUPINFO_PRESENT, GetExitCodeProcess,
            INFINITE, InitializeProcThreadAttributeList, LPPROC_THREAD_ATTRIBUTE_LIST,
            PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, PROCESS_INFORMATION, ResumeThread,
            STARTF_USESTDHANDLES, STARTUPINFOEXW, TerminateProcess, UpdateProcThreadAttribute,
            WaitForSingleObject,
        },
    },
};

struct Handle(HANDLE);
// Each pipe has exactly one IO thread; process and Job handles support concurrent
// queries. Owning handles stay alive until every use of their Arc is over.
unsafe impl Send for Handle {}
unsafe impl Sync for Handle {}
impl Drop for Handle {
    fn drop(&mut self) {
        unsafe {
            CloseHandle(self.0);
        }
    }
}
impl Handle {
    fn new(raw: HANDLE) -> io::Result<Self> {
        if raw.is_null() {
            Err(io::Error::last_os_error())
        } else {
            Ok(Self(raw))
        }
    }
}

fn pipe() -> io::Result<(Handle, Handle)> {
    let (mut read, mut write) = (ptr::null_mut(), ptr::null_mut());
    // Null security attributes: neither end is inheritable, ever.
    if unsafe { CreatePipe(&mut read, &mut write, ptr::null(), 0) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok((Handle(read), Handle(write)))
}
fn job() -> io::Result<Handle> {
    let job = Handle::new(unsafe { CreateJobObjectW(ptr::null(), ptr::null()) })?;
    let limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
        BasicLimitInformation:
            windows_sys::Win32::System::JobObjects::JOBOBJECT_BASIC_LIMIT_INFORMATION {
                LimitFlags: JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
                ..Default::default()
            },
        ..Default::default()
    };
    if unsafe {
        SetInformationJobObject(
            job.0,
            JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(job)
}

struct Attributes {
    storage: Vec<usize>,
    initialized: bool,
}
impl Attributes {
    fn pointer(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
        self.storage.as_mut_ptr().cast()
    }
    fn new(console: HPCON) -> io::Result<Self> {
        let mut bytes = 0;
        unsafe {
            InitializeProcThreadAttributeList(ptr::null_mut(), 1, 0, &mut bytes);
        }
        if bytes == 0 {
            return Err(io::Error::last_os_error());
        }
        let mut out = Self {
            storage: vec![0; bytes.div_ceil(size_of::<usize>())],
            initialized: false,
        };
        if unsafe { InitializeProcThreadAttributeList(out.pointer(), 1, 0, &mut bytes) } == 0 {
            return Err(io::Error::last_os_error());
        }
        out.initialized = true;
        if unsafe {
            UpdateProcThreadAttribute(
                out.pointer(),
                0,
                PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE as usize,
                console as *const _,
                size_of::<HPCON>(),
                ptr::null_mut(),
                ptr::null(),
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(out)
    }
}
impl Drop for Attributes {
    fn drop(&mut self) {
        if self.initialized {
            unsafe {
                DeleteProcThreadAttributeList(self.pointer());
            }
        }
    }
}

pub struct Account {
    pub home: PathBuf,
    pub shell: PathBuf,
}
pub fn account() -> io::Result<Account> {
    let home = std::env::var_os("USERPROFILE")
        .filter(|h| !h.is_empty())
        .map(PathBuf::from)
        .filter(|h| h.is_absolute() && h.is_dir())
        .ok_or_else(|| io::Error::other("this account has no usable home folder"))?;
    // Never execute a shell from the working directory or a relative PATH entry.
    let shell = choose_shell(|name| {
        std::env::var_os("PATH")
            .and_then(|paths| {
                std::env::split_paths(&paths)
                    .filter(|p| p.is_absolute())
                    .map(|p| p.join(name))
                    .find(|p| p.is_file())
            })
            .or_else(|| {
                let system = PathBuf::from(std::env::var_os("SystemRoot")?).join("System32");
                let path = match name {
                    "powershell.exe" => system.join("WindowsPowerShell/v1.0/powershell.exe"),
                    "cmd.exe" => system.join("cmd.exe"),
                    _ => return None,
                };
                (path.is_absolute() && path.is_file()).then_some(path)
            })
    })
    .ok_or_else(|| io::Error::other("no PowerShell or cmd shell found on this account"))?;
    Ok(Account { home, shell })
}
impl Account {
    pub fn shell_start(&self) -> (OsString, Vec<OsString>) {
        shell_start(&self.shell)
    }
    pub fn environment(&self) -> Vec<(OsString, OsString)> {
        environment_from(std::env::vars_os(), &self.home, &self.shell)
    }
}

/// Mirrors the Unix spawn contract, but cannot accept confinement or a UID switch.
/// Windows terminals deliberately run only as this process's local account.
pub struct Start {
    pub program: OsString,
    pub args: Vec<OsString>,
    pub cwd: PathBuf,
    pub env: Vec<(OsString, OsString)>,
    pub sandbox: Option<crate::sandbox::Prepared>,
    pub cols: u16,
    pub rows: u16,
}
pub struct Spawned {
    pub pty: Pty,
    pub child: Child,
    pub pid: u32,
}
pub struct Child {
    handle: Arc<Handle>,
    /// Comes when the shell has ended (from a thread that waits for it).
    ended: Option<oneshot::Receiver<()>>,
}
impl Child {
    fn new(handle: Arc<Handle>) -> io::Result<Self> {
        let (tx, ended) = oneshot::channel();
        let waits = handle.clone();
        thread::Builder::new()
            .name("terminal-end".into())
            .spawn(move || {
                unsafe { WaitForSingleObject(waits.0, INFINITE) };
                let _ = tx.send(());
            })?;
        Ok(Self {
            handle,
            ended: Some(ended),
        })
    }
    pub async fn wait(&mut self) -> io::Result<std::process::ExitStatus> {
        use std::os::windows::process::ExitStatusExt;
        if let Some(ended) = &mut self.ended {
            let _ = ended.await;
            self.ended = None;
        }
        let mut code = 0;
        if unsafe { WaitForSingleObject(self.handle.0, 0) } != WAIT_OBJECT_0
            || unsafe { GetExitCodeProcess(self.handle.0, &mut code) } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(std::process::ExitStatus::from_raw(code))
    }
}

struct Console(HPCON);
impl Drop for Console {
    fn drop(&mut self) {
        unsafe {
            ClosePseudoConsole(self.0);
        }
    }
}
struct Resources {
    console: Console,
    job: Handle,
    size: COORD,
    /// Whether it has shown anything yet, and whether it was given a size
    /// before that.
    shown: bool,
    early: bool,
}
// HPCON is an owning scalar; only the protected resize or cleanup thread uses it.
unsafe impl Send for Resources {}
struct Write {
    data: Vec<u8>,
    done: oneshot::Sender<io::Result<()>>,
}
struct Reader {
    rx: async_mpsc::Receiver<Vec<u8>>,
    kept: Vec<u8>,
    at: usize,
}
struct Inner {
    resources: Mutex<Option<Resources>>,
    // 0 normal, 1 drain/discard during close, 2 stop after console closed.
    state: Arc<AtomicU8>,
    threads: Mutex<Vec<thread::JoinHandle<()>>>,
    read: AsyncMutex<Reader>,
    write: mpsc::SyncSender<Write>,
}
#[derive(Clone)]
pub struct Pty(Arc<Inner>);
impl Inner {
    /// The terminal's first letters have come: the size it was given before
    /// them is set once more. Windows forgets one that arrives while it is
    /// still making the console (up to Server 2022 at every other PowerShell),
    /// and the shell would fold its lines at the wrong column until the next.
    fn shows(&self) {
        let mut resources = self.resources.lock();
        let Some(r) = resources.as_mut() else { return };
        r.shown = true;
        if r.early {
            unsafe {
                ResizePseudoConsole(r.console.0, r.size);
            }
        }
    }
    fn close(&self) {
        let Some(resources) = self.resources.lock().take() else {
            return;
        };
        self.state.store(1, Ordering::SeqCst);
        // Mandatory Job contains every child. Never kill by a reusable PID.
        unsafe {
            TerminateJobObject(resources.job.0, 1);
        }
        let threads = std::mem::take(&mut *self.threads.lock());
        let state = self.state.clone();
        // The one that types may be waiting for something to type. (With a
        // message before this one it looks at the state after that.) The one
        // that reads is left alone until the console is closed: called back
        // here it began the next read at once, and `CancelSynchronousIo` now
        // and then never returned (Windows Server 2022 and 2025).
        let _ = self.write.try_send(Write {
            data: Vec::new(),
            done: oneshot::channel().0,
        });
        // An unbounded thread spawn is not an unbounded IO queue: one cleanup
        // per terminal, bounded by Host's count limits, and no Tokio blocking.
        let cleanup = move || {
            drop(resources.console);
            state.store(2, Ordering::SeqCst);
            for t in threads {
                // Its end of the pipe is broken by now, unless somebody else
                // holds the other. (Again: one about to read hears nothing.)
                while !t.is_finished() {
                    unsafe {
                        CancelSynchronousIo(t.as_raw_handle());
                    }
                    thread::sleep(Duration::from_millis(5));
                }
                let _ = t.join();
            }
            drop(resources.job);
        };
        // If a cleanup thread cannot be allocated, dropping its captured
        // Console still closes it while the independent reader drains output.
        let _ = thread::Builder::new()
            .name("terminal-close".into())
            .spawn(cleanup);
    }
}
impl Drop for Inner {
    fn drop(&mut self) {
        self.close();
    }
}
impl Pty {
    pub fn close(&self) {
        self.0.close();
    }
    pub fn resize(&self, cols: u16, rows: u16) -> io::Result<()> {
        let (cols, rows) = clamp_size(cols, rows);
        let mut resources = self.0.resources.lock();
        let r = resources
            .as_mut()
            .ok_or_else(|| io::Error::new(io::ErrorKind::BrokenPipe, "terminal closed"))?;
        let status = unsafe {
            ResizePseudoConsole(
                r.console.0,
                COORD {
                    X: cols as i16,
                    Y: rows as i16,
                },
            )
        };
        if status < 0 {
            return Err(io::Error::other(format!(
                "ConPTY resize failed ({status:#x})"
            )));
        }
        r.size = COORD {
            X: cols as i16,
            Y: rows as i16,
        };
        r.early = !r.shown;
        Ok(())
    }
    pub fn redraw(&self) {
        let mut resources = self.0.resources.lock();
        let Some(r) = resources.as_mut() else { return };
        r.early = !r.shown;
        // A reconnect may have no new dimensions. Trigger a resize event and
        // restore the size without injecting any command or keyboard input.
        let temporary = COORD {
            X: if r.size.X < 1000 {
                r.size.X + 1
            } else {
                r.size.X - 1
            },
            Y: r.size.Y,
        };
        unsafe {
            ResizePseudoConsole(r.console.0, temporary);
            ResizePseudoConsole(r.console.0, r.size);
        }
    }
    pub fn at_prompt(&self) -> Option<bool> {
        super::prompt_state()
    }
    pub async fn read(&self, buf: &mut [u8]) -> io::Result<usize> {
        let mut reader = self.0.read.lock().await;
        if reader.at == reader.kept.len() {
            let Some(data) = reader.rx.recv().await else {
                return Ok(0);
            };
            reader.kept = data;
            reader.at = 0;
        }
        let n = buf.len().min(reader.kept.len() - reader.at);
        buf[..n].copy_from_slice(&reader.kept[reader.at..reader.at + n]);
        reader.at += n;
        Ok(n)
    }
    pub async fn write_all(&self, data: &[u8]) -> io::Result<()> {
        if data.len() > crate::terminal::MAX_INPUT {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "terminal input exceeds 64 KB",
            ));
        }
        let (done, completion) = oneshot::channel();
        let mut message = Write {
            data: data.to_vec(),
            done,
        };
        loop {
            if self.0.state.load(Ordering::SeqCst) != 0 {
                return Err(io::Error::new(io::ErrorKind::BrokenPipe, "terminal closed"));
            }
            match self.0.write.try_send(message) {
                Ok(()) => break,
                Err(mpsc::TrySendError::Full(m)) => {
                    message = m;
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                Err(mpsc::TrySendError::Disconnected(_)) => {
                    return Err(io::Error::new(
                        io::ErrorKind::BrokenPipe,
                        "terminal input closed",
                    ));
                }
            }
        }
        completion.await.unwrap_or_else(|_| {
            Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "terminal input closed",
            ))
        })
    }
}

fn reader_thread(
    pipe: Handle,
    state: Arc<AtomicU8>,
    tx: async_mpsc::Sender<Vec<u8>>,
    mut first: Option<Weak<Inner>>,
) {
    let mut pending = None;
    let mut buf = [0u8; 16 << 10];
    loop {
        match state.load(Ordering::SeqCst) {
            2 => return,
            1 => pending = None,
            _ => {
                if let Some(data) = pending.take() {
                    match tx.try_send(data) {
                        Ok(()) => (),
                        Err(async_mpsc::error::TrySendError::Full(data)) => {
                            pending = Some(data);
                            thread::sleep(Duration::from_millis(10));
                            continue;
                        }
                        Err(async_mpsc::error::TrySendError::Closed(_)) => {
                            state.store(1, Ordering::SeqCst);
                        }
                    }
                }
            }
        }
        // Waits here for as long as the terminal has nothing to say, also
        // while it is being closed: older Windows is done with that only when
        // all it said was read, and then breaks the pipe.
        let mut read = 0;
        let ok = unsafe {
            ReadFile(
                pipe.0,
                buf.as_mut_ptr(),
                buf.len() as u32,
                &mut read,
                ptr::null_mut(),
            )
        };
        if ok == 0 && unsafe { GetLastError() } != ERROR_OPERATION_ABORTED {
            return;
        }
        // (An empty message is no end: the console may well send one.)
        if ok == 0 || read == 0 {
            continue;
        }
        if state.load(Ordering::SeqCst) == 0 {
            pending = Some(buf[..read as usize].to_vec());
        }
        if let Some(terminal) = first.take().and_then(|t| t.upgrade()) {
            terminal.shows();
        }
    }
}
fn writer_thread(pipe: Handle, state: Arc<AtomicU8>, rx: mpsc::Receiver<Write>) {
    while let Ok(message) = rx.recv() {
        if state.load(Ordering::SeqCst) != 0 {
            return;
        }
        let result = (|| {
            let mut at = 0;
            while at < message.data.len() {
                if state.load(Ordering::SeqCst) != 0 {
                    return Err(io::Error::new(io::ErrorKind::BrokenPipe, "terminal closed"));
                }
                let mut n = 0;
                if unsafe {
                    WriteFile(
                        pipe.0,
                        message.data[at..].as_ptr(),
                        (message.data.len() - at).min(u32::MAX as usize) as u32,
                        &mut n,
                        ptr::null_mut(),
                    )
                } == 0
                {
                    return Err(io::Error::last_os_error());
                }
                if n == 0 {
                    return Err(io::Error::new(
                        io::ErrorKind::WriteZero,
                        "terminal stopped reading",
                    ));
                }
                at += n as usize;
            }
            Ok(())
        })();
        let _ = message.done.send(result);
    }
}
fn wide(s: &std::ffi::OsStr) -> io::Result<Vec<u16>> {
    let mut v: Vec<u16> = s.encode_wide().collect();
    if v.contains(&0) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "terminal path or environment contains a zero character",
        ));
    }
    v.push(0);
    Ok(v)
}

pub fn spawn(start: Start) -> io::Result<Spawned> {
    if start.sandbox.is_some() {
        return Err(io::Error::other(
            "Windows terminals cannot be sandboxed or change accounts",
        ));
    }
    let (cols, rows) = clamp_size(start.cols, start.rows);
    let program = wide(&start.program)?;
    let dir = wide(start.cwd.as_os_str())?;
    let mut args = Vec::new();
    for arg in &start.args {
        let mut arg = wide(arg)?;
        arg.pop();
        args.push(arg);
    }
    let mut command = command_line(&program[..program.len() - 1], &args);
    command.push(0);
    let mut environment = Vec::new();
    let mut env = start.env;
    env.sort_by_key(|(k, _)| k.to_string_lossy().to_ascii_uppercase());
    for (key, value) in env {
        if super::withheld(&key.to_string_lossy()) {
            continue;
        }
        let key = wide(&key)?;
        if key[..key.len() - 1].contains(&(b'=' as u16)) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid environment key",
            ));
        }
        environment.extend(&key[..key.len() - 1]);
        environment.push(b'=' as u16);
        environment.extend(wide(&value)?);
    }
    environment.push(0);
    if environment.len() == 1 {
        environment.push(0);
    }
    let job = job()?;
    let (input, write) = pipe()?;
    let (read, output) = pipe()?;
    let mut console = 0;
    let status = unsafe {
        CreatePseudoConsole(
            COORD {
                X: cols as i16,
                Y: rows as i16,
            },
            input.0,
            output.0,
            0,
            &mut console,
        )
    };
    if status < 0 {
        return Err(io::Error::other(format!(
            "Windows terminals need ConPTY (Windows 10 1809 or newer): {status:#x}"
        )));
    }
    drop((input, output));
    let state = Arc::new(AtomicU8::new(0));
    // No more than 5 * 16KiB can wait outside Host's existing output window.
    let (tx, rx) = async_mpsc::channel(4);
    let (write_tx, write_rx) = mpsc::sync_channel(1);
    let pty = Pty(Arc::new(Inner {
        resources: Mutex::new(Some(Resources {
            console: Console(console),
            job,
            size: COORD {
                X: cols as i16,
                Y: rows as i16,
            },
            shown: false,
            early: false,
        })),
        state: state.clone(),
        threads: Mutex::new(Vec::new()),
        read: AsyncMutex::new(Reader {
            rx,
            kept: Vec::new(),
            at: 0,
        }),
        write: write_tx,
    }));
    let (s, first) = (state.clone(), Some(Arc::downgrade(&pty.0)));
    let reader = thread::Builder::new()
        .name("terminal-output".into())
        .spawn(move || reader_thread(read, s, tx, first))?;
    pty.0.threads.lock().push(reader);
    let writer = thread::Builder::new()
        .name("terminal-input".into())
        .spawn(move || writer_thread(write, state, write_rx))?;
    pty.0.threads.lock().push(writer);
    let mut attributes = Attributes::new(console)?;
    let startup = STARTUPINFOEXW {
        StartupInfo: windows_sys::Win32::System::Threading::STARTUPINFOW {
            cb: size_of::<STARTUPINFOEXW>() as u32,
            // With no handles named: a server in the background has no input and
            // writes to its log, and Windows would give the shell those two
            // instead of the terminal (it ends at once, or stays blank).
            dwFlags: STARTF_USESTDHANDLES,
            ..Default::default()
        },
        lpAttributeList: attributes.pointer(),
    };
    let mut process = PROCESS_INFORMATION::default();
    // No service descriptors are inherited; only ConPTY's opaque attribute is
    // supplied. The process cannot run before Job assignment.
    if unsafe {
        CreateProcessW(
            program.as_ptr(),
            command.as_mut_ptr(),
            ptr::null(),
            ptr::null(),
            0,
            EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT,
            environment.as_ptr().cast(),
            dir.as_ptr(),
            &startup.StartupInfo,
            &mut process,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let child = Arc::new(Handle(process.hProcess));
    let main_thread = Handle(process.hThread);
    let resources = pty.0.resources.lock();
    let job = &resources.as_ref().expect("console just created").job;
    if unsafe { AssignProcessToJobObject(job.0, child.0) } == 0 {
        let error = io::Error::last_os_error();
        unsafe {
            TerminateProcess(child.0, 1);
        }
        return Err(io::Error::other(format!(
            "could not contain the terminal's programs in a Windows Job: {error}"
        )));
    }
    if unsafe { ResumeThread(main_thread.0) } == u32::MAX {
        let error = io::Error::last_os_error();
        unsafe {
            TerminateProcess(child.0, 1);
        }
        return Err(error);
    }
    drop(resources);
    drop(main_thread);
    Ok(Spawned {
        pty,
        child: Child::new(child)?,
        pid: process.dwProcessId,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Types `line`, and again after longer and longer, until `answer` stands in
    /// what the terminal shows. (With every processor taken twice over,
    /// PowerShell now and then needs two seconds for a single letter.)
    async fn says(pty: &Pty, line: &str, answer: &str) {
        let (mut output, mut buf) = (Vec::new(), [0; 4096]);
        let asked = async {
            let mut wait = Duration::from_secs(2);
            loop {
                pty.write_all(line.as_bytes()).await.unwrap();
                let again = tokio::time::sleep(wait);
                tokio::pin!(again);
                wait *= 3;
                loop {
                    let n = tokio::select! {
                        n = pty.read(&mut buf) => n.unwrap(),
                        () = &mut again => break,
                    };
                    assert_ne!(n, 0);
                    output.extend(&buf[..n]);
                    if String::from_utf8_lossy(&output).contains(answer) {
                        return;
                    }
                }
            }
        };
        let done = tokio::time::timeout(Duration::from_secs(300), asked).await;
        let end = output.len().saturating_sub(600);
        let end = String::from_utf8_lossy(&output[end..]);
        assert!(done.is_ok(), "no {answer}, at the end: {end:?}");
    }

    /// A terminal of 80 columns in a new home. PowerShell runs `first` before
    /// it takes what is typed; cmd (true) doesn't.
    fn open(home: &std::path::Path, first: &str) -> (Spawned, bool) {
        let mut a = account().unwrap();
        a.home = home.to_owned();
        let (program, mut args) = a.shell_start();
        let is_cmd = a
            .shell
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .eq_ignore_ascii_case("cmd.exe");
        if !is_cmd {
            args.insert(0, "-NoProfile".into());
            // (All that stands behind -Command is one command.)
            args.last_mut().unwrap().push(first);
        }
        let start = Start {
            program,
            args,
            cwd: home.to_owned(),
            env: a.environment(),
            sandbox: None,
            cols: 80,
            rows: 24,
        };
        (spawn(start).unwrap(), is_cmd)
    }

    /// Windows Server 2022 forgot the size of every fourth.
    #[tokio::test]
    async fn conpty_keeps_a_size_it_is_given_at_once() {
        let _dog = crate::terminal::watchdog("Windows ConPTY sizes", 620);
        let dir = tempfile::tempdir().unwrap();
        let all: Vec<_> = (0..8)
            .map(|_| {
                let (terminal, is_cmd) = open(dir.path(), "");
                terminal.pty.resize(120, 30).unwrap();
                terminal.pty.redraw();
                (terminal, is_cmd)
            })
            .collect();
        for (terminal, is_cmd) in &all {
            if !is_cmd {
                says(&terminal.pty, "'W'+[Console]::WindowWidth\r\n", "W120").await;
            }
            terminal.pty.close();
        }
    }

    /// While nobody types and nothing is said, its threads only wait. (Each
    /// asked its pipe up to a hundred times a second.)
    #[tokio::test]
    async fn conpty_costs_nothing_while_nothing_happens() {
        #[link(name = "kernel32")]
        unsafe extern "system" {
            fn QueryThreadCycleTime(thread: HANDLE, cycles: *mut u64) -> i32;
        }
        let _dog = crate::terminal::watchdog("Windows ConPTY at rest", 320);
        let dir = tempfile::tempdir().unwrap();
        let (terminal, _) = open(dir.path(), "");
        let used = || {
            let mut all = 0;
            for t in terminal.pty.0.threads.lock().iter() {
                let mut cycles = 0;
                let ok = unsafe { QueryThreadCycleTime(t.as_raw_handle(), &mut cycles) };
                assert_ne!(ok, 0);
                all += cycles;
            }
            all
        };
        let rests = async {
            let mut buf = [0; 4096];
            loop {
                let before = used();
                let second = tokio::time::sleep(Duration::from_secs(1));
                tokio::pin!(second);
                loop {
                    tokio::select! {
                        n = terminal.pty.read(&mut buf) => assert_ne!(n.unwrap(), 0),
                        () = &mut second => break,
                    }
                }
                if used() == before {
                    return;
                }
            }
        };
        let done = tokio::time::timeout(Duration::from_secs(90), rests).await;
        assert!(done.is_ok(), "no quiet second in a minute and a half");
        terminal.pty.close();
    }

    #[tokio::test]
    async fn conpty_unicode_resize_and_close() {
        let _dog = crate::terminal::watchdog("Windows ConPTY smoke test", 620);
        let dir = tempfile::tempdir().unwrap();
        // PowerShell's line editor breaks when somebody types in two columns,
        // for good: the shell itself waits until its last size has come.
        let wait = "; while([Console]::WindowWidth -ne 120){[Threading.Thread]::Sleep(50)}";
        let (mut spawned, is_cmd) = open(dir.path(), wait);
        // The smallest and the tallest there is, and back. (A size comes by
        // another way than what is typed, sooner or later.)
        spawned.pty.resize(0, u16::MAX).unwrap();
        spawned.pty.resize(120, 30).unwrap();
        if !is_cmd {
            says(&spawned.pty, "'W'+[Console]::WindowWidth\r\n", "W120").await;
        }
        let letters = if is_cmd {
            "echo W^ユニコード\r\n"
        } else {
            // (No command: in this new home PowerShell would look through
            // every module of the computer for it, up to half a minute.)
            "'W'+'ユニコード'\r\n"
        };
        says(&spawned.pty, letters, "Wユニコード").await;
        spawned.pty.close();
        tokio::time::timeout(Duration::from_secs(5), spawned.child.wait())
            .await
            .unwrap()
            .unwrap();
    }
}
