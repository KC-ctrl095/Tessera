//! The native speech decoder needs exactly its model, library and scratch.
use std::{io, path::Path};

/// `beside`: see `speech_files` (the final-hearing runtime's onnxruntime).
pub(crate) fn enter(runtime: &Path, beside: bool, model: &Path, scratch: &Path) -> io::Result<()> {
    // SAFETY: this runs in the dedicated, single-threaded decoder process.
    // The server starts it with an empty environment. Resolve only the trusted
    // system dependencies before denying reads outside the pinned assets.
    let cpp = unsafe { libloading::Library::new("libstdc++.so.6") }.map_err(io::Error::other)?;
    std::mem::forget(cpp); // Its lifetime is the worker's lifetime.
    if beside {
        // sherpa-onnx and onnxruntime also name these small system
        // libraries, which the server binary itself doesn't load. Where a
        // system has merged one into libc it is simply not there.
        for name in [
            "libpthread.so.0",
            "libdl.so.2",
            "librt.so.1",
            "libgcc_s.so.1",
        ] {
            // SAFETY: as above, trusted system libraries resolved by name.
            if let Ok(lib) = unsafe { libloading::Library::new(name) } {
                std::mem::forget(lib);
            }
        }
    }
    if unsafe { libc::syscall(libc::SYS_close_range, 3u32, u32::MAX, 0u32) } != 0 {
        return Err(io::Error::last_os_error());
    }
    super::imp::speech_files(runtime, beside, model, scratch)?;
    restrict_syscalls()
}

/// What no speech worker may do, whatever else its filter allows: signal
/// or reach into another process, share memory or messages with one, use
/// the kernel's key store, leave its namespaces, load BPF programs, watch
/// performance counters or catch page faults. Both workers' filters (this
/// one and the natural voice's, `voice/process.rs`) add these.
const NEVER: [i64; 18] = [
    libc::SYS_tkill,
    libc::SYS_rt_sigqueueinfo,
    libc::SYS_rt_tgsigqueueinfo,
    libc::SYS_pidfd_send_signal,
    libc::SYS_pidfd_open,
    libc::SYS_shmget,
    libc::SYS_shmat,
    libc::SYS_msgget,
    libc::SYS_semget,
    libc::SYS_mq_open,
    libc::SYS_keyctl,
    libc::SYS_add_key,
    libc::SYS_request_key,
    libc::SYS_unshare,
    libc::SYS_setns,
    libc::SYS_bpf,
    libc::SYS_perf_event_open,
    libc::SYS_userfaultfd,
];

/// Append the [`NEVER`] rules, and `kill` and `tgkill` for the worker's own
/// process `pid` only (its threads and itself; a crash report signals
/// itself). The accumulator holds the call's number on entry and, where no
/// rule matched, on exit. Returns where `pid` stands, for a filter built
/// before the worker's process exists.
pub(crate) fn never_rules(rules: &mut Vec<libc::sock_filter>, pid: u32) -> [usize; 2] {
    const LOAD: u16 = (libc::BPF_LD | libc::BPF_W | libc::BPF_ABS) as u16;
    const EQ: u16 = (libc::BPF_JMP | libc::BPF_JEQ | libc::BPF_K) as u16;
    const RET: u16 = (libc::BPF_RET | libc::BPF_K) as u16;
    let ins = |code, jt, jf, k| libc::sock_filter { code, jt, jf, k };
    let deny = libc::SECCOMP_RET_ERRNO | libc::EPERM as u32;
    for n in NEVER {
        rules.push(ins(EQ, 0, 1, n as u32));
        rules.push(ins(RET, 0, 0, deny));
    }
    let mut own = [0; 2];
    for (slot, n) in own.iter_mut().zip([libc::SYS_kill, libc::SYS_tgkill]) {
        rules.push(ins(EQ, 0, 4, n as u32));
        rules.push(ins(LOAD, 0, 0, 16)); // the first argument, its low half
        *slot = rules.len();
        rules.push(ins(EQ, 1, 0, pid));
        rules.push(ins(RET, 0, 0, deny));
        rules.push(ins(RET, 0, 0, libc::SECCOMP_RET_ALLOW));
    }
    own
}

fn restrict_syscalls() -> io::Result<()> {
    const fn ins(code: u16, jt: u8, jf: u8, k: u32) -> libc::sock_filter {
        libc::sock_filter { code, jt, jf, k }
    }
    #[cfg(target_arch = "x86_64")]
    const ARCH: u32 = 0xc000003e;
    #[cfg(target_arch = "aarch64")]
    const ARCH: u32 = 0xc00000b7;
    const LOAD: u16 = (libc::BPF_LD | libc::BPF_W | libc::BPF_ABS) as u16;
    const EQ: u16 = (libc::BPF_JMP | libc::BPF_JEQ | libc::BPF_K) as u16;
    const GE: u16 = (libc::BPF_JMP | libc::BPF_JGE | libc::BPF_K) as u16;
    const RET: u16 = (libc::BPF_RET | libc::BPF_K) as u16;
    let mut rules = vec![
        ins(LOAD, 0, 0, 4), // seccomp_data.arch
        ins(EQ, 1, 0, ARCH),
        ins(RET, 0, 0, libc::SECCOMP_RET_KILL_PROCESS),
        ins(LOAD, 0, 0, 0),         // seccomp_data.nr
        ins(GE, 0, 1, 0x4000_0000), // No alternate syscall ABI.
        ins(RET, 0, 0, libc::SECCOMP_RET_KILL_PROCESS),
    ];
    for n in [
        libc::SYS_socket,
        libc::SYS_socketpair,
        libc::SYS_io_uring_setup,
        libc::SYS_ptrace,
        libc::SYS_pidfd_getfd,
        libc::SYS_process_vm_readv,
        libc::SYS_process_vm_writev,
        libc::SYS_truncate,
        libc::SYS_execve,
        libc::SYS_execveat,
        // Landlock controls where files can be opened and entries renamed,
        // not these other changes. The decoder doesn't need them anywhere.
        libc::SYS_fchown,
        libc::SYS_fchownat,
        libc::SYS_fchmod,
        libc::SYS_fchmodat,
        libc::SYS_utimensat,
        libc::SYS_setxattr,
        libc::SYS_lsetxattr,
        libc::SYS_fsetxattr,
        libc::SYS_removexattr,
        libc::SYS_lremovexattr,
        libc::SYS_fremovexattr,
        // These syscall numbers are the same on Linux x64 and ARM64.
        452, // fchmodat2
        463, // setxattrat
        466, // removexattrat
        libc::SYS_linkat,
        libc::SYS_symlinkat,
        #[cfg(target_arch = "x86_64")]
        libc::SYS_chown,
        #[cfg(target_arch = "x86_64")]
        libc::SYS_lchown,
        #[cfg(target_arch = "x86_64")]
        libc::SYS_chmod,
        #[cfg(target_arch = "x86_64")]
        libc::SYS_utime,
        #[cfg(target_arch = "x86_64")]
        libc::SYS_utimes,
        #[cfg(target_arch = "x86_64")]
        libc::SYS_futimesat,
        #[cfg(target_arch = "x86_64")]
        libc::SYS_link,
        #[cfg(target_arch = "x86_64")]
        libc::SYS_symlink,
    ] {
        rules.push(ins(EQ, 0, 1, n as u32));
        rules.push(ins(RET, 0, 0, libc::SECCOMP_RET_ERRNO | libc::EPERM as u32));
    }
    never_rules(&mut rules, std::process::id());
    rules.push(ins(RET, 0, 0, libc::SECCOMP_RET_ALLOW));
    let filter = libc::sock_fprog {
        len: rules.len() as u16,
        filter: rules.as_mut_ptr(),
    };
    if unsafe { libc::prctl(libc::PR_SET_SECCOMP, libc::SECCOMP_MODE_FILTER, &filter) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

#[cfg(debug_assertions)]
pub(crate) fn verify(outside: &Path) -> io::Result<()> {
    if !matches!(std::fs::File::open(outside), Err(e) if e.kind() == io::ErrorKind::PermissionDenied)
    {
        return Err(io::Error::other(
            "Speech sandbox allowed a file outside its folders",
        ));
    }
    use std::os::unix::fs::PermissionsExt;
    let mode = std::fs::Permissions::from_mode(0o600);
    if !matches!(std::fs::set_permissions(outside, mode), Err(e) if e.raw_os_error() == Some(libc::EPERM))
    {
        return Err(io::Error::other(
            "Speech sandbox allowed a file mode change",
        ));
    }
    let socket = unsafe { libc::socket(libc::AF_INET, libc::SOCK_STREAM, 0) };
    if socket != -1 || io::Error::last_os_error().raw_os_error() != Some(libc::EPERM) {
        return Err(io::Error::other("Speech sandbox allowed a socket"));
    }
    // Signals to itself only: the parent (the same user's) is refused.
    if unsafe { libc::kill(libc::getppid(), 0) } != -1
        || io::Error::last_os_error().raw_os_error() != Some(libc::EPERM)
    {
        return Err(io::Error::other(
            "Speech sandbox allowed a signal to another process",
        ));
    }
    if unsafe { libc::kill(libc::getpid(), 0) } != 0 {
        return Err(io::Error::other(
            "Speech sandbox refused a signal to itself",
        ));
    }
    if unsafe { libc::syscall(libc::SYS_shmget, libc::IPC_PRIVATE, 4096, 0o600) } != -1 {
        return Err(io::Error::other("Speech sandbox allowed shared memory"));
    }
    Ok(())
}

#[cfg(all(test, debug_assertions))]
#[test]
fn speech_worker_cannot_change_outside_file_mode() {
    use std::os::unix::fs::PermissionsExt;
    const FIXTURE: &str = "TESSERA_SPEECH_TEST_FIXTURE";
    if let Some(path) = std::env::var_os(FIXTURE) {
        let root = Path::new(&path);
        let outside = root.join("notes.txt");
        let beside = std::env::var_os("TESSERA_SPEECH_TEST_BESIDE").is_some();
        enter(
            &root.join("runtime").join("decoder"),
            beside,
            &root.join("model"),
            &root.join("scratch"),
        )
        .unwrap();
        verify(&outside).unwrap();
        // Beside the runtime: its libraries open, the folder doesn't list.
        let sibling = std::fs::File::open(root.join("runtime").join("helper.so"));
        assert_eq!(sibling.is_ok(), beside);
        assert!(std::fs::read_dir(root.join("runtime")).is_err());
        return;
    }

    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    std::fs::create_dir(root.join("model")).unwrap();
    std::fs::create_dir(root.join("scratch")).unwrap();
    std::fs::create_dir(root.join("runtime")).unwrap();
    std::fs::write(root.join("runtime").join("decoder"), b"").unwrap();
    std::fs::write(root.join("runtime").join("helper.so"), b"").unwrap();
    let outside = root.join("notes.txt");
    std::fs::write(&outside, b"Meeting notes").unwrap();
    std::fs::set_permissions(&outside, std::fs::Permissions::from_mode(0o644)).unwrap();
    // Run the actual worker sandbox entry in a fresh process so the filter
    // does not restrict other tests.
    for beside in [false, true] {
        let mut run = std::process::Command::new(std::env::current_exe().unwrap());
        run.args([
            "--exact",
            "sandbox::speech::speech_worker_cannot_change_outside_file_mode",
            "--nocapture",
        ])
        .env_clear()
        .env(FIXTURE, root);
        if beside {
            run.env("TESSERA_SPEECH_TEST_BESIDE", "1");
        }
        let output = run.output().unwrap();
        assert!(
            output.status.success(),
            "beside {beside}: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
    assert_eq!(
        std::fs::metadata(outside).unwrap().permissions().mode() & 0o777,
        0o644
    );
}
